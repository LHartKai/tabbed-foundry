const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "scripts", "integrations", "tabbed-popups.js"), "utf8");

(async () => {
  const hooks = new Map();
  const registrations = [];
  let renderRegistration = null;
  let nativeRender = null;

  class ApplicationV2 {
    constructor() {
      this.rendered = false;
      this.parent = null;
      this._listeners = new Map();
      this.addEventListener = (type, callback) => {
        const listeners = this._listeners.get(type) ?? [];
        listeners.push(callback);
        this._listeners.set(type, listeners);
      };
      this.dispatchAppEvent = (type, ...args) => {
        for (const callback of this._listeners.get(type) ?? []) callback(...args);
      };
      this.element = {
        ownerDocument: null,
        hidden: false,
        contains: () => false,
        classList: {
          values: new Set(),
          add(value) { this.values.add(value); },
          remove(value) { this.values.delete(value); },
          contains(value) { return this.values.has(value); }
        }
      };
    }
    async render(options = {}) {
      this.rendered = true;
      this.renderOptions = options;
      this.nativeRenderCalls = (this.nativeRenderCalls ?? 0) + 1;
      return this;
    }
  }
  class AbstractSidebarTab extends ApplicationV2 {}
  class PlaceableTab extends ApplicationV2 {}
  class TokenTab extends PlaceableTab {}
  class RegionTab extends PlaceableTab {}
  class SceneControls extends ApplicationV2 {}
  class PlaylistDirectory extends AbstractSidebarTab {}

  class DialogV2 extends ApplicationV2 {
    static async confirm(options = {}) {
      const dialog = new DialogV2();
      dialog.id = "dialogv2-static-confirm";
      dialog.element = makeElement(doc);
      dialog.config = options;
      return renderRegistration.fn.call(dialog, nativeRender, { force: true });
    }
  }
  class DocumentSheetV2 extends ApplicationV2 {}
  class ApplicationV1 {
    constructor() {
      this.rendered = false;
      this.position = { width: 420, height: 300 };
      this.element = { 0: makeElement(doc) };
    }
    render(force = false, options = {}) {
      this.rendered = true;
      this.renderOptions = { force, options };
      this.nativeRenderCalls = (this.nativeRenderCalls ?? 0) + 1;
      return this;
    }
    close() {
      this.closeCalls = (this.closeCalls ?? 0) + 1;
      this.rendered = false;
      return Promise.resolve();
    }
  }
  class ContextMenu {
    constructor(menuItem) {
      this.menuItem = menuItem;
      this.element = null;
    }
    async render(target) {
      this.target = target;
      this.element = makeElement(target.ownerDocument, [this.menuItem]);
      return this;
    }
    _onActivate(event) {
      this.activated = event.target;
      return this.activated;
    }
  }

  function makeDocument() {
    const listeners = new Map();
    const windowListeners = new Map();
    let focused = true;
    const document = {
      body: {},
      activeElement: null,
      hasFocus() { return focused; },
      addEventListener(type, callback, capture) {
        const entries = listeners.get(type) ?? [];
        entries.push({ callback, capture });
        listeners.set(type, entries);
      },
      removeEventListener(type, callback) {
        const entries = (listeners.get(type) ?? []).filter(entry => entry.callback !== callback);
        if (entries.length) listeners.set(type, entries);
        else listeners.delete(type);
      },
      createElement() {
        const element = makeElement(document);
        element.children = [];
        element.appendChild = child => {
          child.parentElement = element;
          child.ownerDocument = document;
          element.children.push(child);
          return child;
        };
        element.remove = () => {
          const parent = element.parentElement;
          if (!parent?.children) return;
          const index = parent.children.indexOf(element);
          if (index >= 0) parent.children.splice(index, 1);
          element.parentElement = null;
        };
        return element;
      },
      defaultView: {
        addEventListener(type, callback) {
          const entries = windowListeners.get(type) ?? [];
          entries.push(callback);
          windowListeners.set(type, entries);
        },
        removeEventListener(type, callback) {
          const entries = (windowListeners.get(type) ?? []).filter(entry => entry !== callback);
          if (entries.length) windowListeners.set(type, entries);
          else windowListeners.delete(type);
        }
      }
    };
    return {
      document,
      listeners,
      windowListeners,
      setFocused(value) { focused = value; },
      dispatch(type, target, path = [target]) {
        document.activeElement = target;
        const event = { type, target, composedPath: () => path };
        for (const entry of listeners.get(type) ?? []) entry.callback(event);
      },
      blur() {
        focused = false;
        for (const callback of windowListeners.get("blur") ?? []) callback();
      }
    };
  }

  function makeElement(doc, targets = []) {
    const acceptedTargets = new Set(targets);
    return {
      nodeType: 1,
      ownerDocument: doc,
      hidden: false,
      parentElement: null,
      offsetWidth: 420,
      offsetHeight: 300,
      getBoundingClientRect() { return { width: 1100, height: 760 }; },
      setAttribute() {},
      contains(value) {
        let current = value;
        while (current) {
          if (acceptedTargets.has(current)) return true;
          current = current.parentElement;
        }
        return false;
      },
      style: {
        values: new Map(),
        setProperty(name, value, priority) { this.values.set(name, { value, priority }); }
      },
      classList: {
        values: new Set(),
        add(value) { this.values.add(value); },
        remove(value) { this.values.delete(value); },
        contains(value) { return this.values.has(value); }
      }
    };
  }

  function makeHost(id, doc, windowId) {
    const host = {
      id,
      rendered: true,
      window: { windowId },
      _listeners: new Map(),
      addEventListener(type, callback) {
        const listeners = this._listeners.get(type) ?? [];
        listeners.push(callback);
        this._listeners.set(type, listeners);
      },
      dispatchAppEvent(type, ...args) {
        for (const callback of [...(this._listeners.get(type) ?? [])]) callback(...args);
      },
      element: { ownerDocument: doc },
      _tabbedApps: new Map(),
      children: new Map(),
      _enqueueTransition: operation => operation(),
      async ensureDetachedWindow() { this.ensureCalls = (this.ensureCalls ?? 0) + 1; },
      async renderChild(app, options) {
        this.children.set(app.id, app);
        app.parent = this;
        await app.render(options);
        return app;
      },
      async adopt(app, options) {
        this._tabbedApps.set(app.id, app);
        await this.renderChild(app, options);
        this.adoptedApps ??= [];
        this.adoptedApps.push(app);
        this.bringToFront();
        return app;
      },
      bringToFront() { this.frontCalls = (this.frontCalls ?? 0) + 1; }
    };
    host.element.contains = target => [
      ...host._tabbedApps.values(),
      ...host.children.values()
    ].some(app => app?.element?.contains?.(target));
    const windowContent = {
      ownerDocument: doc,
      children: [],
      overlay: null,
      getBoundingClientRect() { return { width: 1100, height: 760 }; },
      querySelector() { return this.overlay; },
      appendChild(child) {
        this.children.push(child);
        if (child.className === "tabbed-foundry-legacy-overlays") this.overlay = child;
        child.parentElement = this;
        child.ownerDocument = doc;
        return child;
      }
    };
    host.element.querySelector = () => windowContent;
    return host;
  }

  const firstDocument = makeDocument();
  const doc = firstDocument.document;
  const host = makeHost("tabbed-main", doc, "tabbed-window-1");

  const journalTarget = {};
  const journalDirectory = new ApplicationV2();
  journalDirectory.id = "journal-directory";
  journalDirectory.rendered = true;
  journalDirectory.element = makeElement(doc, [journalTarget]);
  host._tabbedApps.set(journalDirectory.id, journalDirectory);

  // Two hosts may temporarily share the main workspace Document before the
  // second macro session is moved into its own detached Electron Document.
  const secondDocument = firstDocument;
  const secondHost = makeHost("tabbed-macro", doc, "tabbed-window-2");
  const secondTarget = {};
  const secondChild = new ApplicationV2();
  secondChild.id = "macro-items";
  secondChild.rendered = true;
  secondChild.element = makeElement(doc, [secondTarget]);
  secondHost._tabbedApps.set(secondChild.id, secondChild);

  const allHosts = [host, secondHost];
  const module = {
    api: {
      host,
      get instances() { return allHosts; }
    }
  };
  const context = {
    foundry: {
      applications: {
        api: { ApplicationV2, DialogV2 },
        sidebar: { AbstractSidebarTab, tabs: { PlaceableTab, TokenTab, RegionTab } },
        ux: { ContextMenu }
      },
      appv1: { api: { Application: ApplicationV1 } }
    },
    document: doc,
    CONFIG: { ui: { controls: SceneControls, playlists: PlaylistDirectory } },
    CONST: { USER_ROLES: { NONE: 0, PLAYER: 1, TRUSTED: 2, ASSISTANT: 3, GAMEMASTER: 4 } },
    ui: { sidebar: null, activeWindow: null },
    game: {
      user: { isGM: true, role: 4 },
      modules: {
        get(id) {
          return id === "tabbed-foundry" ? module :
            id === "lib-wrapper" ? { active: true } : null;
        }
      }
    },
    Hooks: {
      once(name, callback) {
        const list = hooks.get(name) ?? [];
        list.push(callback);
        hooks.set(name, list);
      },
      on(name, callback) {
        const list = hooks.get(name) ?? [];
        list.push(callback);
        hooks.set(name, list);
      }
    },
    libWrapper: {
      register(packageId, target, fn, type) {
        registrations.push({ packageId, target, fn, type });
      }
    },
    console,
    WeakMap,
    WeakSet,
    Map,
    Set,
    Promise
  };

  const registeredNativeClasses = new WeakSet();
  context.game[Symbol.for("tabbed-foundry.is-keep-native-application")] = app =>
    Boolean(app && registeredNativeClasses.has(app.constructor));

  vm.runInNewContext(source, context, { filename: "tabbed-popups.js" });
  for (const callback of hooks.get("init") ?? []) callback();
  for (const callback of hooks.get("setup") ?? []) callback();

  assert.equal(firstDocument.listeners.has("click"), false,
    "the main Foundry Document has no permanent Tabbed listeners while no host is bound");

  renderRegistration = registrations.find(entry =>
    entry.target === "foundry.applications.api.ApplicationV2.prototype.render"
  );
  assert.ok(renderRegistration, "all new ApplicationV2 renders use one global routing point");
  const legacyRenderRegistration = registrations.find(entry =>
    entry.target === "foundry.appv1.api.Application.prototype.render"
  );
  assert.ok(legacyRenderRegistration, "legacy ApplicationV1 rendering is intercepted too");
  assert.equal(registrations.length, 4, "routing wraps ApplicationV2, ApplicationV1 and generic ContextMenu lifecycle methods");

  for (const callback of hooks.get("renderApplicationV2") ?? []) {
    callback(host, { ownerDocument: doc });
    callback(secondHost, { ownerDocument: doc });
  }
  assert.equal(firstDocument.listeners.get("click")?.length, 2,
    "the primary workspace listener is installed lazily alongside the first host's listener");

  for (const type of ["pointerdown", "pointerup", "click", "dblclick", "contextmenu", "keydown", "keyup", "focusin", "submit", "change", "dragstart", "drop"]) {
    assert.ok(firstDocument.listeners.has(type), "the global interaction listener observes " + type);
  }

  nativeRender = async function (options) {
    this.rendered = true;
    this.renderOptions = options;
    return this;
  };

  // Any child application can launch a modal, including after an asynchronous
  // operation. No knowledge of the originating module or action handler is
  // required; the source window's interaction context remains active.
  firstDocument.dispatch("pointerdown", journalTarget, [journalTarget, journalDirectory.element]);
  let resolveDelayedAction;
  const delayedActionGate = new Promise(resolve => {
    resolveDelayedAction = resolve;
  });
  const confirmation = new DialogV2();
  confirmation.id = "generic-async-confirmation";
  confirmation.element = makeElement(doc);
  const delayedOpen = (async () => {
    await delayedActionGate;
    return renderRegistration.fn.call(confirmation, nativeRender, { force: true });
  })();
  await Promise.resolve();
  resolveDelayedAction();
  const confirmationResult = await delayedOpen;
  assert.equal(confirmationResult, confirmation);

  // A native floating HUD can be launched by an action originating inside a
  // Tabbed page. It must still render in Foundry's primary workspace instead
  // of being mistaken for a popup that belongs to the source tab.
  class CarouselCombatDock extends ApplicationV2 {}
  registeredNativeClasses.add(CarouselCombatDock);
  const combatDock = new CarouselCombatDock();
  combatDock.id = "combat-dock";
  combatDock.element = makeElement(doc);
  const combatDockResult = await renderRegistration.fn.call(
    combatDock,
    nativeRender.bind(combatDock),
    { force: true }
  );
  assert.equal(combatDockResult, combatDock,
    "a registered native HUD renders through Foundry's native render path");
  assert.equal(combatDock.nativeRenderCalls, undefined,
    "the test uses the native render callback without constructing a Tabbed copy");
  assert.equal(combatDock.parent, null,
    "the native HUD is not parented to the Tabbed host");
  assert.equal(host._tabbedApps.has(combatDock.id), false,
    "the native HUD is not added to the source host's tab registry");
  assert.equal(host.adoptedApps?.includes(combatDock) ?? false, false,
    "the render router does not adopt the native HUD even when the action originated inside Tabbed");
  assert.equal(confirmation.parent, host, "a generic async action opens its DialogV2 inside the originating host");
  assert.equal(host.children.get(confirmation.id), confirmation);
  assert.equal(confirmation.element.classList.contains("tabbed-foundry-popup"), true);
  assert.equal(confirmation.renderOptions.force, true);

  // Clearing a detached modal popup's ownership must also release the local
  // shield and restore its original DialogV2 modal option.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  const detachableModal = new DialogV2();
  detachableModal.id = "detachable-modal";
  detachableModal.options = { modal: true };
  detachableModal.element = makeElement(doc);
  await renderRegistration.fn.call(detachableModal, nativeRender, { force: true });
  assert.equal(detachableModal.options.modal, false,
    "a DialogV2 inside Tabbed uses a local modal instead of blocking the primary workspace");
  const modalContainer = host.element.querySelector(".window-content");
  assert.ok(modalContainer.children.some(child =>
    child.className === "tabbed-foundry-modal-shield"
  ), "a local modal shield is installed while the DialogV2 belongs to Tabbed");
  context.game[Symbol.for("tabbed-foundry.set-application-owner")](detachableModal, null);
  assert.equal(detachableModal.options.modal, true,
    "clearing ownership restores the DialogV2's original modal option");
  assert.equal(modalContainer.children.some(child =>
    child.className === "tabbed-foundry-modal-shield"
  ), false, "clearing ownership removes the now-unneeded local modal shield");

  // A third-party utility app with no Document and no conventional "Config"
  // class suffix is still a floating popup when a Tabbed-owned app launches it.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  class PLVSoundControlPanel extends ApplicationV2 {}
  const plvSoundPanel = new PLVSoundControlPanel();
  plvSoundPanel.id = "plv-sound-control-panel";
  plvSoundPanel.element = makeElement(doc);
  // Foundry's renderChild() calls app.render() after assigning the parent.
  // Route that nested render through the installed libWrapper callback too;
  // otherwise this test would miss a self-await in the outer popup route.
  const plvNativeRender = plvSoundPanel.render.bind(plvSoundPanel);
  plvSoundPanel.render = function (options = {}) {
    return renderRegistration.fn.call(this, plvNativeRender, options);
  };
  const plvSoundResult = await renderRegistration.fn.call(plvSoundPanel, plvNativeRender, { force: true });
  assert.equal(plvSoundResult, plvSoundPanel);
  assert.equal(plvSoundPanel.nativeRenderCalls, 1,
    "the renderChild re-entry reaches Foundry exactly once without awaiting its outer routing promise");
  assert.equal(plvSoundPanel.parent, host);
  assert.equal(host.children.get(plvSoundPanel.id), plvSoundPanel,
    "generic no-Document utilities from a Tabbed action use the floating host layer");
  assert.equal(host._tabbedApps.has(plvSoundPanel.id), false,
    "generic auxiliary tools do not become ordinary Tabbed tabs");
  assert.equal(plvSoundPanel.element.classList.contains("tabbed-foundry-popup"), true);

  // A third-party app can explicitly opt into being a normal Tabbed tab.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  class ThirdPartyWorkspacePanel extends ApplicationV2 {}
  const workspacePanel = new ThirdPartyWorkspacePanel();
  workspacePanel.id = "third-party-workspace-panel";
  workspacePanel.options = { tabbedFoundry: { presentation: "tab" } };
  workspacePanel.element = makeElement(doc);
  await renderRegistration.fn.call(workspacePanel, nativeRender, { force: true });
  assert.equal(host._tabbedApps.get(workspacePanel.id), workspacePanel,
    "the generic popup default can be explicitly overridden to a Tabbed tab");
  assert.equal(workspacePanel.element.classList.contains("tabbed-foundry-popup"), false);

  // An explicit native presentation opt-out is honored even when a Tabbed app
  // launches an application with no backing Document.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  class ExternalNativeTool extends ApplicationV2 {}
  const externalNativeTool = new ExternalNativeTool();
  externalNativeTool.id = "external-native-tool";
  externalNativeTool.options = { tabbedFoundry: { presentation: "native" } };
  externalNativeTool.element = makeElement(doc);
  let externalNativeRenderCalls = 0;
  await renderRegistration.fn.call(externalNativeTool, async function () {
    externalNativeRenderCalls += 1;
    this.rendered = true;
    return this;
  }, {});
  assert.equal(externalNativeRenderCalls, 1);
  assert.equal(externalNativeTool.parent, null);
  assert.equal(host.children.has(externalNativeTool.id), false);

  // A native Foundry sidebar tab stays native by default, but a real core
  // pop-out launched from a Tabbed-owned action is attached as a floating popup.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  const nativeSidebarPopout = new PlaceableTab();
  nativeSidebarPopout.id = "native-sidebar-popout";
  nativeSidebarPopout.isPopout = true;
  nativeSidebarPopout.element = makeElement(doc);
  const sidebarPopoutResult = await renderRegistration.fn.call(nativeSidebarPopout, nativeRender, { force: true });
  assert.equal(sidebarPopoutResult, nativeSidebarPopout);
  assert.equal(nativeSidebarPopout.parent, host);
  assert.equal(host.children.get(nativeSidebarPopout.id), nativeSidebarPopout);
  assert.equal(host._tabbedApps.has(nativeSidebarPopout.id), false);
  assert.equal(nativeSidebarPopout.element.classList.contains("tabbed-foundry-popup"), true);

  // A Tabbed host being open is not enough to capture a new application.
  const outsideFoundryTarget = {};
  firstDocument.dispatch("click", outsideFoundryTarget, [outsideFoundryTarget]);
  class UnownedFoundryUtility extends ApplicationV2 {}
  const unownedFoundryUtility = new UnownedFoundryUtility();
  unownedFoundryUtility.id = "unowned-foundry-utility";
  unownedFoundryUtility.element = makeElement(doc);
  let unownedNativeRenderCalls = 0;
  await renderRegistration.fn.call(unownedFoundryUtility, async function () {
    unownedNativeRenderCalls += 1;
    this.rendered = true;
    return this;
  }, {});
  assert.equal(unownedNativeRenderCalls, 1);
  assert.equal(unownedFoundryUtility.parent, null);
  assert.equal(host.children.has(unownedFoundryUtility.id), false,
    "unrelated Foundry apps remain native when no Tabbed app initiated their creation");

  // A PlaceableTab that has been explicitly adopted by Tabbed remains
  // owned by that host despite its native Foundry class. Its own pop-ups must
  // inherit the same host context.
  const managedNativePlaceables = new PlaceableTab();
  managedNativePlaceables.id = "managed-native-placeables-tab";
  managedNativePlaceables.element = makeElement(doc);
  managedNativePlaceables.parent = host;
  host.children.set(managedNativePlaceables.id, managedNativePlaceables);
  host._tabbedApps.set(managedNativePlaceables.id, managedNativePlaceables);
  let managedNativeRenderCalls = 0;
  const managedNativeResult = await renderRegistration.fn.call(
    managedNativePlaceables,
    async function () {
      managedNativeRenderCalls += 1;
      managedNativePlaceables.rendered = true;
      return managedNativePlaceables;
    },
    {}
  );
  assert.equal(managedNativeResult, managedNativePlaceables);
  assert.equal(managedNativeRenderCalls, 1);
  assert.equal(managedNativePlaceables.parent, host,
    "a native-class application already owned by Tabbed is not detached from its host");

  const managedNativeTarget = {};
  managedNativePlaceables.element = makeElement(doc, [managedNativeTarget]);
  firstDocument.dispatch("click", managedNativeTarget, [
    managedNativeTarget,
    managedNativePlaceables.element
  ]);
  const managedNativePopup = new DialogV2();
  managedNativePopup.id = "managed-native-placeables-popup";
  managedNativePopup.element = makeElement(doc);
  const managedNativePopupResult = await renderRegistration.fn.call(
    managedNativePopup,
    nativeRender,
    { force: true }
  );
  assert.equal(managedNativePopupResult, managedNativePopup);
  assert.equal(managedNativePopup.parent, host,
    "pop-ups launched by a native-class page inside Tabbed remain in the same host");

  // Unowned Foundry Sidebar tabs and placeable panels must remain native,
  // even when the last interaction belonged to a Tabbed-managed application.
  const nativePlaceables = new PlaceableTab();
  nativePlaceables.id = "native-placeables-tab";
  nativePlaceables.element = makeElement(doc);
  let nativePlaceablesRenderCalls = 0;
  const nativePlaceablesResult = await renderRegistration.fn.call(
    nativePlaceables,
    async function () {
      nativePlaceablesRenderCalls += 1;
      nativePlaceables.rendered = true;
      return nativePlaceables;
    },
    {}
  );
  assert.equal(nativePlaceablesResult, nativePlaceables);
  assert.equal(nativePlaceablesRenderCalls, 1);
  assert.equal(nativePlaceables.parent, null,
    "PlaceableTab stays in Foundry's own Sidebar instead of being adopted into Tabbed");

  const nativeSceneControls = new SceneControls();
  nativeSceneControls.id = "native-scene-controls";
  nativeSceneControls.element = makeElement(doc);
  let nativeSceneControlsRenderCalls = 0;
  const nativeSceneControlsResult = await renderRegistration.fn.call(
    nativeSceneControls,
    async function () {
      nativeSceneControlsRenderCalls += 1;
      nativeSceneControls.rendered = true;
      return nativeSceneControls;
    },
    {}
  );
  assert.equal(nativeSceneControlsResult, nativeSceneControls);
  assert.equal(nativeSceneControlsRenderCalls, 1);
  assert.equal(nativeSceneControls.parent, null,
    "SceneControls remains in Foundry's canvas interface and is not routed into Tabbed");

  // Native core directories stay in the workspace when merely rendered.
  // They enter Tabbed only through the explicit detachWindow path tested in
  // smoke.js, not through this automatic render router.
  const nativePlaylistDirectory = new PlaylistDirectory();
  nativePlaylistDirectory.id = "native-playlist-directory";
  nativePlaylistDirectory.element = makeElement(doc);
  let nativePlaylistRenderCalls = 0;
  const nativePlaylistResult = await renderRegistration.fn.call(
    nativePlaylistDirectory,
    async function () {
      nativePlaylistRenderCalls += 1;
      nativePlaylistDirectory.rendered = true;
      return nativePlaylistDirectory;
    },
    {}
  );
  assert.equal(nativePlaylistResult, nativePlaylistDirectory);
  assert.equal(nativePlaylistRenderCalls, 1);
  assert.equal(nativePlaylistDirectory.parent, null,
    "PlaylistDirectory is not captured merely because it is rendered");

  // Exercise the real static helper shape used by Foundry modules, rather
  // than testing only direct construction and render().
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  const staticConfirmation = await DialogV2.confirm({ content: "Confirm?" });
  assert.equal(staticConfirmation.id, "dialogv2-static-confirm");
  assert.equal(staticConfirmation.parent, host, "DialogV2.confirm() routes through the same ownership manager");

  // A modal created as a child of a Tabbed application must be reparented
  // directly to the host overlay layer, not left inside the tab's stacking
  // context where it can appear behind the pane tabs.
  const nestedTarget = {};
  confirmation.element = makeElement(doc, [nestedTarget]);
  firstDocument.dispatch("click", nestedTarget, [nestedTarget, confirmation.element]);
  const nestedDialog = new DialogV2();
  nestedDialog.id = "nested-dialog";
  nestedDialog.element = makeElement(doc);
  confirmation.children = new Map([[nestedDialog.id, nestedDialog]]);
  nestedDialog.parent = confirmation;
  const nestedResult = await renderRegistration.fn.call(nestedDialog, nativeRender, {});
  assert.equal(nestedResult, nestedDialog);
  assert.equal(nestedDialog.parent, host, "a nested popup is moved directly to the host overlay layer");
  assert.equal(host.children.get(nestedDialog.id), nestedDialog,
    "the host owns nested popups independently of the source tab");
  assert.equal(confirmation.children.has(nestedDialog.id), false,
    "the source application no longer retains the nested popup child");

  // Foundry can render a fixed ContextMenu outside the application element.
  // Its menu item must retain the owner of the original folder right-click.
  const folderTarget = { ownerDocument: doc };
  journalDirectory.element = makeElement(doc, [journalTarget, folderTarget]);
  firstDocument.dispatch("contextmenu", folderTarget, [folderTarget, journalDirectory.element]);
  const folderMenuItem = {};
  const folderContextMenu = new ContextMenu(folderMenuItem);
  const contextMenuRender = registrations.find(entry =>
    entry.target === "foundry.applications.ux.ContextMenu.prototype.render"
  );
  const contextMenuActivate = registrations.find(entry =>
    entry.target === "foundry.applications.ux.ContextMenu.prototype._onActivate"
  );
  assert.ok(contextMenuRender, "ContextMenu rendering is intercepted independently of ApplicationV2");
  assert.ok(contextMenuActivate, "ContextMenu activation restores its owning application");
  await contextMenuRender.fn.call(
    folderContextMenu,
    async function (target) {
      return ContextMenu.prototype.render.call(folderContextMenu, target);
    },
    folderTarget,
    { fixed: true }
  );
  firstDocument.dispatch("click", folderMenuItem, [folderMenuItem, folderContextMenu.element]);
  const folderDeleteConfirmation = new DialogV2();
  folderDeleteConfirmation.id = "folder-delete-confirmation";
  folderDeleteConfirmation.element = makeElement(doc);
  const folderConfirmationResult = await renderRegistration.fn.call(
    folderDeleteConfirmation,
    nativeRender,
    { force: true }
  );
  assert.equal(folderConfirmationResult, folderDeleteConfirmation);
  assert.equal(folderDeleteConfirmation.parent, host, "a confirmation launched by a portal context menu stays in its owning Tabbed window");

  // Clicking the context-menu action itself also restores the same origin,
  // including when a custom implementation dispatches the item callback
  // without a bubbling click through the document.
  const directContextMenuItem = {};
  contextMenuActivate.fn.call(
    folderContextMenu,
    () => "native callback",
    { target: directContextMenuItem }
  );
  const afterFolderContextDialog = new DialogV2();
  afterFolderContextDialog.id = "after-folder-context-dialog";
  afterFolderContextDialog.element = makeElement(doc);
  const afterFolderContextResult = await renderRegistration.fn.call(afterFolderContextDialog, nativeRender, {});
  assert.equal(afterFolderContextResult, afterFolderContextDialog);
  assert.equal(afterFolderContextDialog.parent, host);

  // Reusing a ContextMenu instance outside a Tabbed child must discard its
  // previous owner and leave later native Foundry dialogs untouched.
  firstDocument.dispatch("click", {});
  const outsideMenuTarget = { ownerDocument: doc };
  const outsideMenuItem = {};
  const outsideContextMenu = new ContextMenu(outsideMenuItem);
  await contextMenuRender.fn.call(
    outsideContextMenu,
    async function (target) {
      return ContextMenu.prototype.render.call(outsideContextMenu, target);
    },
    outsideMenuTarget,
    { fixed: true }
  );
  firstDocument.dispatch("click", outsideMenuItem, [outsideMenuItem, outsideContextMenu.element]);
  const outsideMenuDialog = new DialogV2();
  outsideMenuDialog.id = "native-dialog-from-outside-context-menu";
  let outsideMenuNativeCalls = 0;
  await renderRegistration.fn.call(
    outsideMenuDialog,
    async function () {
      outsideMenuNativeCalls += 1;
      this.rendered = true;
      return this;
    },
    { force: true }
  );
  assert.equal(outsideMenuNativeCalls, 1, "an outside context menu does not inherit an old Tabbed owner");
  assert.equal(outsideMenuDialog.parent, null);

  // CombatTrackerConfig is an ApplicationV2 utility dialog and must stay as an
  // overlay in the same Tabbed host when opened from the managed CombatTracker.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  class CombatTrackerConfig extends ApplicationV2 {}
  const combatConfig = new CombatTrackerConfig();
  combatConfig.id = "combat-tracker-config";
  combatConfig.element = makeElement(doc);
  const combatConfigResult = await renderRegistration.fn.call(combatConfig, nativeRender, { force: true });
  assert.equal(combatConfigResult, combatConfig);
  assert.equal(combatConfig.parent, host);
  assert.equal(combatConfig.element.classList.contains("tabbed-foundry-popup"), true);

  // Built-in utility windows stay overlays inside Tabbed too.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  class FilePicker extends ApplicationV2 {}
  const filePicker = new FilePicker();
  filePicker.id = "file-picker";
  filePicker.rendered = true; // It may already be open in Foundry's main workspace.
  filePicker.element = makeElement(doc);
  const filePickerResult = await renderRegistration.fn.call(filePicker, nativeRender, { force: true });
  assert.equal(filePickerResult, filePicker);
  assert.equal(filePicker.parent, host);
  assert.equal(filePicker.element.classList.contains("tabbed-foundry-popup"), true);

  // Foundry v14 uses DocumentOwnershipConfig for the Configure Ownership
  // window. It is a utility overlay, not a document sheet that should become
  // a new Tabbed tab.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  class DocumentOwnershipConfig extends DocumentSheetV2 {}
  const ownershipConfig = new DocumentOwnershipConfig();
  ownershipConfig.id = "document-ownership-config";
  ownershipConfig.element = makeElement(doc);
  const ownershipConfigResult = await renderRegistration.fn.call(
    ownershipConfig,
    nativeRender,
    { force: true }
  );
  assert.equal(ownershipConfigResult, ownershipConfig);
  assert.equal(ownershipConfig.parent, host);
  assert.equal(host.children.get(ownershipConfig.id), ownershipConfig,
    "DocumentOwnershipConfig is registered as an overlay child");
  assert.equal(host._tabbedApps.has(ownershipConfig.id), false,
    "DocumentOwnershipConfig must not be added to the Tabbed tab collection");
  assert.equal(ownershipConfig.element.classList.contains("tabbed-foundry-popup"), true,
    "DocumentOwnershipConfig receives the popup styling class");

  // FolderConfig is a DocumentSheetV2, but it is a folder create/edit form,
  // not a document sheet that should become a new Tabbed tab.
  class FolderConfig extends DocumentSheetV2 {}
  for (const [id, label] of [
    ["folder-config-create", "create-folder"],
    ["folder-config-edit", "edit-folder"]
  ]) {
    firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
    const folderConfig = new FolderConfig();
    folderConfig.id = id;
    folderConfig.element = makeElement(doc);
    const folderConfigResult = await renderRegistration.fn.call(
      folderConfig,
      nativeRender,
      { force: true }
    );
    assert.equal(folderConfigResult, folderConfig, label + " resolves to its original configuration form");
    assert.equal(folderConfig.parent, host, label + " stays in the originating Tabbed window");
    assert.equal(host.children.get(id), folderConfig, label + " is registered as an overlay child");
    assert.equal(host._tabbedApps.has(id), false, label + " must not create a new Tabbed tab");
    assert.equal(folderConfig.element.classList.contains("tabbed-foundry-popup"), true,
      label + " receives popup styling");
  }

  // Third-party utility windows that identify themselves as configuration
  // applications should be overlays even when they are not DialogV2 instances
  // and are not in the built-in allowlist.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  class CalendarSettingsConfiguration extends ApplicationV2 {}
  const calendarSettings = new CalendarSettingsConfiguration();
  calendarSettings.id = "calendar-settings-configuration";
  calendarSettings.element = makeElement(doc);
  const calendarSettingsResult = await renderRegistration.fn.call(
    calendarSettings,
    nativeRender,
    { force: true }
  );
  assert.equal(calendarSettingsResult, calendarSettings);
  assert.equal(calendarSettings.parent, host);
  assert.equal(host.children.get(calendarSettings.id), calendarSettings,
    "semantic configuration windows are attached to the floating overlay layer");
  assert.equal(host._tabbedApps.has(calendarSettings.id), false,
    "semantic configuration windows do not create Tabbed tabs");
  assert.equal(calendarSettings.element.classList.contains("tabbed-foundry-popup"), true);

  // The MEJ edit action explicitly marks a standalone JournalEntryPage
  // editor. Generic page sheets remain eligible for normal MEJ navigation.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  class JournalEntryPageEditor extends DocumentSheetV2 {}
  const pageEditor = new JournalEntryPageEditor();
  pageEditor.id = "journal-entry-page-editor";
  pageEditor.document = { documentName: "JournalEntryPage" };
  pageEditor[Symbol.for("tabbed-foundry.mej-standalone-page-editor")] = true;
  pageEditor.element = makeElement(doc);
  const pageEditorResult = await renderRegistration.fn.call(pageEditor, nativeRender, { force: true });
  assert.equal(pageEditorResult, pageEditor);
  assert.equal(pageEditor.parent, host);
  assert.equal(host.children.get(pageEditor.id), pageEditor);
  assert.equal(host._tabbedApps.has(pageEditor.id), false,
    "standalone JournalEntryPage editors are overlays, not Tabbed tabs");
  assert.equal(pageEditor.element.classList.contains("tabbed-foundry-popup"), true);

  // Document sheets are new tabs, not floating overlays.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  class JournalEntrySheet extends DocumentSheetV2 {}
  const journalSheet = new JournalEntrySheet();
  journalSheet.id = "journal-entry-sheet";
  journalSheet.document = { documentName: "JournalEntry", id: "journal-entry-sheet-document" };
  journalSheet.element = makeElement(doc);
  // The normal tab adoption path also calls renderChild(), which re-enters
  // ApplicationV2.render(). Route this nested render through the same wrapper
  // to prove the outer pending route does not await itself.
  const journalNativeRender = journalSheet.render.bind(journalSheet);
  journalSheet.render = function (options = {}) {
    return renderRegistration.fn.call(this, journalNativeRender, options);
  };
  const journalResult = await renderRegistration.fn.call(journalSheet, journalNativeRender, { force: true });
  assert.equal(journalResult, journalSheet);
  assert.equal(journalSheet.nativeRenderCalls, 1,
    "normal Document-backed tab adoption reaches Foundry's renderer exactly once");
  assert.equal(journalSheet.parent, host);
  assert.equal(host._tabbedApps.get(journalSheet.id), journalSheet, "a Journal sheet is registered in the Tabbed tab collection");
  assert.ok(host.adoptedApps.includes(journalSheet));
  assert.equal(journalSheet.element.classList.contains("tabbed-foundry-popup"), false);

  // A composite application may create a temporary instance, await its
  // render, then call open(document) on the returned instance. Reuse the
  // already-visible instance so MEJ-style internal navigation stays inside it.
  class EnhancedJournalMock extends ApplicationV2 {
    static DEFAULT_OPTIONS = { id: "MonksEnhancedJournal" };
    constructor() {
      super();
      this.options = { id: "MonksEnhancedJournal" };
      this.openedDocuments = [];
    }
    async open(document, newtab, options) {
      this.openedDocuments.push({ document, newtab, options });
      this.currentDocument = document;
    }
  }
  const existingJournal = new EnhancedJournalMock();
  existingJournal.id = "existing-enhanced-journal";
  existingJournal.rendered = true;
  const journalClickTarget = {};
  existingJournal.element = makeElement(doc, [journalClickTarget]);
  existingJournal.parent = host;
  host._tabbedApps.set(existingJournal.id, existingJournal);
  firstDocument.dispatch("click", journalClickTarget, [journalClickTarget, existingJournal.element]);
  // A later interaction in another tab must not hide the actual composite
  // navigation owner from the ownership manager.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);

  const transientJournal = new EnhancedJournalMock();
  transientJournal.id = "transient-enhanced-journal";
  transientJournal.element = makeElement(doc);
  let transientNativeRenderCalls = 0;
  const transientRenderResult = await renderRegistration.fn.call(
    transientJournal,
    async function () {
      transientNativeRenderCalls += 1;
      this.rendered = true;
      return this;
    },
    { force: true }
  );
  assert.equal(transientRenderResult, existingJournal, "a new same-class navigation shell reuses the composite app already clicked");
  assert.equal(transientNativeRenderCalls, 0, "the temporary EnhancedJournal instance is not rendered as another window");
  assert.equal(host._tabbedApps.has(transientJournal.id), false, "internal journal navigation does not create a Tabbed tab");
  const internalJournalDocument = { uuid: "JournalEntry.internal-link" };
  await transientRenderResult.open(internalJournalDocument, false, { anchor: "section-2" });
  assert.equal(existingJournal.currentDocument, internalJournalDocument, "the existing Monk-style app receives the page navigation");
  assert.equal(existingJournal.openedDocuments[0].options.anchor, "section-2");

  // Some composite applications render their document sheet directly inside
  // their own DOM without registering it through renderChild. Their "Edit"
  // action calls that already-rendered sheet's render() again. Treat that as
  // an explicit request to open the embedded sheet in Tabbed, not as a native
  // refresh that escapes to the main Foundry document.
  const editPageTarget = {};
  const embeddedPageElement = makeElement(doc);
  const journalParentDocument = { uuid: "JournalEntry.monk-parent", parent: null };
  const embeddedPageDocument = {
    uuid: "JournalEntry.monk-parent.JournalEntryPage.edit",
    parent: journalParentDocument
  };
  existingJournal.document = journalParentDocument;
  existingJournal.element = makeElement(doc, [editPageTarget, embeddedPageElement]);
  firstDocument.dispatch("click", editPageTarget, [editPageTarget, existingJournal.element]);
  // Simulate another tab receiving input before the embedded sheet is rendered.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  class EmbeddedJournalPageSheet extends ApplicationV2 {}
  const embeddedJournalPageSheet = new EmbeddedJournalPageSheet();
  embeddedJournalPageSheet.id = "embedded-journal-page-sheet";
  embeddedJournalPageSheet.rendered = true;
  embeddedJournalPageSheet.document = embeddedPageDocument;
  embeddedJournalPageSheet.element = embeddedPageElement;
  let embeddedSheetNativeCalls = 0;
  const embeddedSheetResult = await renderRegistration.fn.call(
    embeddedJournalPageSheet,
    async function (options) {
      embeddedSheetNativeCalls += 1;
      this.rendered = true;
      this.renderOptions = options;
      return this;
    },
    { force: true }
  );
  assert.equal(embeddedSheetResult, embeddedJournalPageSheet, "an embedded sheet explicitly opened from its owning composite app becomes a Tabbed application");
  assert.equal(embeddedJournalPageSheet.parent, host);
  assert.equal(host._tabbedApps.get(embeddedJournalPageSheet.id), embeddedJournalPageSheet);
  assert.equal(embeddedSheetNativeCalls, 0, "the embedded sheet is moved through Tabbed adoption instead of rendering into the native Foundry document");
  assert.equal(existingJournal.openedDocuments.length, 1, "an explicit edit action is not swallowed by the composite app's generic open(document) navigation");

  // The same navigation-owner rule applies when a composite application is
  // nested under another Tabbed child, not only when it is a top-level tab.
  class NestedCompositeApplication extends ApplicationV2 {
    static DEFAULT_OPTIONS = { id: "nested-composite" };
    async open(document) { this.openedDocument = document; }
  }
  const outerApplication = new ApplicationV2();
  outerApplication.id = "outer-application";
  outerApplication.rendered = true;
  outerApplication.parent = host;
  outerApplication.children = new Map();
  outerApplication.element = makeElement(doc);
  host._tabbedApps.set(outerApplication.id, outerApplication);

  const nestedComposite = new NestedCompositeApplication();
  nestedComposite.id = "nested-composite-instance";
  nestedComposite.options = { id: "nested-composite" };
  nestedComposite.rendered = true;
  nestedComposite.parent = outerApplication;
  const nestedCompositeTarget = {};
  nestedComposite.element = makeElement(doc, [nestedCompositeTarget]);
  outerApplication.children.set(nestedComposite.id, nestedComposite);
  firstDocument.dispatch("click", nestedCompositeTarget, [nestedCompositeTarget, nestedComposite.element]);

  const transientNested = new NestedCompositeApplication();
  transientNested.id = "transient-nested-composite";
  transientNested.options = { id: "nested-composite" };
  transientNested.element = makeElement(doc);
  const nestedReuse = await renderRegistration.fn.call(transientNested, nativeRender, {});
  assert.equal(nestedReuse, nestedComposite, "nested composite applications retain their own navigation");

  // Composite applications can also host embedded documents as child sheets.
  // Route those through the source application's open() contract instead of
  // detaching the child document into the outer Tabbed workspace.
  class NotebookApplication extends ApplicationV2 {
    constructor() { super(); this.options = { id: "notebook" }; }
    async open(document) { this.openedDocument = document; }
  }
  const parentDocument = { uuid: "JournalEntry.parent", parent: null };
  const notebook = new NotebookApplication();
  notebook.id = "notebook-host";
  notebook.rendered = true;
  notebook.document = parentDocument;
  notebook.element = makeElement(doc, [{}]);
  notebook.parent = host;
  host._tabbedApps.set(notebook.id, notebook);
  const notebookClick = {};
  notebook.element = makeElement(doc, [notebookClick]);
  firstDocument.dispatch("click", notebookClick, [notebookClick, notebook.element]);

  class EmbeddedPageSheet extends ApplicationV2 {}
  const embeddedPage = { uuid: "JournalEntry.parent.JournalEntryPage.child", parent: parentDocument };
  const embeddedSheet = new EmbeddedPageSheet();
  embeddedSheet.id = "embedded-page-sheet";
  embeddedSheet.document = embeddedPage;
  embeddedSheet.element = makeElement(doc);
  let embeddedNativeRenderCalls = 0;
  const embeddedResult = await renderRegistration.fn.call(
    embeddedSheet,
    async function () {
      embeddedNativeRenderCalls += 1;
      this.rendered = true;
      return this;
    },
    {}
  );
  assert.equal(embeddedResult, notebook, "embedded document navigation is delegated to the owning application");
  assert.equal(notebook.openedDocument, embeddedPage);
  assert.equal(embeddedNativeRenderCalls, 0);
  assert.equal(host._tabbedApps.has(embeddedSheet.id), false);

  // A newly-created JournalEntry is not a child of the document currently
  // displayed in MEJ. When the click originates in MEJ, delegate that document
  // to EnhancedJournal.open() instead of adopting its sheet as a Tabbed tab.
  class EnhancedJournal extends ApplicationV2 {
    static DEFAULT_OPTIONS = { id: "MonksEnhancedJournal" };
    constructor() {
      super();
      this.options = { id: "MonksEnhancedJournal" };
      this.openedDocuments = [];
      this.tabs = [];
      this.rejectNextNavigation = false;
      this.throwNextNavigation = false;
      this.leaveActiveFlagNextNavigation = false;
      this.leavePageIdNextNavigation = false;
    }
    _setTabs(tabs) {
      this.tabs = tabs;
      this.tabs.active = (findone = true) => {
        let tab = this.tabs.find(candidate => candidate.active);
        if (findone && tab === undefined && this.tabs.length > 0) tab = this.tabs[0];
        return tab;
      };
    }
    async open(document, newtab, options) {
      this.openedDocuments.push({ document, newtab, options });
      if (this.throwNextNavigation) {
        this.throwNextNavigation = false;
        throw new Error("simulated MEJ subsheet navigation failure");
      }
      if (this.rejectNextNavigation) {
        this.rejectNextNavigation = false;
        return false;
      }
      const entity = document.documentName === "JournalEntryPage" ? document.parent : document;
      const keepActiveFlagOff = this.leaveActiveFlagNextNavigation;
      const keepPageIdOff = this.leavePageIdNextNavigation;
      this.leaveActiveFlagNextNavigation = false;
      this.leavePageIdNextNavigation = false;
      this._setTabs([{
        entityId: entity.uuid,
        pageId: document.documentName === "JournalEntryPage" && !keepPageIdOff ? document.id : undefined,
        active: !keepActiveFlagOff
      }]);
      this.document = document;
    }
  }
  const enhancedJournal = new EnhancedJournal();
  enhancedJournal.id = "enhanced-journal-owner";
  enhancedJournal.rendered = true;
  const enhancedJournalTarget = {};
  enhancedJournal.element = makeElement(doc, [enhancedJournalTarget]);
  host._tabbedApps.set(enhancedJournal.id, enhancedJournal);
  firstDocument.dispatch("click", enhancedJournalTarget, [enhancedJournalTarget, enhancedJournal.element]);

  const newlyCreatedEntry = {
    documentName: "JournalEntry",
    id: "newly-created-entry",
    uuid: "JournalEntry.newly-created-entry"
  };
  class NewlyCreatedJournalEntrySheet extends ApplicationV2 {}
  const newlyCreatedEntrySheet = new NewlyCreatedJournalEntrySheet();
  newlyCreatedEntrySheet.id = "newly-created-entry-sheet";
  newlyCreatedEntrySheet.document = newlyCreatedEntry;
  newlyCreatedEntrySheet.element = makeElement(doc);
  let newEntryNativeRenderCalls = 0;
  const newEntryResult = await renderRegistration.fn.call(
    newlyCreatedEntrySheet,
    async function () {
      newEntryNativeRenderCalls += 1;
      this.rendered = true;
      return this;
    },
    { force: true }
  );
  assert.equal(newEntryResult, enhancedJournal,
    "a newly-created JournalEntry is routed through the MEJ navigation owner");
  assert.equal(enhancedJournal.openedDocuments.length, 1);
  assert.equal(enhancedJournal.openedDocuments[0].document, newlyCreatedEntry);
  assert.equal(newEntryNativeRenderCalls, 0,
    "the standalone JournalEntry sheet is not rendered for a document opened by MEJ");
  assert.equal(host._tabbedApps.has(newlyCreatedEntrySheet.id), false,
    "a JournalEntry created from MEJ does not become a new Tabbed tab");

  // An explicit MEJ page-edit action creates a standalone JournalEntryPage
  // sheet. Do not route this editor through the MEJ parent navigation method.
  const standalonePageDocument = {
    documentName: "JournalEntryPage",
    id: "standalone-mej-page-editor",
    uuid: "JournalEntry.newly-created-entry.JournalEntryPage.standalone-mej-page-editor",
    parent: newlyCreatedEntry
  };
  class StandaloneMEJPageEditor extends ApplicationV2 {}
  const standaloneMEJPageEditor = new StandaloneMEJPageEditor();
  standaloneMEJPageEditor.id = "standalone-mej-page-editor-app";
  standaloneMEJPageEditor.rendered = true;
  standaloneMEJPageEditor.document = standalonePageDocument;
  standaloneMEJPageEditor.element = makeElement(doc);
  Object.defineProperty(
    standaloneMEJPageEditor,
    Symbol.for("tabbed-foundry.mej-standalone-page-editor"),
    { value: true }
  );
  const navigationCountBeforePageEdit = enhancedJournal.openedDocuments.length;
  const standalonePageEditResult = await renderRegistration.fn.call(
    standaloneMEJPageEditor,
    nativeRender,
    { force: true }
  );
  assert.equal(standalonePageEditResult, standaloneMEJPageEditor,
    "an explicitly marked MEJ page editor is rendered as a floating Tabbed popup");
  assert.equal(standaloneMEJPageEditor.parent, host);
  assert.equal(host.children.get(standaloneMEJPageEditor.id), standaloneMEJPageEditor,
    "the standalone editor belongs to the host's floating child layer");
  assert.equal(host._tabbedApps.has(standaloneMEJPageEditor.id), false,
    "the standalone editor is not inserted into the pane tab collection");
  assert.equal(standaloneMEJPageEditor.element.classList.contains("tabbed-foundry-popup"), true,
    "the standalone editor receives the popup stacking class above the pane tabs");
  assert.equal(enhancedJournal.openedDocuments.length, navigationCountBeforePageEdit,
    "an explicit page edit is not swallowed by EnhancedJournal.open()");

  // Reproduce MEJ 14.02's create-entry flow: the initial click is in MEJ,
  // the native directory opens a modal create dialog, and the final Journal
  // sheet is rendered after clicking the dialog. The origin must survive both
  // application transitions so the entry opens inside MEJ, not as a Tabbed tab.
  firstDocument.dispatch("click", enhancedJournalTarget, [enhancedJournalTarget, enhancedJournal.element]);
  const createEntryDialog = new DialogV2();
  createEntryDialog.id = "mej-create-entry-dialog";
  createEntryDialog.options = { modal: true };
  const createEntryDialogTarget = {};
  createEntryDialog.element = makeElement(doc, [createEntryDialogTarget]);
  const createEntryDialogResult = await renderRegistration.fn.call(
    createEntryDialog,
    nativeRender,
    { force: true }
  );
  assert.equal(createEntryDialogResult, createEntryDialog);
  assert.equal(createEntryDialog.parent, host,
    "MEJ's intermediate create dialog stays in the originating Tabbed window");
  assert.equal(createEntryDialog.options.modal, false,
    "a modal DialogV2 routed into a detached Tabbed window no longer installs a global Foundry modal blocker");
  assert.ok(
    host.element.querySelector().children.some(child => child.className === "tabbed-foundry-modal-shield"),
    "the modal state is represented by a local shield inside the Tabbed window"
  );

  firstDocument.dispatch("click", createEntryDialogTarget, [createEntryDialogTarget, createEntryDialog.element]);
  const entryFromModal = {
    documentName: "JournalEntry",
    id: "entry-created-through-dialog",
    uuid: "JournalEntry.entry-created-through-dialog"
  };
  const entryFromModalSheet = new NewlyCreatedJournalEntrySheet();
  entryFromModalSheet.id = "entry-created-through-dialog-sheet";
  entryFromModalSheet.document = entryFromModal;
  entryFromModalSheet.element = makeElement(doc);
  const entryFromModalResult = await renderRegistration.fn.call(
    entryFromModalSheet,
    nativeRender,
    { force: true }
  );
  assert.equal(entryFromModalResult, enhancedJournal,
    "a Journal created through an intermediate dialog is returned to its original MEJ application");
  assert.equal(enhancedJournal.openedDocuments.at(-1).document, entryFromModal);
  assert.equal(host._tabbedApps.has(entryFromModalSheet.id), false,
    "a Journal created after a MEJ dialog does not become a separate Tabbed tab");

  // In the real MEJ layout, the Journal sheet can be attached inside the
  // EnhancedJournal application's DOM. The generic embedded-sheet detection
  // must not pre-empt MEJ's own open() navigation for a newly-created entry.
  firstDocument.dispatch("click", enhancedJournalTarget, [enhancedJournalTarget, enhancedJournal.element]);
  const nestedEntryDocument = {
    documentName: "JournalEntry",
    id: "nested-entry-created-inside-mej",
    uuid: "JournalEntry.nested-entry-created-inside-mej"
  };
  const nestedEntrySheet = new NewlyCreatedJournalEntrySheet();
  nestedEntrySheet.id = "nested-entry-sheet-inside-mej";
  nestedEntrySheet.document = nestedEntryDocument;
  nestedEntrySheet.element = makeElement(doc);
  nestedEntrySheet.element.parentElement = enhancedJournal.element;
  const nestedEntryResult = await renderRegistration.fn.call(
    nestedEntrySheet,
    nativeRender,
    { force: true }
  );
  assert.equal(nestedEntryResult, enhancedJournal,
    "a Journal sheet nested in MEJ's DOM is delegated to EnhancedJournal.open()");
  assert.equal(enhancedJournal.openedDocuments.at(-1).document, nestedEntryDocument);
  assert.equal(nestedEntrySheet.parent, null);
  assert.equal(host._tabbedApps.has(nestedEntrySheet.id), false,
    "a nested Journal sheet is not adopted as a duplicate Tabbed tab");

  assert.equal(
    host.element.querySelector().children.some(child => child.className === "tabbed-foundry-modal-shield"),
    false,
    "successful MEJ navigation releases the originating modal shield even before the dialog close callback"
  );

  createEntryDialog.dispatchAppEvent("close");
  for (const callback of hooks.get("closeApplicationV2") ?? []) callback(createEntryDialog);
  assert.equal(
    host.element.querySelector().children.some(child => child.className === "tabbed-foundry-modal-shield"),
    false,
    "closing the modal dialog removes the Tabbed-local shield"
  );

  // MEJ 14.02's tabs.active() defaults to the first tab when no explicit
  // active flag has been restored. The router must not call active(false).
  enhancedJournal.leaveActiveFlagNextNavigation = true;
  firstDocument.dispatch("click", enhancedJournalTarget, [enhancedJournalTarget, enhancedJournal.element]);
  const fallbackActiveDocument = {
    documentName: "JournalEntry",
    id: "fallback-active-entry",
    uuid: "JournalEntry.fallback-active-entry"
  };
  const fallbackActiveSheet = new NewlyCreatedJournalEntrySheet();
  fallbackActiveSheet.id = "fallback-active-journal-sheet";
  fallbackActiveSheet.document = fallbackActiveDocument;
  fallbackActiveSheet.element = makeElement(doc);
  const fallbackActiveResult = await renderRegistration.fn.call(
    fallbackActiveSheet,
    nativeRender,
    { force: true }
  );
  assert.equal(fallbackActiveResult, enhancedJournal,
    "a successful MEJ navigation is accepted through its tabs.active() fallback");
  assert.equal(enhancedJournal.tabs[0].active, false,
    "the fixture reproduces MEJ's fallback active tab without an active flag");
  assert.equal(host._tabbedApps.has(fallbackActiveSheet.id), false);

  // MEJ 14.02 may reuse a tab whose entityId already matches the JournalEntry
  // while retaining an older/empty pageId. That is still internal Journal
  // ownership and must not produce a duplicate Tabbed sheet.
  firstDocument.dispatch("click", enhancedJournalTarget, [enhancedJournalTarget, enhancedJournal.element]);
  const existingJournalEntity = {
    documentName: "JournalEntry",
    id: "existing-page-entry",
    uuid: "JournalEntry.existing-page-entry"
  };
  enhancedJournal._setTabs([{
    entityId: existingJournalEntity.uuid,
    pageId: "an-older-page",
    active: true
  }]);
  enhancedJournal.leavePageIdNextNavigation = true;
  const existingJournalPage = {
    documentName: "JournalEntryPage",
    id: "new-page-without-pageid",
    uuid: "JournalEntry.existing-page-entry.JournalEntryPage.new-page-without-pageid",
    parent: existingJournalEntity
  };
  const existingJournalPageSheet = new NewlyCreatedJournalEntrySheet();
  existingJournalPageSheet.id = "existing-journal-page-sheet";
  existingJournalPageSheet.document = existingJournalPage;
  existingJournalPageSheet.element = makeElement(doc);
  const existingPageResult = await renderRegistration.fn.call(
    existingJournalPageSheet,
    nativeRender,
    { force: true }
  );
  assert.equal(existingPageResult, enhancedJournal,
    "a matching MEJ JournalEntry remains internal even if pageId is not rewritten");
  assert.equal(host._tabbedApps.has(existingJournalPageSheet.id), false,
    "a page belonging to an already-open MEJ JournalEntry is not duplicated as a Tabbed tab");

  // A JournalEntryPage sheet can already have been rendered as a standalone
  // application before MEJ claims it. Its previous rendered state must not
  // bypass MEJ's open() contract or send the page back to Foundry's workspace.
  firstDocument.dispatch("click", enhancedJournalTarget, [enhancedJournalTarget, enhancedJournal.element]);
  const preRenderedJournalEntity = {
    documentName: "JournalEntry",
    id: "pre-rendered-entry",
    uuid: "JournalEntry.pre-rendered-entry"
  };
  const preRenderedJournalPage = {
    documentName: "JournalEntryPage",
    id: "pre-rendered-page",
    uuid: "JournalEntry.pre-rendered-entry.JournalEntryPage.pre-rendered-page",
    parent: preRenderedJournalEntity
  };
  const preRenderedJournalSheet = new NewlyCreatedJournalEntrySheet();
  preRenderedJournalSheet.id = "pre-rendered-journal-page-sheet";
  preRenderedJournalSheet.document = preRenderedJournalPage;
  preRenderedJournalSheet.rendered = true;
  preRenderedJournalSheet.element = makeElement(doc);
  let preRenderedSheetNativeCalls = 0;
  const preRenderedSheetResult = await renderRegistration.fn.call(
    preRenderedJournalSheet,
    async function () {
      preRenderedSheetNativeCalls += 1;
      return this;
    },
    { force: true }
  );
  assert.equal(preRenderedSheetResult, enhancedJournal,
    "an already-rendered JournalEntryPage is still routed through its MEJ owner");
  assert.equal(enhancedJournal.openedDocuments.at(-1).document, preRenderedJournalPage,
    "MEJ receives the previously rendered page as its navigation target");
  assert.equal(preRenderedSheetNativeCalls, 0,
    "the pre-rendered sheet does not escape to the main Foundry workspace");
  assert.equal(host._tabbedApps.has(preRenderedJournalSheet.id), false,
    "the pre-rendered MEJ page is not duplicated as another Tabbed tab");

  // Foundry's JournalEntrySheet.getPageSheet() creates inline page-view
  // applications with tag=div, mode=view, and an unframed/unpositioned
  // window. Their native render must create sheet.element so the parent
  // JournalEntrySheet._renderPageView() can remove its class and append it to
  // the journal page container. They are not document navigation requests.
  const inlineViewParent = {
    documentName: "JournalEntry",
    id: "inline-view-parent",
    uuid: "JournalEntry.inline-view-parent"
  };
  enhancedJournal.document = inlineViewParent;
  firstDocument.dispatch("click", enhancedJournalTarget, [enhancedJournalTarget, enhancedJournal.element]);
  const inlineViewDocument = {
    documentName: "JournalEntryPage",
    id: "inline-view-page",
    uuid: "JournalEntry.inline-view-parent.JournalEntryPage.inline-view-page",
    parent: inlineViewParent
  };
  class InlineJournalPageView extends ApplicationV2 {}
  const inlinePageView = new InlineJournalPageView();
  inlinePageView.id = "inline-view-page-application";
  inlinePageView.document = inlineViewDocument;
  inlinePageView.options = {
    id: "inline-view-page-application",
    tag: "div",
    mode: "view",
    window: { frame: false, positioned: false }
  };
  inlinePageView.element = undefined;
  const previousMEJNavigationCount = enhancedJournal.openedDocuments.length;
  let inlinePageNativeRenderCalls = 0;
  const inlinePageRenderResult = await renderRegistration.fn.call(
    inlinePageView,
    async function () {
      inlinePageNativeRenderCalls += 1;
      this.element = makeElement(doc);
      this.rendered = true;
      return this;
    }.bind(inlinePageView),
    { force: true }
  );
  assert.equal(inlinePageNativeRenderCalls, 1,
    "inline Journal page views use Foundry's native renderer");
  assert.equal(inlinePageRenderResult, inlinePageView,
    "the inline page view render resolves to the page-sheet instance");
  assert.ok(inlinePageView.element,
    "the native inline render creates the element required by _renderPageView()");
  assert.equal(inlinePageView.parent, null,
    "an inline page view is not adopted as a separate Tabbed application");
  assert.equal(host._tabbedApps.has(inlinePageView.id), false,
    "an inline page view does not create a separate Tabbed tab");
  assert.equal(enhancedJournal.openedDocuments.length, previousMEJNavigationCount,
    "rendering an inline page view does not trigger MEJ.open() navigation");

  // MEJ-owned JournalEntryPage sheets can use options other than Foundry's
  // core inline-view defaults. The explicit enhancedjournal owner reference
  // must still keep them inside the owning Journal application.
  enhancedJournal.renderSubSheet = async () => {};
  const embeddedMEJPageSheet = new InlineJournalPageView();
  embeddedMEJPageSheet.id = "embedded-mej-page-sheet";
  embeddedMEJPageSheet.document = inlineViewDocument;
  embeddedMEJPageSheet.options = {
    id: "embedded-mej-page-sheet",
    tag: "form",
    mode: "edit",
    window: { frame: true, positioned: true }
  };
  embeddedMEJPageSheet.enhancedjournal = enhancedJournal;
  let embeddedMEJPageNativeCalls = 0;
  const embeddedMEJPageResult = await renderRegistration.fn.call(
    embeddedMEJPageSheet,
    async function () {
      embeddedMEJPageNativeCalls += 1;
      this.rendered = true;
      return this;
    }.bind(embeddedMEJPageSheet),
    { force: true }
  );
  assert.equal(embeddedMEJPageNativeCalls, 1,
    "MEJ-owned JournalEntryPage sheets bypass independent Tabbed adoption even without core inline-view options");
  assert.equal(embeddedMEJPageResult, embeddedMEJPageSheet);
  assert.equal(embeddedMEJPageSheet.parent, null);
  assert.equal(host._tabbedApps.has(embeddedMEJPageSheet.id), false);
  assert.equal(enhancedJournal.openedDocuments.length, previousMEJNavigationCount,
    "rendering an MEJ-owned internal page does not create another MEJ navigation");

  // A create flow can cross an intermediate DialogV2 and then construct its
  // JournalEntry sheet in a separate, not-yet-registered Document. Preserve
  // the front dialog's full origin chain and return the entry to MEJ.
  firstDocument.dispatch("click", enhancedJournalTarget, [enhancedJournalTarget, enhancedJournal.element]);
  const foreignCreateDialog = new DialogV2();
  foreignCreateDialog.id = "mej-create-entry-foreign-dialog";
  foreignCreateDialog.options = { modal: true };
  const foreignCreateTarget = {};
  foreignCreateDialog.element = makeElement(doc, [foreignCreateTarget]);
  const foreignCreateResult = await renderRegistration.fn.call(
    foreignCreateDialog,
    nativeRender,
    { force: true }
  );
  assert.equal(foreignCreateResult, foreignCreateDialog);
  assert.equal(foreignCreateDialog.parent, host);
  firstDocument.dispatch("click", foreignCreateTarget, [foreignCreateTarget, foreignCreateDialog.element]);
  ApplicationV2.frontApp = foreignCreateDialog;

  const entryFromForeignDocument = {
    documentName: "JournalEntry",
    id: "entry-created-in-foreign-document",
    uuid: "JournalEntry.entry-created-in-foreign-document"
  };
  const entryFromForeignSheet = new NewlyCreatedJournalEntrySheet();
  entryFromForeignSheet.id = "entry-created-in-foreign-document-sheet";
  entryFromForeignSheet.document = entryFromForeignDocument;
  const foreignEntryDocument = makeDocument();
  entryFromForeignSheet.element = makeElement(foreignEntryDocument.document);
  const entryFromForeignResult = await renderRegistration.fn.call(
    entryFromForeignSheet,
    nativeRender,
    { force: true }
  );
  assert.equal(entryFromForeignResult, enhancedJournal,
    "a new Journal created in another Document still follows its originating MEJ tab");
  assert.equal(enhancedJournal.openedDocuments.at(-1).document, entryFromForeignDocument);
  assert.equal(entryFromForeignSheet.parent, null,
    "MEJ-owned Journal navigation does not create a second Tabbed sheet");
  assert.equal(host._tabbedApps.has(entryFromForeignSheet.id), false);
  ApplicationV2.frontApp = null;

  // MEJ can resolve open() without switching tabs when a nested subsheet
  // refuses to close. In that case, the new Journal sheet must not disappear.
  enhancedJournal.rejectNextNavigation = true;
  firstDocument.dispatch("click", enhancedJournalTarget, [enhancedJournalTarget, enhancedJournal.element]);
  const refusedJournalDocument = {
    documentName: "JournalEntry",
    id: "refused-navigation-entry",
    uuid: "JournalEntry.refused-navigation-entry"
  };
  const refusedJournalSheet = new NewlyCreatedJournalEntrySheet();
  refusedJournalSheet.id = "refused-navigation-journal-sheet";
  refusedJournalSheet.document = refusedJournalDocument;
  refusedJournalSheet.element = makeElement(doc);
  const refusedJournalResult = await renderRegistration.fn.call(refusedJournalSheet, nativeRender, { force: true });
  assert.equal(refusedJournalResult, refusedJournalSheet,
    "an MEJ navigation that does not activate the requested Journal falls back to normal rendering");
  assert.equal(refusedJournalSheet.parent, host);
  assert.equal(host._tabbedApps.get(refusedJournalSheet.id), refusedJournalSheet,
    "a Journal sheet is retained as a normal Tabbed tab when MEJ declines navigation");

  // Exceptions from MEJ's open() must also fall back instead of leaving the
  // new Journal document unrendered and the workspace apparently empty.
  enhancedJournal.throwNextNavigation = true;
  firstDocument.dispatch("click", enhancedJournalTarget, [enhancedJournalTarget, enhancedJournal.element]);
  const throwingJournalDocument = {
    documentName: "JournalEntry",
    id: "throwing-navigation-entry",
    uuid: "JournalEntry.throwing-navigation-entry"
  };
  const throwingJournalSheet = new NewlyCreatedJournalEntrySheet();
  throwingJournalSheet.id = "throwing-navigation-journal-sheet";
  throwingJournalSheet.document = throwingJournalDocument;
  throwingJournalSheet.element = makeElement(doc);
  const throwingJournalResult = await renderRegistration.fn.call(throwingJournalSheet, nativeRender, { force: true });
  assert.equal(throwingJournalResult, throwingJournalSheet,
    "an MEJ navigation exception falls back to normal rendering");
  assert.equal(throwingJournalSheet.parent, host);
  assert.equal(host._tabbedApps.get(throwingJournalSheet.id), throwingJournalSheet);

  // The MEJ navigation must not leave Tabbed's interaction context or routing
  // queue blocked. A subsequent click in the same host can still open a modal.
  firstDocument.dispatch("click", enhancedJournalTarget, [enhancedJournalTarget, enhancedJournal.element]);
  const afterMejNavigationDialog = new DialogV2();
  afterMejNavigationDialog.id = "after-mej-navigation-dialog";
  afterMejNavigationDialog.element = makeElement(doc);
  const afterMejNavigationResult = await renderRegistration.fn.call(
    afterMejNavigationDialog,
    nativeRender,
    { force: true }
  );
  assert.equal(afterMejNavigationResult, afterMejNavigationDialog);
  assert.equal(afterMejNavigationDialog.parent, host,
    "subsequent Tabbed interactions remain routable after MEJ document navigation");

  // An unknown third-party application backed by a Document remains a
  // normal Tabbed tab; its child dialogs still inherit the originating host.
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  class ThirdPartyApplication extends ApplicationV2 {}
  const thirdParty = new ThirdPartyApplication();
  thirdParty.id = "third-party-application";
  thirdParty.document = { documentName: "JournalEntry", id: "third-party-document" };
  const thirdPartyActionTarget = {};
  thirdParty.element = makeElement(doc, [thirdPartyActionTarget]);
  const thirdPartyResult = await renderRegistration.fn.call(thirdParty, nativeRender, {});
  assert.equal(thirdPartyResult, thirdParty);
  assert.equal(thirdParty.parent, host, "unknown ApplicationV2 subclasses are not left in the native Foundry workspace");
  assert.equal(host._tabbedApps.get(thirdParty.id), thirdParty);

  // A second-generation application created by an unknown third-party app
  // inherits the same host ownership without any module-specific integration.
  firstDocument.dispatch("click", thirdPartyActionTarget, [thirdPartyActionTarget, thirdParty.element]);
  const thirdPartyDialog = new DialogV2();
  thirdPartyDialog.id = "third-party-child-dialog";
  thirdPartyDialog.element = makeElement(doc);
  const thirdPartyDialogResult = await renderRegistration.fn.call(thirdPartyDialog, nativeRender, { force: true });
  assert.equal(thirdPartyDialogResult, thirdPartyDialog);
  assert.equal(thirdPartyDialog.parent, host, "nested third-party interfaces remain owned by the original Tabbed session");

  // The most recently interacted-with app determines ownership when multiple
  // Tabbed hosts share one Document.
  firstDocument.dispatch("click", secondTarget, [secondTarget, secondChild.element]);
  const secondHostDialog = new DialogV2();
  secondHostDialog.id = "second-host-dialog";
  secondHostDialog.element = makeElement(doc);
  const secondHostResult = await renderRegistration.fn.call(secondHostDialog, nativeRender, {});
  assert.equal(secondHostResult, secondHostDialog);
  assert.equal(secondHostDialog.parent, secondHost, "the interaction is routed to the host that owns its source app");
  assert.equal(host.children.has(secondHostDialog.id), false);

  // A macro host moves from the shared main Document into its own detached
  // Electron Document. Only that host's old-document registration is removed.
  const detachedMacroDocument = makeDocument();
  const detachedWindow = { document: detachedMacroDocument.document };
  for (const callback of hooks.get("openDetachedWindow") ?? []) {
    callback("tabbed-window-2", detachedWindow);
  }
  secondHost.element.ownerDocument = detachedMacroDocument.document;
  secondChild.element.ownerDocument = detachedMacroDocument.document;
  assert.ok(firstDocument.listeners.has("click"), "the first host remains bound to the shared main document");
  assert.equal(firstDocument.listeners.get("click").length, 2, "the second host is removed while the primary-workspace and first-host listeners remain");

  const detachedTarget = {};
  secondChild.element = makeElement(detachedMacroDocument.document, [detachedTarget]);
  detachedMacroDocument.dispatch("contextmenu", detachedTarget, [detachedTarget, secondChild.element]);
  const detachedDialog = new DialogV2();
  detachedDialog.id = "detached-macro-dialog";
  detachedDialog.element = makeElement(detachedMacroDocument.document);
  const detachedResult = await renderRegistration.fn.call(detachedDialog, nativeRender, {});
  assert.equal(detachedResult, detachedDialog);
  assert.equal(detachedDialog.parent, secondHost, "a macro-created host captures pop-ups in its own Electron document");

  // An async action in one detached host must not be redirected when the user
  // interacts with a different Tabbed session before that action finishes.
  let releaseDelayedOperation;
  const delayedOperationGate = new Promise(resolve => {
    releaseDelayedOperation = resolve;
  });
  const delayedTarget = {};
  secondChild.element = makeElement(detachedMacroDocument.document, [delayedTarget]);
  detachedMacroDocument.dispatch("click", delayedTarget, [delayedTarget, secondChild.element]);
  const delayedDialog = new DialogV2();
  delayedDialog.id = "delayed-second-host-dialog";
  delayedDialog.element = makeElement(detachedMacroDocument.document);
  const delayedRoute = (async () => {
    await delayedOperationGate;
    return renderRegistration.fn.call(delayedDialog, nativeRender, { force: true });
  })();
  await Promise.resolve();
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  releaseDelayedOperation();
  const delayedResult = await delayedRoute;
  assert.equal(delayedResult, delayedDialog);
  assert.equal(delayedDialog.parent, secondHost, "a pending operation remains bound to its own Document and host");

  // A truly native document must not inherit ownership from either Tabbed host.
  const nativeDocumentContext = makeDocument();
  const nativeDialog = new DialogV2();
  nativeDialog.id = "unowned-native-dialog";
  nativeDialog.element = makeElement(nativeDocumentContext.document);
  let nativeDocumentRenderCalls = 0;
  await renderRegistration.fn.call(nativeDialog, async function () {
    nativeDocumentRenderCalls += 1;
    this.rendered = true;
    return this;
  }, { force: true });
  assert.equal(nativeDocumentRenderCalls, 1);
  assert.equal(nativeDialog.parent, null, "applications created in an unowned document retain native behavior");

  // Focus changes do not erase ownership for the detached host document.
  // A delayed operation that completes after focus moves still belongs to Tabbed.
  detachedMacroDocument.blur();
  const outsideDialog = new DialogV2();
  outsideDialog.id = "outside-foundry-dialog";
  outsideDialog.element = makeElement(detachedMacroDocument.document);
  let outsideNativeCalls = 0;
  const outsideNativeRender = async function (options) {
    outsideNativeCalls += 1;
    this.rendered = true;
    this.renderOptions = options;
    return this;
  }.bind(outsideDialog);
  const outsideResult = await renderRegistration.fn.call(outsideDialog, outsideNativeRender, {});
  assert.equal(outsideResult, outsideDialog);
  assert.equal(outsideNativeCalls, 0, "a delayed render in the owned document remains inside Tabbed after blur");
  assert.equal(outsideDialog.parent, secondHost);

  // Clicking Tabbed chrome does not erase document ownership. A UI launched
  // from the Tabbed window still belongs to the same host.
  detachedMacroDocument.setFocused(true);
  let tabChromeChildContainsCalls = 0;
  const nativeChildContains = secondChild.element.contains;
  secondChild.element.contains = target => {
    tabChromeChildContainsCalls += 1;
    return nativeChildContains(target);
  };
  const tabChromeCloseTarget = {
    dataset: {},
    closest(selector) {
      return selector === ".tabbed-foundry-tab" ? { dataset: { appId: secondChild.id } } : null;
    }
  };
  detachedMacroDocument.dispatch("click", tabChromeCloseTarget);
  assert.equal(tabChromeChildContainsCalls, 0,
    "clicks on Tabbed chrome do not call contains() across every managed child application");
  const afterChromeDialog = new DialogV2();
  afterChromeDialog.id = "after-chrome-dialog";
  afterChromeDialog.element = makeElement(detachedMacroDocument.document);
  let afterChromeNativeCalls = 0;
  await renderRegistration.fn.call(afterChromeDialog, async function () {
    afterChromeNativeCalls += 1;
    return this;
  }, {});
  assert.equal(afterChromeNativeCalls, 0, "document ownership survives clicks on Tabbed chrome");
  assert.equal(afterChromeDialog.parent, secondHost);

  // Critical cross-document case: the user interacts with a child application
  // in a detached Tabbed Document, but the new ApplicationV2 creates its
  // HTMLElement in the primary Foundry Document. The owner must come from the
  // initiating Tabbed interaction, not from the new element's ownerDocument.
  const thirdDocument = makeDocument();
  const thirdHost = makeHost("tabbed-third-session", thirdDocument.document, "tabbed-window-3");
  const thirdTarget = {};
  const thirdChild = new ApplicationV2();
  thirdChild.id = "third-session-child";
  thirdChild.rendered = true;
  thirdChild.element = makeElement(thirdDocument.document, [thirdTarget]);
  thirdHost._tabbedApps.set(thirdChild.id, thirdChild);
  allHosts.push(thirdHost);
  for (const callback of hooks.get("renderApplicationV2") ?? []) {
    callback(thirdHost, { ownerDocument: thirdDocument.document });
  }

  // Legacy MEJ owners do not always attach an enhancedjournal reference
  // or inline-view options to the JournalEntryPage application they render.
  const thirdMEJOwner = new ApplicationV2();
  thirdMEJOwner.id = "third-session-mej-owner";
  thirdMEJOwner.options = { id: "MonksEnhancedJournal" };
  thirdMEJOwner.rendered = true;
  thirdMEJOwner.open = async () => true;
  thirdHost._tabbedApps.set(thirdMEJOwner.id, thirdMEJOwner);

  // Internal MEJ JournalEntryPage views are render targets inside their owner,
  // not standalone applications to recover into the Tabbed workspace.
  const internalMEJPageView = new ApplicationV2();
  internalMEJPageView.id = "lifecycle-internal-mej-page-view";
  internalMEJPageView.document = { documentName: "JournalEntryPage" };
  internalMEJPageView.enhancedjournal = {
    open() {},
    renderSubSheet() {}
  };
  internalMEJPageView.rendered = true;
  internalMEJPageView.element = makeElement(thirdDocument.document);
  for (const callback of hooks.get("renderApplicationV2") ?? []) {
    callback(internalMEJPageView, { ownerDocument: thirdDocument.document });
  }
  await Promise.resolve();
  assert.equal(internalMEJPageView.parent, null,
    "the lifecycle recovery hook does not adopt an MEJ-owned internal page view");
  assert.equal(thirdHost.adoptedApps?.includes(internalMEJPageView) ?? false, false,
    "an embedded MEJ page remains inside the application that owns its Journal view");

  const legacyInternalPageElement = makeElement(thirdDocument.document);
  thirdMEJOwner.element = makeElement(thirdDocument.document, [legacyInternalPageElement]);
  const legacyInternalJournalPageView = new ApplicationV2();
  legacyInternalJournalPageView.id = "legacy-internal-mej-page-view";
  legacyInternalJournalPageView.document = { documentName: "JournalEntryPage" };
  legacyInternalJournalPageView.rendered = true;
  legacyInternalJournalPageView.element = legacyInternalPageElement;
  for (const callback of hooks.get("renderApplicationV2") ?? []) {
    callback(legacyInternalJournalPageView, { ownerDocument: thirdDocument.document });
  }
  await Promise.resolve();
  assert.equal(legacyInternalJournalPageView.parent, null,
    "a legacy Journal page rendered inside the managed MEJ DOM is not recovered as a standalone tab");
  assert.equal(thirdHost.adoptedApps?.includes(legacyInternalJournalPageView) ?? false, false,
    "DOM containment preserves legacy MEJ-owned Journal page views");

  // In contrast, a separate editable page sheet opened from a real
  // Tabbed interaction is not internal merely because MEJ is another managed tab.
  thirdDocument.dispatch("click", thirdTarget, [thirdTarget, thirdChild.element]);
  const editableJournalPageSheet = new ApplicationV2();
  editableJournalPageSheet.id = "editable-journal-page-sheet";
  editableJournalPageSheet.document = { documentName: "JournalEntryPage" };
  editableJournalPageSheet.options = { tag: "form" };
  editableJournalPageSheet.rendered = true;
  editableJournalPageSheet.element = makeElement(thirdDocument.document);
  for (const callback of hooks.get("renderApplicationV2") ?? []) {
    callback(editableJournalPageSheet, { ownerDocument: thirdDocument.document });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(editableJournalPageSheet.parent, thirdHost,
    "a standalone Journal page editor is recovered into Tabbed even with a MEJ tab in the same window");
  assert.equal(thirdHost.adoptedApps?.includes(editableJournalPageSheet) ?? false, true,
    "standalone Journal page editors remain independently usable");

  const crossDocumentDialog = new DialogV2();
  crossDocumentDialog.id = "cross-document-dialog";
  crossDocumentDialog.element = makeElement(doc); // deliberately the main Foundry Document
  const crossDocumentResult = await renderRegistration.fn.call(crossDocumentDialog, nativeRender, { force: true });
  assert.equal(crossDocumentResult, crossDocumentDialog);
  assert.equal(crossDocumentDialog.parent, thirdHost, "a V2 window created in the main Document is routed back to the detached Tabbed host that originated the action");

  // Legacy ApplicationV1 windows (for example old Journal sheets) use a
  // different render pipeline. Their DOM is moved into a dedicated overlay
  // layer inside the same detached Tabbed host.
  const legacyFromTabbed = new ApplicationV1();
  const legacyElement = legacyFromTabbed.element[0];
  const legacyResult = legacyRenderRegistration.fn.call(
    legacyFromTabbed,
    ApplicationV1.prototype.render.bind(legacyFromTabbed),
    true,
    { width: 420, height: 300 }
  );
  assert.equal(legacyResult, legacyFromTabbed);
  const legacyOverlay = thirdHost.element.querySelector().overlay;
  assert.ok(legacyOverlay, "a legacy overlay container is created inside the Tabbed host");
  assert.equal(legacyElement.parentElement, legacyOverlay, "ApplicationV1 root is moved into the Tabbed host");
  assert.equal(legacyElement.ownerDocument, thirdDocument.document, "ApplicationV1 is adopted into the detached Tabbed Document");
  assert.equal(legacyElement.classList.contains("tabbed-foundry-legacy-child"), true);

  // A click in the main Foundry workspace invalidates a stale process-wide
  // frontApp. A later native render must not be stolen by the last Tabbed child.
  firstDocument.dispatch("click", {});
  ApplicationV2.frontApp = existingJournal;
  const frontAppDialog = new DialogV2();
  frontAppDialog.id = "primary-document-dialog-after-return-to-foundry";
  frontAppDialog.element = makeElement(doc);
  let frontAppNativeCalls = 0;
  const frontAppResult = await renderRegistration.fn.call(frontAppDialog, async function () {
    frontAppNativeCalls += 1;
    frontAppDialog.rendered = true;
    return frontAppDialog;
  }, {});
  assert.equal(frontAppResult, frontAppDialog);
  assert.equal(frontAppDialog.parent, null,
    "a primary-Document popup remains native after the user returns to the main Foundry workspace");
  assert.equal(frontAppNativeCalls, 1);
  ApplicationV2.frontApp = null;

  // A fresh click in a second detached session must outrank a stale global
  // frontApp that still points at the first Tabbed host.
  ApplicationV2.frontApp = existingJournal;
  detachedMacroDocument.dispatch("click", delayedTarget, [delayedTarget, secondChild.element]);
  const staleFrontAppDialog = new DialogV2();
  staleFrontAppDialog.id = "primary-document-dialog-with-stale-front-app";
  staleFrontAppDialog.element = makeElement(doc);
  const staleFrontAppResult = await renderRegistration.fn.call(staleFrontAppDialog, nativeRender, {});
  assert.equal(staleFrontAppResult, staleFrontAppDialog);
  assert.equal(staleFrontAppDialog.parent, secondHost,
    "the most recent owned interaction wins over a stale frontApp from another Tabbed session");
  ApplicationV2.frontApp = null;

  // A native root Sidebar never inherits a Tabbed interaction context.
  const nativeRootSidebar = new ApplicationV2();
  nativeRootSidebar.id = "native-root-sidebar";
  nativeRootSidebar.rendered = true;
  nativeRootSidebar.element = makeElement(doc);
  context.ui.sidebar = nativeRootSidebar;
  firstDocument.dispatch("click", journalTarget, [journalTarget, journalDirectory.element]);
  let nativeSidebarRenderCalls = 0;
  await renderRegistration.fn.call(nativeRootSidebar, async function () {
    nativeSidebarRenderCalls += 1;
    this.rendered = true;
    return this;
  }, { force: true });
  assert.equal(nativeSidebarRenderCalls, 1);
  assert.equal(nativeRootSidebar.parent, null,
    "popup recovery never adopts Foundry's root Sidebar into Tabbed");
  context.ui.sidebar = null;

  // An interaction in the primary Foundry workspace clears the active Tabbed
  // owner so unrelated native windows are not accidentally captured.
  firstDocument.dispatch("click", {});
  const afterNativeWorkspaceClick = new DialogV2();
  afterNativeWorkspaceClick.id = "native-after-workspace-click";
  afterNativeWorkspaceClick.element = makeElement(doc);
  let nativeAfterClickCalls = 0;
  await renderRegistration.fn.call(afterNativeWorkspaceClick, async function () {
    nativeAfterClickCalls += 1;
    this.rendered = true;
    return this;
  }, { force: true });
  assert.equal(nativeAfterClickCalls, 1);
  assert.equal(afterNativeWorkspaceClick.parent, null, "native workspace interaction restores native routing");

  const nativeLegacy = new ApplicationV1();
  const nativeLegacyResult = legacyRenderRegistration.fn.call(
    nativeLegacy,
    ApplicationV1.prototype.render.bind(nativeLegacy),
    true,
    {}
  );
  assert.equal(nativeLegacyResult, nativeLegacy);
  assert.equal(nativeLegacy.element[0].parentElement, null, "ApplicationV1 windows created from the native workspace stay native");

  // A previously-rendered FilePicker is a reusable utility overlay, not an
  // ordinary document application. Opening it from a Tabbed child moves that
  // existing singleton into the originating host instead of leaving it in
  // Foundry's main workspace.
  detachedMacroDocument.dispatch("click", detachedTarget, [detachedTarget, secondChild.element]);
  const existingApp = new FilePicker();
  existingApp.id = "existing-file-picker";
  existingApp.rendered = true;
  existingApp.element = makeElement(detachedMacroDocument.document);
  let existingNativeCalls = 0;
  await renderRegistration.fn.call(existingApp, async function () {
    existingNativeCalls += 1;
    return this;
  }, { force: true });
  assert.equal(existingNativeCalls, 0);
  assert.equal(existingApp.parent, secondHost);
  assert.equal(existingApp.element.classList.contains("tabbed-foundry-popup"), true);

  const afterExisting = new DialogV2();
  afterExisting.id = "after-existing-render";
  afterExisting.element = makeElement(detachedMacroDocument.document);
  const afterExistingResult = await renderRegistration.fn.call(afterExisting, nativeRender, {});
  assert.equal(afterExistingResult, afterExisting);
  assert.equal(afterExisting.parent, secondHost, "an existing app refresh does not discard the current interaction context");

  // Closing the detached window removes its document-level listeners.
  for (const callback of hooks.get("closeDetachedWindow") ?? []) {
    callback("tabbed-window-2", detachedWindow);
  }
  assert.equal(detachedMacroDocument.listeners.has("click"), false);
  assert.ok(firstDocument.listeners.has("click"), "closing one detached host does not remove another host's interaction listener");

  const lifecycleDocument = makeDocument();
  const closingHost = makeHost("tabbed-close-reopen", lifecycleDocument.document, "tabbed-window-reopen");
  allHosts.push(closingHost);
  for (const callback of hooks.get("renderApplicationV2") ?? []) {
    callback(closingHost, { ownerDocument: lifecycleDocument.document });
  }
  assert.ok(lifecycleDocument.listeners.has("click"),
    "a newly opened Tabbed host binds interaction listeners to its detached Document");

  const closingWindow = { document: lifecycleDocument.document };
  closingHost.rendered = false;
  const closingHostIndex = allHosts.indexOf(closingHost);
  if (closingHostIndex >= 0) allHosts.splice(closingHostIndex, 1);
  closingHost.dispatchAppEvent("close");
  for (const callback of hooks.get("closeDetachedWindow") ?? []) {
    callback("tabbed-window-reopen", closingWindow);
  }
  assert.equal(lifecycleDocument.listeners.has("click"), false,
    "the host close lifecycle removes its listeners even after it leaves the public host registry");

  const reopenedHost = makeHost("tabbed-reopened", lifecycleDocument.document, "tabbed-window-reopen");
  const reopenedTarget = {};
  const reopenedChild = new ApplicationV2();
  reopenedChild.id = "reopened-host-child";
  reopenedChild.rendered = true;
  reopenedChild.element = makeElement(lifecycleDocument.document, [reopenedTarget]);
  reopenedHost._tabbedApps.set(reopenedChild.id, reopenedChild);
  allHosts.push(reopenedHost);
  for (const callback of hooks.get("renderApplicationV2") ?? []) {
    callback(reopenedHost, { ownerDocument: lifecycleDocument.document });
  }
  assert.ok(lifecycleDocument.listeners.has("click"),
    "reopening Tabbed reattaches a fresh interaction listener to the reused Document");
  lifecycleDocument.dispatch("click", reopenedTarget, [reopenedTarget, reopenedChild.element]);
  const reopenedPopup = new DialogV2();
  reopenedPopup.id = "popup-after-tabbed-reopen";
  reopenedPopup.element = makeElement(lifecycleDocument.document);
  const reopenedPopupResult = await renderRegistration.fn.call(reopenedPopup, nativeRender, {});
  assert.equal(reopenedPopupResult, reopenedPopup);
  assert.equal(reopenedPopup.parent, reopenedHost,
    "pop-ups keep routing correctly after Tabbed has been closed and reopened");

  // The Tabbed Application can remain alive while Foundry detaches it again
  // into a replacement BrowserWindow. Rebind by the opened Document even if
  // windowId has not yet been copied back to the Application instance.
  const firstDetachedId = reopenedHost.window.windowId;
  const firstDetachedWindow = { document: lifecycleDocument.document };
  reopenedHost.window.windowId = null;
  for (const callback of hooks.get("closeDetachedWindow") ?? []) {
    callback(firstDetachedId, firstDetachedWindow);
  }
  assert.equal(lifecycleDocument.listeners.has("click"), false,
    "closing a detached host window removes the old Document listeners");

  const replacementDocument = makeDocument();
  reopenedHost.element.ownerDocument = replacementDocument.document;
  reopenedChild.element = makeElement(replacementDocument.document, [reopenedTarget]);
  const replacementWindow = { document: replacementDocument.document };
  for (const callback of hooks.get("openDetachedWindow") ?? []) {
    callback("window-id-not-yet-assigned", replacementWindow);
  }
  assert.ok(replacementDocument.listeners.has("click"),
    "a replacement detached Document is bound even before its windowId is available");
  reopenedHost.window.windowId = "tabbed-window-reopened-again";
  replacementDocument.dispatch("click", reopenedTarget, [reopenedTarget, reopenedChild.element]);
  const replacementPopup = new DialogV2();
  replacementPopup.id = "popup-after-window-redetach";
  replacementPopup.element = makeElement(replacementDocument.document);
  const replacementPopupResult = await renderRegistration.fn.call(replacementPopup, nativeRender, {});
  assert.equal(replacementPopupResult, replacementPopup);
  assert.equal(replacementPopup.parent, reopenedHost,
    "pop-ups remain routable after the same Tabbed host detaches into a new BrowserWindow");

  // Host shutdown must also remove routing ownership and close legacy V1
  // overlays which are not registered as ApplicationV2 children.
  const closeHostSession = context.game[Symbol.for("tabbed-foundry.close-host-session")];
  assert.equal(typeof closeHostSession, "function");
  await closeHostSession(thirdHost);
  await closeHostSession(thirdHost); // Idempotent if close and closeDetachedWindow both fire.
  assert.equal(legacyFromTabbed.rendered, false);
  assert.equal(legacyFromTabbed.closeCalls, 1,
    "a legacy overlay closes exactly once during Tabbed host cleanup");
  assert.equal(thirdDocument.listeners.has("click"), false,
    "closing a host removes its detached Document interaction listeners");

  // Non-GM clients must not install any global ApplicationV2,
  // ApplicationV1 or ContextMenu interception.
  const playerHooks = new Map();
  const playerRegistrations = [];
  const PlayerApplicationV2 = class ApplicationV2 {};
  const playerModule = { active: true, api: {} };
  const playerContext = {
    foundry: {
      applications: {
        api: { ApplicationV2: PlayerApplicationV2, DialogV2: class DialogV2 {} },
        sidebar: { tabs: {} },
        ux: {}
      },
      appv1: { api: { Application: class ApplicationV1 {} } }
    },
    CONFIG: { ui: {} },
    CONST: { USER_ROLES: { NONE: 0, PLAYER: 1, TRUSTED: 2, ASSISTANT: 3, GAMEMASTER: 4 } },
    ui: {},
    game: {
      user: { isGM: false, role: 1 },
      modules: { get(id) { return id === "tabbed-foundry" ? playerModule : null; } }
    },
    Hooks: {
      once(name, callback) {
        const list = playerHooks.get(name) ?? [];
        list.push(callback);
        playerHooks.set(name, list);
      },
      on(name, callback) {
        const list = playerHooks.get(name) ?? [];
        list.push(callback);
        playerHooks.set(name, list);
      }
    },
    libWrapper: {
      register(...args) { playerRegistrations.push(args); }
    },
    console,
    Symbol,
    WeakMap,
    WeakSet,
    Map,
    Set,
    Promise,
    Object,
    Array,
    Date
  };
  vm.runInNewContext(source, playerContext, { filename: "tabbed-popups-player.js" });
  for (const callback of playerHooks.get("setup") ?? []) callback();
  for (const callback of playerHooks.get("ready") ?? []) callback();
  assert.equal(playerRegistrations.length, 0,
    "non-GM clients do not install popup or ContextMenu interceptors");
  assert.equal(playerHooks.has("renderApplicationV2"), false,
    "non-GM clients do not install popup lifecycle hooks");
  assert.equal(playerModule.api.popupCaptureInstalled, undefined,
    "the popup router remains inactive for non-GM clients");

  const assistantHooks = new Map();
  const assistantRegistrations = [];
  const assistantModule = { active: true, api: {} };
  const assistantContext = {
    foundry: {
      applications: {
        api: { ApplicationV2: PlayerApplicationV2, DialogV2: class DialogV2 {} },
        sidebar: { tabs: {} },
        ux: {}
      },
      appv1: { api: { Application: class ApplicationV1 {} } }
    },
    CONFIG: { ui: {} },
    CONST: { USER_ROLES: { NONE: 0, PLAYER: 1, TRUSTED: 2, ASSISTANT: 3, GAMEMASTER: 4 } },
    ui: {},
    game: {
      user: { isGM: true, role: 3 },
      modules: { get(id) { return id === "tabbed-foundry" ? assistantModule : null; } }
    },
    Hooks: {
      once(name, callback) {
        const list = assistantHooks.get(name) ?? [];
        list.push(callback);
        assistantHooks.set(name, list);
      },
      on(name, callback) {
        const list = assistantHooks.get(name) ?? [];
        list.push(callback);
        assistantHooks.set(name, list);
      }
    },
    libWrapper: { register(...args) { assistantRegistrations.push(args); } },
    console,
    Symbol, WeakMap, WeakSet, Map, Set, Promise, Object, Array, Date
  };
  vm.runInNewContext(source, assistantContext, { filename: "tabbed-popups-assistant.js" });
  for (const callback of assistantHooks.get("setup") ?? []) callback();
  assert.equal(assistantRegistrations.length, 0,
    "Assistant users do not receive the popup or ContextMenu routers");

  console.log("Tabbed Foundry global popup routing smoke tests passed.");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
