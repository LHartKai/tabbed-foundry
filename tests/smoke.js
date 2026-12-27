const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const sourcePath = path.join(__dirname, "..", "scripts", "tabbed-foundry.js");
const source = fs.readFileSync(sourcePath, "utf8");
const combatDockCompatibilityPath = path.join(__dirname, "..", "scripts", "integrations", "combat-tracker-dock.js");
const combatDockCompatibilitySource = fs.readFileSync(combatDockCompatibilityPath, "utf8");
const stylesheetPath = path.join(__dirname, "..", "styles", "tabbed-foundry.css");
const stylesheet = fs.readFileSync(stylesheetPath, "utf8");

async function boot({ libWrapperActive = true, registerThrows = false, role = 4 } = {}) {
  const hooks = new Map();
  const settings = new Map();
  const registrations = [];
  const createdMacros = [];
  const macroCollection = { contents: [] };
  let randomIdSequence = 0;
  class MacroDocument {
    static canUserCreate() {
      return true;
    }
    static async createDocuments(data) {
      return data.map(entry => {
        createdMacros.push(entry);
        const macro = { ...entry, id: "created-macro-" + createdMacros.length };
        macroCollection.contents.push(macro);
        return macro;
      });
    }
  }
  macroCollection.documentClass = MacroDocument;
  macroCollection.get = id => macroCollection.contents.find(macro => macro.id === id) ?? null;
  const moduleObjects = new Map([
    ["lib-wrapper", { active: libWrapperActive }],
    ["tabbed-foundry", { active: true, api: null }]
  ]);

  let applicationIdSequence = 0;
  class ApplicationV2 {
    static _instances = new Set();
    static instances() {
      return this._instances.values();
    }
    constructor(options = {}) {
      this.options = { ...options };
      this.id = options.id ?? "test-application-" + (++applicationIdSequence);
      this.title = options.title ?? "";
      this.position = {};
      this.parent = null;
      this.children = new Map();
      this.rendered = false;
      this.window = { windowId: "test-window-" + (++applicationIdSequence) };
      this._eventListeners = new Map();
      this.tabGroups = {};
      ApplicationV2._instances.add(this);
    }
    addEventListener(type, callback) {
      const listeners = this._eventListeners.get(type) ?? new Set();
      listeners.add(callback);
      this._eventListeners.set(type, listeners);
    }
    removeEventListener(type, callback) {
      this._eventListeners.get(type)?.delete(callback);
    }
    setPosition(position = {}) {
      this.position = { ...this.position, ...position };
      return this;
    }
    _getFrameButtons() {
      return [];
    }
    async close() {
      this.rendered = false;
      if (this.parent?.children?.get(this.id) === this) this.parent.children.delete(this.id);
      this.parent = null;
      for (const callback of this._eventListeners.get("close") ?? []) callback();
      return this;
    }
    async render(options = {}) {
      this.rendered = true;
      this.lastRenderOptions = options;
      return this;
    }
    async detachWindow(options = {}) {
      this.nativeDetachCalls = (this.nativeDetachCalls ?? 0) + 1;
      this.lastNativeDetachOptions = options;
      return "native-detach";
    }
    async attachWindow(options = {}) {
      this.nativeAttachCalls = (this.nativeAttachCalls ?? 0) + 1;
      this.lastNativeAttachOptions = options;
      return "native-attach";
    }
    async renderChild(app, options = {}) {
      if (app.parent?.children?.get(app.id) === app) app.parent.children.delete(app.id);
      this.children.set(app.id, app);
      app.parent = this;
      app.rendered = true;
      app.lastParentRenderOptions = options;
      return app;
    }
    bringToFront() {
      this.broughtToFront = true;
    }
  }

  class AbstractSidebarTab extends ApplicationV2 {
    activate() {
      this.activateCalls = (this.activateCalls ?? 0) + 1;
      this.active = true;
    }
  }
  class CombatTracker extends AbstractSidebarTab {
    static RENDER_STATES = {
      CLOSING: -2,
      CLOSED: -1,
      ERROR: -3,
      NONE: 0,
      RENDERING: 1,
      RENDERED: 2
    };
    constructor(options = {}) {
      super(options);
      this.tabName = "combat";
      this.renderCalls = 0;
    }
    async render(options = {}) {
      this.renderCalls += 1;
      this.lastRefreshOptions = options;
      this.rendered = true;
      this.state = CombatTracker.RENDER_STATES.RENDERED;
      for (const callback of [...(this._eventListeners.get("render") ?? [])]) callback();
      return this;
    }
  }
  class PlaceableTab extends ApplicationV2 {}
  class TokenTab extends PlaceableTab {}
  class RegionTab extends PlaceableTab {}
  class SceneControls extends ApplicationV2 {}
  class PlaylistDirectory extends AbstractSidebarTab {}

  const nativeDetachMethod = ApplicationV2.prototype.detachWindow;
  const libWrapper = {
    register(packageId, target, fn, type) {
      if (registerThrows) throw new Error("simulated libWrapper registration conflict");
      registrations.push({ packageId, target, fn, type });
      return registrations.length;
    }
  };

  const context = {
    foundry: {
      utils: {
        randomID() {
          randomIdSequence += 1;
          return "random-" + randomIdSequence;
        }
      },
      applications: {
        api: {
          ApplicationV2,
          HandlebarsApplicationMixin: Base => Base
        },
        sidebar: {
          AbstractSidebarTab,
          tabs: { AbstractSidebarTab, CombatTracker, PlaceableTab, TokenTab, RegionTab }
        }
      }
    },
    CONFIG: { ui: {} },
    Hooks: {
      once(name, callback) {
        if (!hooks.has(name)) hooks.set(name, []);
        hooks.get(name).push(callback);
      },
      on(name, callback) {
        if (!hooks.has(name)) hooks.set(name, []);
        hooks.get(name).push(callback);
      }
    },
    game: {
      settings: {
        register(namespace, key, definition) {
          settings.set(namespace + "." + key, definition);
          if (!settings.has(namespace + "." + key + ".value")) {
            settings.set(namespace + "." + key + ".value", definition.default);
          }
        },
        get(namespace, key) {
          return settings.get(namespace + "." + key + ".value");
        },
        async set(namespace, key, value) {
          settings.set(namespace + "." + key + ".value", value);
          return value;
        }
      },
      modules: {
        get(id) {
          return moduleObjects.get(id) ?? null;
        }
      },
      macros: macroCollection,
      user: { role, isGM: role >= 3, id: "test-user" }
    },
    libWrapper,
    CONST: {
      DOCUMENT_OWNERSHIP_LEVELS: { NONE: 0, OWNER: 3 },
      USER_ROLES: { NONE: 0, PLAYER: 1, TRUSTED: 2, ASSISTANT: 3, GAMEMASTER: 4 }
    },
    ui: { sidebar: null, notifications: { warn() {}, error() {}, info() {} } },
    console,
    Element: class Element {},
    setTimeout,
    clearTimeout,
    WeakMap,
    Map,
    Set,
    Promise,
    TypeError
  };

  vm.runInNewContext(source, context, { filename: "tabbed-foundry.js" });
  for (const callback of hooks.get("init") ?? []) await callback();
  for (const callback of hooks.get("setup") ?? []) await callback();

  return {
    context,
    ApplicationV2,
    AbstractSidebarTab,
    CombatTracker,
    PlaceableTab,
    TokenTab,
    RegionTab,
    SceneControls,
    PlaylistDirectory,
    ElementClass: context.Element,
    nativeDetachMethod,
    settings,
    registrations,
    hooks,
    moduleObjects,
    createdMacros,
    macroCollection,
    setAutoGrouping(value) {
      settings.set("tabbed-foundry.autoGrouping.value", value);
    }
  };
}

(async () => {
  // The wrapper must be registered through libWrapper without replacing the
  // ApplicationV2 prototype method directly.
  const env = await boot();

  // Carousel's CombatDock is a floating HUD/window owned by the Carousel.
  // Tabbed must keep it out of its workspace and leave its singleton lifecycle
  // untouched: the Carousel closes/recreates it when the active combat changes.
  env.moduleObjects.set("combat-tracker-dock", { active: true });
  let combatDockConstructorCalls = 0;
  class CarouselCombatDock extends env.ApplicationV2 {
    constructor(combat) {
      super({ id: "combat-dock" });
      combatDockConstructorCalls += 1;
      env.context.ui.combatDock?.close();
      env.context.ui.combatDock = this;
      this.combat = combat;
    }
  }
  env.context.CONFIG.combatTrackerDock = { CombatDock: CarouselCombatDock };

  const setupCountBeforeCompatibility = env.hooks.get("setup")?.length ?? 0;
  vm.runInNewContext(combatDockCompatibilitySource, env.context, {
    filename: "combat-tracker-dock.js"
  });
  const compatibilitySetupHooks = (env.hooks.get("setup") ?? []).slice(setupCountBeforeCompatibility);
  assert.equal(compatibilitySetupHooks.length, 1,
    "the Carousel compatibility registers one setup hook");
  await compatibilitySetupHooks[0]();

  assert.equal(env.context.CONFIG.combatTrackerDock.CombatDock, CarouselCombatDock,
    "the Carousel's original CombatDock constructor remains untouched");
  const firstDock = new CarouselCombatDock({ id: "combat-one" });
  assert.equal(combatDockConstructorCalls, 1,
    "the Carousel remains responsible for creating its own dock instances");
  const keepNative = env.context.game[Symbol.for("tabbed-foundry.is-keep-native-application")];
  assert.equal(typeof keepNative, "function",
    "Tabbed exposes a shared predicate for explicitly native ApplicationV2 classes");
  assert.equal(keepNative(firstDock), true,
    "the Carousel CombatDock class is registered to remain outside Tabbed");
  assert.equal(keepNative(new env.ApplicationV2()), false,
    "the exclusion does not affect unrelated ApplicationV2 applications");

  // The native app is not adopted, even if a saved layout from an older
  // version still contains its tab.
  const nativeDockRestoreHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  nativeDockRestoreHost.rendered = true;
  nativeDockRestoreHost._renderWorkspace = () => {};
  nativeDockRestoreHost._scheduleLayout = () => {};
  nativeDockRestoreHost.persistLayout = () => Promise.resolve();
  nativeDockRestoreHost._pendingRestore = {
    apps: [{
      id: "combat-dock",
      className: "CarouselCombatDock",
      configId: null,
      title: "Combat Dock",
      identity: {}
    }]
  };
  nativeDockRestoreHost._layoutTree = {
    type: "pane",
    id: "native-dock-stale-pane",
    tabs: ["combat-dock"],
    activeId: "combat-dock"
  };
  nativeDockRestoreHost._activePaneId = "native-dock-stale-pane";
  assert.equal(await nativeDockRestoreHost.restorePendingApplication(firstDock), false,
    "an old saved CombatDock tab is discarded instead of being restored");
  assert.equal(nativeDockRestoreHost._tabbedApps.has("combat-dock"), false,
    "the native dock is not adopted into the Tabbed registry");
  assert.equal(nativeDockRestoreHost._pendingRestore, null,
    "removing the stale CombatDock entry completes the old layout restore");
  assert.equal(nativeDockRestoreHost._collectLayoutAppIds().length, 0,
    "the obsolete CombatDock tab ID is removed from the saved layout tree");
  await nativeDockRestoreHost.close();

  // Calling the native detach path for CombatDock must never trigger
  // Tabbed's automatic capture.
  const detachWrapper = env.registrations.find(entry =>
    entry.target === "foundry.applications.api.ApplicationV2.prototype.detachWindow"
  );
  assert.ok(detachWrapper, "the core detach interceptor is registered");
  let nativeDetachCalls = 0;
  const nativeDetachResult = await detachWrapper.fn.call(
    firstDock,
    async options => {
      nativeDetachCalls += 1;
      return { native: true, options };
    },
    { fromCarousel: true }
  );
  assert.equal(nativeDetachCalls, 1,
    "the registered native dock delegates its detach to Foundry");
  assert.deepEqual(nativeDetachResult, { native: true, options: { fromCarousel: true } });
  assert.equal(combatDockConstructorCalls, 1,
    "Tabbed does not replace or proxy Carousel's constructor");

  // Tabbed is a GM-only client workspace feature. Non-GM clients still load
  // the package shell, but never install detach/attach or lifecycle wrappers.
  const playerEnv = await boot({ role: 1 });
  assert.equal(playerEnv.registrations.length, 0,
    "non-GM clients do not install libWrapper interceptors");
  assert.equal(playerEnv.hooks.has("renderApplicationV2"), false,
    "non-GM clients do not install Tabbed lifecycle listeners");
  assert.equal(
    playerEnv.context.game[Symbol.for("tabbed-foundry.is-native-foundry-ui-application")],
    undefined,
    "non-GM clients do not publish Tabbed's native-UI routing predicate"
  );
  for (const callback of playerEnv.hooks.get("ready") ?? []) await callback();
  const playerAPI = playerEnv.moduleObjects.get("tabbed-foundry").api;
  assert.equal(playerAPI.isGMOnly, true);
  assert.equal(playerAPI.availableForCurrentUser, false);
  assert.equal(playerAPI.enabled, false);
  assert.equal(await playerAPI.openHost(), null,
    "a player cannot open a Tabbed host even through the public API");
  assert.equal(await playerAPI.openSession({ version: 1 }, "Player macro"), null,
    "a player cannot recreate Tabbed macro sessions");

  const assistantEnv = await boot({ role: 3 });
  assert.equal(assistantEnv.registrations.length, 0,
    "Assistant users are not treated as the exact Game Master role");
  for (const callback of assistantEnv.hooks.get("ready") ?? []) await callback();
  assert.equal(assistantEnv.moduleObjects.get("tabbed-foundry").api.availableForCurrentUser, false,
    "the GM-only API is unavailable to Assistant users");

  // The host must bind its exact current Document into the popup router after
  // detachment, rather than relying solely on Electron windowId lookup.
  const hostDocument = { URL: "file:///tabbed-host-test" };
  const binderCalls = [];
  env.context.game[Symbol.for("tabbed-foundry.bind-host-document")] = (host, doc) => {
    binderCalls.push({ host, doc });
    return true;
  };
  const bindingHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  bindingHost.rendered = true;
  bindingHost.element = { ownerDocument: hostDocument };
  bindingHost._setupLayoutObservers = () => {};
  bindingHost._scheduleLayout = () => {};
  bindingHost._removeLayoutObservers = () => {};
  bindingHost._closeTabContextMenu = () => {};
  bindingHost._finishDragSession = () => {};
  bindingHost._stopDividerResize = () => {};
  await bindingHost.ensureDetachedWindow();
  assert.equal(binderCalls.length, 1,
    "ensureDetachedWindow explicitly binds the host Document after it is detached");
  assert.equal(binderCalls[0].host, bindingHost);
  assert.equal(binderCalls[0].doc, hostDocument);
  await bindingHost.close();

  // Third-party handlers execute in the main JS realm while their DOM nodes
  // can belong to the detached Tabbed BrowserWindow. Their Element checks must
  // recognize genuine cross-window elements only while a Tabbed host exists.
  const crossRealmHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  class DetachedWindowElement {}
  const detachedButton = Object.create(DetachedWindowElement.prototype);
  detachedButton.nodeType = 1;
  detachedButton.ownerDocument = {
    defaultView: { Element: DetachedWindowElement }
  };
  assert.equal(
    detachedButton instanceof env.ElementClass,
    true,
    "Element instanceof accepts genuine elements from a detached Tabbed window"
  );

  const forgedElement = {
    nodeType: 1,
    ownerDocument: { defaultView: { Element: class ForeignElement {} } }
  };
  assert.equal(
    forgedElement instanceof env.ElementClass,
    false,
    "cross-window compatibility does not accept plain objects that only imitate DOM elements"
  );

  // Same-realm Elements must short-circuit before any ownerDocument inspection.
  const sameRealmElement = Object.create(env.ElementClass.prototype);
  Object.defineProperty(sameRealmElement, "nodeType", { value: 1 });
  Object.defineProperty(sameRealmElement, "ownerDocument", {
    get() { throw new Error("same-realm fast path inspected ownerDocument"); }
  });
  assert.equal(sameRealmElement instanceof env.ElementClass, true,
    "ordinary native Element checks use the original instanceof fast path");

  await crossRealmHost.close();
  assert.equal(
    detachedButton instanceof env.ElementClass,
    false,
    "native Element instanceof behaviour is restored after the final Tabbed host closes"
  );

  // Applications that recreate a singleton using the same stable ApplicationV2
  // ID must replace the old child in its current pane, not create a second tab
  // or leave the closing object registered.
  const replacementHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  replacementHost.rendered = true;
  replacementHost.ensureDetachedWindow = async () => {};
  replacementHost.renderChild = async function (app) {
    if (app.parent?.children?.get(app.id) === app) app.parent.children.delete(app.id);
    this.children.set(app.id, app);
    app.parent = this;
    app.rendered = true;
    return app;
  };
  replacementHost._renderWorkspace = () => {};
  replacementHost._scheduleLayout = () => {};
  replacementHost.persistLayout = () => Promise.resolve();
  replacementHost.bringToFront = () => {};

  class StableApplicationId extends env.ApplicationV2 {}
  const stableApplicationId = "stable-singleton-application";
  const previousSingleton = new StableApplicationId({ id: stableApplicationId });
  previousSingleton.rendered = true;
  await replacementHost.adopt(previousSingleton);
  const originalPane = replacementHost._findPaneForApp(stableApplicationId);
  const staleCloseListener = replacementHost._childListeners.get(stableApplicationId).onClose;

  // A caller that still has the old instance registered can replace it
  // through the generic adoption path while preserving the existing pane.
  previousSingleton._closed = true;
  previousSingleton.rendered = false;
  const replacementSingleton = new StableApplicationId({ id: stableApplicationId });
  replacementSingleton.rendered = true;
  await replacementHost.adopt(replacementSingleton);

  assert.equal(replacementHost._tabbedApps.get(stableApplicationId), replacementSingleton,
    "the newer same-ID instance replaces the closing instance in the host registry");
  assert.equal(replacementSingleton.parent, replacementHost,
    "the replacement application is adopted by the existing Tabbed host");
  assert.equal(replacementHost.children.get(stableApplicationId), replacementSingleton,
    "the parent child registry points to the replacement instance");
  assert.equal(previousSingleton.parent, null,
    "the closing instance no longer claims ownership of the Tabbed host");
  assert.equal(replacementHost._findPaneForApp(stableApplicationId), originalPane,
    "replacement preserves the original pane instead of inserting another tab");
  assert.equal(
    replacementHost._collectLayoutAppIds().filter(id => id === stableApplicationId).length,
    1,
    "a same-ID replacement appears exactly once in the saved layout"
  );

  staleCloseListener();
  assert.equal(replacementHost._tabbedApps.get(stableApplicationId), replacementSingleton,
    "a late close event from the previous instance cannot release its replacement");

  const conflictingLiveInstance = new StableApplicationId({ id: stableApplicationId });
  conflictingLiveInstance.rendered = true;
  await assert.rejects(
    replacementHost.adopt(conflictingLiveInstance),
    /Já existe outra aplicação com o ID/,
    "an ID collision with a still-live instance is rejected instead of silently replacing it"
  );
  assert.equal(replacementHost._tabbedApps.get(stableApplicationId), replacementSingleton);
  await replacementHost.close();

  // Tabbed owns its own tab strip, but native Foundry sidebar tabs rely on
  // AbstractSidebarTab.activate() to run their normal activation lifecycle.
  // Without mirroring that state, directories can remain stale until the user
  // manually clicks the original sidebar tab in the main Foundry workspace.
  const sidebarActivationHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  sidebarActivationHost.rendered = true;
  sidebarActivationHost.ensureDetachedWindow = async () => {};
  sidebarActivationHost.renderChild = async function (app) {
    if (app.parent?.children?.get(app.id) === app) app.parent.children.delete(app.id);
    this.children.set(app.id, app);
    app.parent = this;
    app.rendered = true;
    return app;
  };
  sidebarActivationHost._scheduleLayout = () => {};
  sidebarActivationHost.persistLayout = () => Promise.resolve();
  sidebarActivationHost.bringToFront = () => {};

  const nativeSidebarDirectory = new env.AbstractSidebarTab({ id: "native-sidebar-directory" });
  await sidebarActivationHost.adopt(nativeSidebarDirectory);
  assert.equal(nativeSidebarDirectory.activateCalls, 1,
    "adopting a native sidebar tab activates its Foundry lifecycle automatically");

  const regularDocumentSheet = new env.ApplicationV2({ id: "regular-document-sheet" });
  regularDocumentSheet.activate = () => {
    regularDocumentSheet.activateCalls = (regularDocumentSheet.activateCalls ?? 0) + 1;
  };
  await sidebarActivationHost.adopt(regularDocumentSheet);
  assert.equal(regularDocumentSheet.activateCalls, undefined,
    "ordinary ApplicationV2 sheets are not sent through the sidebar activation API");

  const sidebarPane = sidebarActivationHost._findPaneForApp(nativeSidebarDirectory.id);
  sidebarActivationHost.activate(nativeSidebarDirectory.id, sidebarPane.id);
  assert.equal(nativeSidebarDirectory.activateCalls, 2,
    "switching to a native sidebar tab inside Tabbed activates the matching Foundry tab");

  // If the native sidebar was changed independently, selecting the same
  // Tabbed tab again must restore the matching native active state.
  nativeSidebarDirectory.active = false;
  sidebarActivationHost.activate(nativeSidebarDirectory.id, sidebarPane.id);
  assert.equal(nativeSidebarDirectory.activateCalls, 3,
    "an already-selected Tabbed tab resynchronizes a native sidebar tab that became inactive");
  await sidebarActivationHost.close();

  // CombatTracker normally refreshes from lifecycle listeners tied to its
  // native sidebar activation. Tabbed must refresh its hosted instance even
  // after the native sidebar has deactivated it.
  const combatRefreshHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  combatRefreshHost.rendered = true;
  combatRefreshHost.ensureDetachedWindow = async () => {};
  combatRefreshHost.renderChild = async function (app) {
    if (app.parent?.children?.get(app.id) === app) app.parent.children.delete(app.id);
    this.children.set(app.id, app);
    app.parent = this;
    app.rendered = true;
    return app;
  };
  combatRefreshHost._scheduleLayout = () => {};
  combatRefreshHost.persistLayout = () => Promise.resolve();
  combatRefreshHost.bringToFront = () => {};

  // Foundry's WorldCollection.apps is its native automatic-update registry.
  // A tracker hosted by Tabbed must remain subscribed even when the core
  // sidebar deactivates the tab.
  env.context.game.combats = { apps: [], viewed: null };
  const combatTracker = new env.CombatTracker({ id: "combat" });
  await combatRefreshHost.adopt(combatTracker);
  combatTracker.active = false;
  assert.ok(env.context.game.combats.apps.includes(combatTracker),
    "a Tabbed-hosted CombatTracker remains registered with Foundry's Combat collection");
  const trackerDiagnostics = env.context.getCombatTrackerDiagnostics();
  const hostedTrackerDiagnostics = trackerDiagnostics.trackers.find(item => item.id === combatTracker.id);
  assert.equal(hostedTrackerDiagnostics.registeredInCombatCollection, true,
    "CombatTracker diagnostics report the native collection subscription");
  assert.equal(hostedTrackerDiagnostics.parentId, combatRefreshHost.id,
    "CombatTracker diagnostics identify the Tabbed host that owns the tracker");

  const visibleCombat = {
    documentName: "Combat",
    id: "combat-document",
    combatants: { contents: [{ id: "combatant-document", actorId: "actor-in-combat", tokenId: "token-in-combat" }] }
  };
  combatTracker.combats = [visibleCombat];
  combatTracker.viewed = visibleCombat;
  env.context.game.combats.viewed = visibleCombat;

  // The native sidebar keeps its own CombatTracker instance registered even
  // when the tab has never been opened. Document changes must refresh it and
  // the Tabbed-managed instance without activating the native sidebar tab.
  const inactiveNativeCombatTracker = new env.CombatTracker({ id: "native-combat" });
  inactiveNativeCombatTracker.active = false;
  inactiveNativeCombatTracker.rendered = false;
  // Simulate the native instance having an out-of-date local view while
  // the collection already knows which combat is globally viewed.
  inactiveNativeCombatTracker.combats = [];
  inactiveNativeCombatTracker.viewed = null;
  env.context.ui.sidebar = { tabs: { combat: inactiveNativeCombatTracker } };

  assert.equal(env.hooks.has("combatTurn"), false,
    "pre-database combatTurn intent hooks do not trigger an early refresh");
  assert.equal(env.hooks.has("combatRound"), false,
    "pre-database combatRound intent hooks do not trigger an early refresh");
  assert.equal(env.hooks.has("combatStart"), false,
    "pre-database combatStart intent hooks do not trigger an early refresh");

  for (const callback of env.hooks.get("updateCombat") ?? []) callback({ id: "combat-document", documentName: "Combat" });
  for (const callback of env.hooks.get("updateCombatant") ?? []) callback({
    id: "combatant-document",
    parent: visibleCombat
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(combatTracker.renderCalls, 1,
    "combat and combatant changes are coalesced into one render for the Tabbed tracker");
  assert.equal(combatTracker.lastRefreshOptions.force, true,
    "the Tabbed refresh explicitly bypasses the inactive-tab update path");
  assert.equal(inactiveNativeCombatTracker.renderCalls, 1,
    "the registered native tracker is refreshed even before its tab is opened or rendered");
  assert.equal(inactiveNativeCombatTracker.lastRefreshOptions.force, true,
    "the native tracker is refreshed without activating its sidebar tab");
  assert.equal(inactiveNativeCombatTracker.active, false,
    "background refresh does not select the native Combat Tracker tab");

  // Actor, Token and ActiveEffect changes only redraw trackers that currently
  // contain the affected actor/token, avoiding scene-wide refresh churn.
  for (const callback of env.hooks.get("updateActor") ?? []) callback({ id: "unrelated-actor" });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(combatTracker.renderCalls, 1,
    "unrelated actor updates do not redraw the current Combat Tracker");
  for (const callback of env.hooks.get("updateActor") ?? []) callback({ id: "actor-in-combat" });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(combatTracker.renderCalls, 2,
    "an actor currently represented in combat triggers a tracker refresh");

  for (const callback of env.hooks.get("updateToken") ?? []) callback({
    id: "token-in-combat",
    actorId: "actor-in-combat"
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(combatTracker.renderCalls, 3,
    "a token update for a represented combatant triggers a tracker refresh");

  for (const callback of env.hooks.get("combatTurnChange") ?? []) callback(visibleCombat, {}, {});
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(combatTracker.renderCalls, 4,
    "the post-database combatTurnChange hook refreshes after the new turn state is committed");
  assert.equal(inactiveNativeCombatTracker.active, false,
    "post-database refresh does not activate the native sidebar tab");

  // A second document update arriving while the first render is still pending
  // must not be discarded. This reproduces the lost-refresh race that leaves
  // the tracker stale until the native sidebar is opened again.
  let releaseBlockedRender;
  let notifyBlockedRenderStarted;
  const blockedRenderGate = new Promise(resolve => { releaseBlockedRender = resolve; });
  const blockedRenderStarted = new Promise(resolve => { notifyBlockedRenderStarted = resolve; });
  const originalCombatRender = combatTracker.render.bind(combatTracker);
  let blockNextCombatRender = true;
  combatTracker.render = async function (options = {}) {
    if (blockNextCombatRender) {
      blockNextCombatRender = false;
      notifyBlockedRenderStarted();
      await blockedRenderGate;
    }
    return originalCombatRender(options);
  };
  const renderCountBeforeRace = combatTracker.renderCalls;
  for (const callback of env.hooks.get("updateCombat") ?? []) {
    callback({ id: "combat-document", documentName: "Combat" });
  }
  await blockedRenderStarted;
  for (const callback of env.hooks.get("updateCombatant") ?? []) {
    callback({ id: "combatant-document", parent: visibleCombat });
  }
  releaseBlockedRender();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(combatTracker.renderCalls, renderCountBeforeRace + 2,
    "an update arriving during render schedules one trailing render instead of being lost");

  // The collection's native auto-refresh can already be rendering the tracker
  // when our hook fires. Wait for its render event before issuing the trailing
  // pass rather than racing a second ApplicationV2.render() call.
  const renderCountBeforeExternal = combatTracker.renderCalls;
  combatTracker.state = env.CombatTracker.RENDER_STATES.RENDERING;
  for (const callback of env.hooks.get("updateCombat") ?? []) {
    callback({ id: "combat-document", documentName: "Combat" });
  }
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(combatTracker.renderCalls, renderCountBeforeExternal,
    "a tracker already rendering through Foundry's native collection path is not rendered concurrently");
  combatTracker.state = env.CombatTracker.RENDER_STATES.RENDERED;
  for (const callback of [...(combatTracker._eventListeners.get("render") ?? [])]) callback();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(combatTracker.renderCalls, renderCountBeforeExternal + 1,
    "the hook performs one trailing refresh after the native render completes");

  await combatRefreshHost.close();
  assert.equal(env.context.game.combats.apps.includes(combatTracker), false,
    "the Tabbed-owned collection subscription is removed when its tracker closes");

  const enumeratedApp = new env.ApplicationV2();
  assert.ok(
    env.context.getOpenApplications().includes(enumeratedApp),
    "open applications are discovered through ApplicationV2.instances()"
  );
  assert.equal(
    env.context.getApplicationDocumentUuid({ document: { uuid: "Actor.restore-test" } }),
    "Actor.restore-test",
    "document-backed applications expose a stable document UUID"
  );

  class PersistentSheet extends env.ApplicationV2 {}
  const persistentSheet = new PersistentSheet();
  persistentSheet.id = "runtime-sheet-42";
  persistentSheet.options = { id: "ActorSheet", uniqueId: "primary" };
  persistentSheet.document = { uuid: "Actor.persistent-test" };
  const sheetIdentity = env.context.getApplicationIdentity(persistentSheet);
  assert.equal(sheetIdentity.key, "document:Actor.persistent-test:PersistentSheet:primary");
  assert.equal(sheetIdentity.documentUuid, "Actor.persistent-test");
  assert.equal(sheetIdentity.configuredId, "ActorSheet");
  assert.equal(sheetIdentity.uniqueId, "primary");
  assert.equal(env.context.applicationMatchesIdentity(persistentSheet, sheetIdentity), true);

  class EnhancedJournalIdentityApp extends env.ApplicationV2 {}
  const mejIdentityApp = new EnhancedJournalIdentityApp();
  mejIdentityApp.id = "MonksEnhancedJournal";
  const mejIdentity = env.context.getApplicationIdentity(mejIdentityApp);
  assert.equal(mejIdentity.moduleId, "monks-enhanced-journal");
  assert.equal(mejIdentity.key, "module:monks-enhanced-journal:EnhancedJournalIdentityApp::");
  assert.equal(env.context.applicationMatchesIdentity(mejIdentityApp, mejIdentity), true);

  const legacyIdentity = env.context.getRecordIdentity({
    id: "old-runtime-id",
    className: "PersistentSheet",
    configId: "ActorSheet",
    documentUuid: null
  });
  assert.equal(legacyIdentity.key, "runtime:old-runtime-id");
  assert.equal(legacyIdentity.configuredId, "ActorSheet");

  const documentSheet = new env.ApplicationV2();
  documentSheet.document = { uuid: "Actor.restore-test" };
  env.context.fromUuid = async uuid => (
    uuid === "Actor.restore-test" ? { sheet: documentSheet } : null
  );
  assert.equal(
    await env.context.reopenDocumentSheet({
      documentUuid: "Actor.restore-test",
      className: "ApplicationV2"
    }),
    documentSheet,
    "a saved document sheet can be resolved again after a reload"
  );
  assert.equal(
    await env.context.reopenDocumentSheet({
      documentUuid: "Actor.restore-test",
      className: "DifferentApplication"
    }),
    null,
    "restoration does not substitute a different sheet class"
  );

  class PainelInvestigacao extends env.ApplicationV2 {}
  class PainelAcaoApp extends env.ApplicationV2 {}
  let investigationPanel;
  let actionPanel;
  env.context.game.op2 = {
    painelInvestigacao() {
      investigationPanel = new PainelInvestigacao();
      return investigationPanel;
    },
    painelAcao() {
      actionPanel = new PainelAcaoApp();
      return actionPanel;
    }
  };
  assert.equal(
    await env.context.reopenKnownApplication({ className: "PainelInvestigacao", title: "Painel de investigação" }),
    investigationPanel,
    "the Ordem Paranormal investigation panel is reopened through its public system API"
  );
  assert.equal(investigationPanel.rendered, true);
  assert.equal(
    await env.context.reopenKnownApplication({ className: "PainelAcaoApp", title: "Cena de ação" }),
    actionPanel,
    "the Ordem Paranormal action panel is reopened through its public system API"
  );
  assert.equal(actionPanel.rendered, true);

  // A saved preset must reopen a closed OP2 page through the system's
  // public singleton entry point, never instantiate a second copy itself.
  await investigationPanel.close();
  await actionPanel.close();
  env.ApplicationV2._instances.delete(investigationPanel);
  env.ApplicationV2._instances.delete(actionPanel);

  const savedInvestigationRecord = {
    id: "op2-painel-investigacao",
    className: "PainelInvestigacao",
    title: "Painel de investigação",
    identity: {
      key: "module:ordem-paranormal:PainelInvestigacao:op2-painel-investigacao:50",
      moduleId: "ordem-paranormal",
      className: "PainelInvestigacao",
      configuredId: "op2-painel-investigacao",
      uniqueId: "50",
      documentUuid: null
    },
    options: { uniqueId: "50" }
  };
  const reopenedInvestigation = await env.context.reopenKnownApplication(savedInvestigationRecord);
  assert.ok(reopenedInvestigation instanceof PainelInvestigacao);
  assert.equal(reopenedInvestigation, investigationPanel === reopenedInvestigation ? investigationPanel : reopenedInvestigation);
  assert.equal(reopenedInvestigation.rendered, true,
    "a closed OP2 investigation page is reopened by the public system API");

  const savedActionRecord = {
    id: "op2-painel-acao",
    className: "PainelAcaoApp",
    title: "Cena de ação",
    identity: {
      key: "module:ordem-paranormal:PainelAcaoApp:op2-painel-acao:51",
      moduleId: "ordem-paranormal",
      className: "PainelAcaoApp",
      configuredId: "op2-painel-acao",
      uniqueId: "51",
      documentUuid: null
    },
    options: { uniqueId: "51" }
  };
  const reopenedAction = await env.context.reopenKnownApplication(savedActionRecord);
  assert.ok(reopenedAction instanceof PainelAcaoApp);
  assert.equal(reopenedAction.rendered, true,
    "a closed OP2 action page is reopened by the public system API");

  class EnhancedJournal extends env.ApplicationV2 {
    constructor(options = {}) {
      super(options);
      this.document = this.options.document;
    }
    async close() {
      this.rendered = false;
      mej.journal = null;
      return this;
    }
  }
  const persistedMejTabs = [
    { id: "mej-tab-1", entityId: "JournalEntry.one", active: false, history: ["JournalEntry.one"] },
    { id: "mej-tab-2", entityId: "JournalEntry.two", active: true, history: ["JournalEntry.two", "JournalEntry.previous"] }
  ];
  const mej = {
    journal: null,
    openArguments: null,
    async openJournalEntry(...args) {
      this.openArguments = args;
      this.journal = new EnhancedJournal(undefined);
      this.journal.tabs = persistedMejTabs;
      this.journal.rendered = true;
      return true;
    }
  };
  env.context.game.MonksEnhancedJournal = mej;
  env.context.fromUuid = async () => {
    throw new Error("MEJ restoration must not resolve or navigate to the previously active document");
  };
  assert.equal(
    await env.context.reopenKnownApplication({
      className: "EnhancedJournal",
      documentUuid: "JournalEntry.two",
      title: "Monk's Enhanced Journal"
    }),
    mej.journal,
    "Monk's Enhanced Journal is reopened through its singleton API"
  );
  assert.deepEqual(mej.openArguments, [], "MEJ is reopened without a document argument so its own persisted active tab is preserved");
  assert.equal(mej.journal.document, undefined, "Tabbed does not inject a document into the MEJ singleton during restoration");
  assert.equal(mej.journal.tabs, persistedMejTabs, "MEJ retains ownership of its persisted internal tab list");

  // A saved layout can reopen the outer EnhancedJournal app through its public
  // singleton API, without resolving or navigating to its internal JournalEntrySheet.
  const originalMejSingleton = mej.journal;
  await originalMejSingleton.close();
  mej.journal = null;
  env.ApplicationV2._instances.delete(originalMejSingleton);
  const reopenDocumentLookups = [];
  env.context.fromUuid = async uuid => {
    reopenDocumentLookups.push(uuid);
    throw new Error("MEJ restoration must not resolve its internal document UUID");
  };
  const reopenedMej = await env.context.reopenKnownApplication({
    id: "MonksEnhancedJournal",
    className: "EnhancedJournal",
    title: "Monk's Enhanced Journal",
    documentUuid: "JournalEntry.two",
    identity: {
      key: "module:monks-enhanced-journal:EnhancedJournal:MonksEnhancedJournal:",
      moduleId: "monks-enhanced-journal",
      className: "EnhancedJournal",
      configuredId: "MonksEnhancedJournal",
      uniqueId: null,
      documentUuid: "JournalEntry.two"
    },
    options: { id: "MonksEnhancedJournal" }
  });
  assert.ok(reopenedMej instanceof EnhancedJournal,
    "a closed MEJ page is reopened as the outer singleton application");
  assert.equal(reopenedMej, mej.journal,
    "restoration uses the exact singleton instance returned by MEJ's public API");
  assert.equal(reopenedMej.document, undefined,
    "the saved active inner JournalEntry is not injected into the outer MEJ app");
  assert.deepEqual(reopenDocumentLookups, [],
    "reopening the outer MEJ application never resolves its saved internal document UUID");
  assert.equal(mej.openArguments.length, 0,
    "MEJ is reopened without a document argument so its own persisted active tab is preserved");

  //  // Native sidebar controllers remain native. A saved detached pop-out can be
  // restored only from a real pop-out instance, not from a fabricated clone.
  class MacroPlaylistDirectory extends env.AbstractSidebarTab {
    constructor(options = {}) {
      super(options);
      this.tabName = "playlists";
      this.isPopout = false;
    }
  }
  env.context.CONFIG.ui.playlists = MacroPlaylistDirectory;

  const macroRestoreHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  macroRestoreHost.rendered = true;
  macroRestoreHost._renderWorkspace = () => {};
  macroRestoreHost._scheduleLayout = () => {};
  macroRestoreHost._setupLayoutObservers = () => {};

  const unownedNativePlaylist = new MacroPlaylistDirectory({ id: "native-playlists-original" });
  const unownedNativeRecord = {
    id: "native-playlists-original",
    className: "MacroPlaylistDirectory",
    title: "Playlist Directory"
  };
  macroRestoreHost._pendingRestore = { apps: [unownedNativeRecord] };
  macroRestoreHost._layoutTree = {
    type: "pane",
    id: "native-original-pane",
    tabs: [unownedNativeRecord.id],
    activeId: unownedNativeRecord.id
  };
  macroRestoreHost._activePaneId = "native-original-pane";
  assert.equal(
    await macroRestoreHost.restorePendingApplication(unownedNativePlaylist),
    false,
    "an in-sidebar native page cannot be captured by a matching layout record"
  );
  assert.equal(unownedNativePlaylist.parent, null,
    "an unowned native application remains outside the Tabbed workspace");

  const existingNativePopout = new MacroPlaylistDirectory({ id: "native-playlists-popout" });
  existingNativePopout.isPopout = true;
  const nativePopoutRecord = {
    id: "native-playlists-popout",
    className: "MacroPlaylistDirectory",
    title: "Playlist Directory"
  };
  macroRestoreHost._pendingRestore = { apps: [nativePopoutRecord] };
  macroRestoreHost._layoutTree = {
    type: "pane",
    id: "native-popout-pane",
    tabs: [nativePopoutRecord.id],
    activeId: nativePopoutRecord.id
  };
  macroRestoreHost._activePaneId = "native-popout-pane";
  assert.equal(
    await macroRestoreHost.restorePendingApplication(existingNativePopout, nativePopoutRecord),
    true,
    "an actual native popout remains eligible for normal saved-layout restoration"
  );
  await macroRestoreHost.close();

  class ActorDirectory extends env.ApplicationV2 {
    constructor() {
      super();
      this.id = "actors";
      this.tabName = "actors";
      this.isPopout = false;
    }
    async renderPopout() {
      const popout = new ActorDirectory();
      popout.id = "actors-popout";
      popout.isPopout = true;
      popout.rendered = true;
      return popout;
    }
  }
  class PlaylistDirectory extends env.ApplicationV2 {
    constructor() {
      super();
      this.id = "playlists";
      this.tabName = "playlists";
      this.isPopout = false;
    }
    async renderPopout() {
      const popout = new PlaylistDirectory();
      popout.id = "playlists-popout";
      popout.isPopout = true;
      popout.rendered = true;
      return popout;
    }
  }
  const actorTab = new ActorDirectory();
  const playlistTab = new PlaylistDirectory();
  // Foundry v14 exposes rendered directory instances through ApplicationV2.instances().
  // They are not guaranteed to be stored in Sidebar.children.
  env.context.ui.sidebar = new env.ApplicationV2();
  env.context.ui.sidebar.popouts = {};
  const actorPopout = await env.context.reopenKnownApplication({
    className: "ActorDirectory",
    title: "Actor Directory"
  });
  assert.equal(
    actorPopout.id,
    "actors-popout",
    "the Actor Directory popout is recreated through the sidebar tab"
  );
  assert.equal(
    (await env.context.reopenKnownApplication({ className: "PlaylistDirectory", title: "Playlist Directory" })).id,
    "playlists-popout",
    "the Playlist Directory popout is recreated through the ui.playlists sidebar tab"
  );
  assert.equal(actorTab.rendered, false, "the original Actor Directory tab remains in the sidebar");
  assert.equal(playlistTab.rendered, false, "the original Playlist Directory tab remains in the sidebar");

  // If a directory instance is not present in the instance registry yet,
  // CONFIG.ui provides the native v14 class needed to create a popout source.
  env.ApplicationV2._instances.delete(actorTab);
  env.ApplicationV2._instances.delete(actorPopout);
  env.context.CONFIG.ui.actors = ActorDirectory;
  const fallbackDirectory = await env.context.reopenKnownApplication({
    className: "ActorDirectory",
    title: "Actor Directory"
  });
  assert.equal(fallbackDirectory.id, "actors-popout", "CONFIG.ui.actors is used when no rendered directory instance exists");

  // Foundry v14 AbstractSidebarTab subclasses must restore through the native
  // sidebar tab's renderPopout API, including directories and Settings.
  class ItemDirectory extends env.ApplicationV2 {
    constructor() {
      super();
      this.id = "items";
      this.tabName = "items";
      this.isPopout = false;
      this.options = { id: "{id}", uniqueId: "items" };
    }
    async renderPopout() {
      const popout = new ItemDirectory();
      popout.id = "items-popout";
      popout.isPopout = true;
      popout.options = { id: "{id}", uniqueId: "items" };
      popout.rendered = true;
      return popout;
    }
  }
  class SceneDirectory extends env.ApplicationV2 {
    constructor() {
      super();
      this.id = "scenes";
      this.tabName = "scenes";
      this.isPopout = false;
      this.options = { id: "{id}", uniqueId: "scenes" };
    }
    async renderPopout() {
      const popout = new SceneDirectory();
      popout.id = "scenes-popout";
      popout.isPopout = true;
      popout.options = { id: "{id}", uniqueId: "scenes" };
      popout.rendered = true;
      return popout;
    }
  }
  class Settings extends env.ApplicationV2 {
    constructor() {
      super();
      this.id = "settings";
      this.tabName = "settings";
      this.isPopout = false;
      this.options = { id: "{id}", uniqueId: "settings" };
    }
    async renderPopout() {
      const popout = new Settings();
      popout.id = "settings-popout";
      popout.isPopout = true;
      popout.options = { id: "{id}", uniqueId: "settings" };
      popout.rendered = true;
      return popout;
    }
  }

  env.context.CONFIG.ui.items = ItemDirectory;
  env.context.CONFIG.ui.scenes = SceneDirectory;
  env.context.CONFIG.ui.settings = Settings;

  const itemTab = new ItemDirectory();
  const sceneTab = new SceneDirectory();
  const settingsTab = new Settings();

  const savedSidebarRecords = [
    {
      id: "items-popout",
      className: "ItemDirectory",
      title: "Item Directory",
      configId: "items-popout",
      identity: {
        key: "application:ItemDirectory:items-popout:items",
        moduleId: null,
        className: "ItemDirectory",
        configuredId: "items-popout",
        uniqueId: "items",
        documentUuid: null
      }
    },
    {
      id: "scenes-popout",
      className: "SceneDirectory",
      title: "Scene Directory",
      configId: "scenes-popout",
      identity: {
        key: "application:SceneDirectory:scenes-popout:scenes",
        moduleId: null,
        className: "SceneDirectory",
        configuredId: "scenes-popout",
        uniqueId: "scenes",
        documentUuid: null
      }
    },
    {
      id: "settings-popout",
      className: "Settings",
      title: "Settings",
      configId: "settings-popout",
      identity: {
        key: "application:Settings:settings-popout:settings",
        moduleId: null,
        className: "Settings",
        configuredId: "settings-popout",
        uniqueId: "settings",
        documentUuid: null
      }
    }
  ];

  for (const record of savedSidebarRecords) {
    const baseTab = {
      ItemDirectory: itemTab,
      SceneDirectory: sceneTab,
      Settings: settingsTab
    }[record.className];

    assert.equal(
      env.context.applicationMatchesIdentity(baseTab, record.identity),
      false,
      "a native in-sidebar tab must not be mistaken for its saved popout"
    );

    const restoredPopout = await env.context.reopenKnownApplication(record);
    assert.equal(restoredPopout.id, record.id);
    assert.equal(restoredPopout.isPopout, true);
    assert.equal(
      env.context.applicationMatchesIdentity(restoredPopout, record.identity),
      true,
      record.className + " popouts match their saved identity even when options.id is the Foundry template"
    );
  }

  assert.equal(itemTab.rendered, false, "the native Item Directory tab remains separate from its popout");
  assert.equal(sceneTab.rendered, false, "the native Scene Directory tab remains separate from its popout");
  assert.equal(settingsTab.rendered, false, "the native Settings tab remains separate from its popout");

  const legacySheet = new env.ApplicationV2();
  legacySheet.document = { uuid: "Actor.legacy-test" };
  const legacyDocument = { name: "Legacy actor", sheet: legacySheet };
  env.context.game.collections = new Map([["actors", [legacyDocument]]]);
  assert.equal(
    await env.context.reopenDocumentSheet({
      documentUuid: null,
      className: "ApplicationV2",
      title: "Legacy actor"
    }),
    legacySheet,
    "a legacy saved tab can migrate from a unique world-document name and sheet class"
  );

  const duplicateLegacyDocument = { name: "Legacy actor", sheet: new env.ApplicationV2() };
  env.context.game.collections = new Map([["actors", [legacyDocument, duplicateLegacyDocument]]]);
  assert.equal(
    await env.context.reopenDocumentSheet({
      documentUuid: null,
      className: "ApplicationV2",
      title: "Legacy actor"
    }),
    null,
    "legacy migration does not guess when multiple documents share the same title and sheet class"
  );

  assert.equal(env.registrations.length, 2, "detach and attach lifecycle wrappers are registered");
  assert.equal(env.registrations[0].packageId, "tabbed-foundry");
  assert.equal(
    env.registrations[0].target,
    "foundry.applications.api.ApplicationV2.prototype.detachWindow",
    "wrapper targets the Foundry v14 ApplicationV2 API"
  );
  assert.equal(env.registrations[0].type, "MIXED");
  assert.ok(
    env.registrations.some(entry => entry.target === "foundry.applications.api.ApplicationV2.prototype.attachWindow"),
    "native reattachment of a child previously detached from Tabbed returns to the main workspace"
  );
  assert.equal(
    env.ApplicationV2.prototype.detachWindow,
    env.nativeDetachMethod,
    "module source does not monkey-patch ApplicationV2.prototype"
  );

  const settingDefinition = env.settings.get("tabbed-foundry.autoGrouping");
  assert.equal(settingDefinition.scope, "client");
  assert.equal(settingDefinition.config, true);
  assert.equal(settingDefinition.default, true);

  const wrapper = env.registrations[0].fn;
  const makeApp = (overrides = {}) => ({
    id: "test-app",
    parent: null,
    window: {},
    ...overrides
  });
  const nativeCall = async function (app, options) {
    return wrapper.call(app, function (receivedOptions) {
      app.nativeCalls = (app.nativeCalls ?? 0) + 1;
      app.receivedNativeOptions = receivedOptions;
      return Promise.resolve("native-detach");
    }, options);
  };

  // Disabled mode must always preserve the Foundry native detach.
  env.setAutoGrouping(false);
  const disabledApp = makeApp();
  assert.equal(await nativeCall(disabledApp, { source: "disabled" }), "native-detach");
  assert.equal(disabledApp.nativeCalls, 1);
  assert.deepEqual(disabledApp.receivedNativeOptions, { source: "disabled" });

  // When enabled, applications already detached into their own window stay native.
  env.setAutoGrouping(true);
  const alreadyDetachedApp = makeApp({ window: { windowId: "existing-window" } });
  assert.equal(await nativeCall(alreadyDetachedApp, { source: "already-detached" }), "native-detach");
  assert.equal(alreadyDetachedApp.nativeCalls, 1);

  // An explicit detach from another ApplicationV2 parent is still captured.
  // The new host becomes the parent and the old parent's stale child entry is removed.
  const otherParentApp = new env.ApplicationV2({ id: "explicit-detach-from-other-parent" });
  otherParentApp.window.windowId = null;
  const unrelatedParent = {
    id: "unrelated-application-parent",
    children: new Map([[otherParentApp.id, otherParentApp]])
  };
  otherParentApp.parent = unrelatedParent;
  const explicitDetachResult = await nativeCall(otherParentApp, { source: "explicit-detach-from-other-parent" });
  assert.equal(explicitDetachResult, otherParentApp);
  assert.equal(otherParentApp.nativeCalls, undefined,
    "explicitly detached child apps do not fall back to native detach");
  assert.equal(otherParentApp.parent?.constructor?.name, "TabbedFoundryHost");
  assert.equal(unrelatedParent.children.has(otherParentApp.id), false,
    "the previous parent no longer retains a stale child reference");
  const detachDiagnostics = env.context.game[Symbol.for("tabbed-foundry.get-detach-diagnostics")]();
  assert.equal(detachDiagnostics.last.decision, "tabbed");
  assert.equal(detachDiagnostics.last.reason, "captured-by-tabbed");
  const explicitDetachHost = otherParentApp.parent;
  await explicitDetachHost.close();
  assert.equal(otherParentApp.rendered, false,
    "the test closes the temporary host so later session-count assertions remain isolated");

  // The root Sidebar is structural workspace UI and remains native.
  const nativeSidebar = new env.ApplicationV2();
  nativeSidebar.id = "native-root-sidebar";
  nativeSidebar.window.windowId = null;
  env.context.ui.sidebar = nativeSidebar;
  assert.equal(await nativeCall(nativeSidebar, { source: "native-sidebar" }), "native-detach");
  assert.equal(nativeSidebar.nativeCalls, 1,
    "the native root Sidebar keeps Foundry's own detach behavior");
  assert.equal(nativeSidebar.parent, null,
    "the native root Sidebar is never adopted into a Tabbed host");

  // Explicit detach is user intent. Native Foundry directories, Sidebar tabs,
  // placeable panels, and CONFIG.ui applications must all be captured.
  async function assertExplicitCoreDetachCaptured(app, source) {
    app.window.windowId = null;
    const result = await nativeCall(app, { source });
    assert.equal(result, app, source + ": explicitly detached native applications are captured");
    assert.equal(app.nativeCalls, undefined, source + ": native detach is not called");
    const capturedHost = app.parent;
    assert.equal(capturedHost?.constructor?.name, "TabbedFoundryHost",
      source + ": the Tabbed host becomes the application parent");
    await capturedHost.close();
    assert.equal(app.rendered, false, source + ": cleanup closes the captured test application");
  }

  const nativeTokenTab = new env.TokenTab();
  await assertExplicitCoreDetachCaptured(nativeTokenTab, "native-token-tab");

  const nativeRegionTab = new env.RegionTab();
  await assertExplicitCoreDetachCaptured(nativeRegionTab, "native-region-tab");

  const nativeDirectory = new env.AbstractSidebarTab();
  await assertExplicitCoreDetachCaptured(nativeDirectory, "native-sidebar-tab");

  env.context.CONFIG.ui.playlists = env.PlaylistDirectory;
  const playlistDirectory = new env.PlaylistDirectory({
    id: "playlists-popout",
    title: "Playlist Directory"
  });
  playlistDirectory.id = "playlists-popout";
  playlistDirectory.title = "Playlist Directory";
  await assertExplicitCoreDetachCaptured(playlistDirectory, "playlist-directory");

  env.context.CONFIG.ui.controls = env.SceneControls;
  const nativeSceneControls = new env.SceneControls();
  await assertExplicitCoreDetachCaptured(nativeSceneControls, "native-scene-controls");

  // Floating popups are host children but are not members of _tabbedApps.
  // Detaching one must still clear the host-specific CSS and router ownership.
  const floatingPopupHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  floatingPopupHost.rendered = true;
  const floatingPopup = new env.ApplicationV2({ id: "floating-popup-detach" });
  floatingPopup.parent = floatingPopupHost;
  floatingPopupHost.children.set(floatingPopup.id, floatingPopup);
  const popupClasses = new Set(["tabbed-foundry-popup"]);
  floatingPopup.element = {
    querySelector() { return null; },
    classList: {
      add(name) { popupClasses.add(name); },
      remove(name) { popupClasses.delete(name); },
      contains(name) { return popupClasses.has(name); }
    }
  };
  let popupOwnershipClearCalls = 0;
  env.context.game[Symbol.for("tabbed-foundry.set-application-owner")] = (app, owner) => {
    if (app === floatingPopup) {
      assert.equal(owner, null);
      popupOwnershipClearCalls += 1;
    }
    return true;
  };
  const floatingPopupDetach = await detachWrapper.fn.call(
    floatingPopup,
    async () => {
      floatingPopupHost.children.delete(floatingPopup.id);
      floatingPopup.parent = null;
      return "native-detach";
    },
    {}
  );
  assert.equal(floatingPopupDetach, "native-detach");
  assert.equal(floatingPopup.parent, null);
  assert.equal(floatingPopupHost.children.has(floatingPopup.id), false);
  assert.equal(popupClasses.has("tabbed-foundry-popup"), false,
    "a detached popup no longer carries the Tabbed overlay stacking class");
  assert.equal(popupOwnershipClearCalls, 1,
    "a detached popup releases its stale application-owner context");

  // Detaching the final tab should also close its now-empty Tabbed host. The
  // close is deferred until after Foundry has broken the child-parent link.
  const lastTabDetachHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  lastTabDetachHost.rendered = true;
  const lastTabDetach = new env.ApplicationV2({ id: "last-tab-detach" });
  lastTabDetach.parent = lastTabDetachHost;
  lastTabDetachHost.children.set(lastTabDetach.id, lastTabDetach);
  lastTabDetachHost._tabbedApps.set(lastTabDetach.id, lastTabDetach);
  const lastTabPane = lastTabDetachHost._firstPane();
  lastTabPane.tabs.push(lastTabDetach.id);
  lastTabPane.activeId = lastTabDetach.id;
  const lastTabDetachResult = await detachWrapper.fn.call(
    lastTabDetach,
    async () => {
      lastTabDetachHost.children.delete(lastTabDetach.id);
      lastTabDetach.parent = null;
      return "native-detach";
    },
    {}
  );
  assert.equal(lastTabDetachResult, "native-detach");
  assert.equal(lastTabDetachHost._tabbedApps.size, 0,
    "the detached application is removed from the host layout");
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(lastTabDetachHost.rendered, false,
    "the empty Tabbed host closes after the final tab has detached");

  // A failed native detach must not pass an overlay through the tab decorator,
  // which would hide it because floating popups have no pane in _layoutTree.
  const failedFloatingPopup = new env.ApplicationV2({ id: "failed-floating-popup-detach" });
  failedFloatingPopup.parent = floatingPopupHost;
  floatingPopupHost.children.set(failedFloatingPopup.id, failedFloatingPopup);
  const failedPopupClasses = new Set(["tabbed-foundry-popup"]);
  failedFloatingPopup.element = {
    hidden: false,
    setAttribute(name, value) { this[name] = value; },
    classList: {
      add(name) { failedPopupClasses.add(name); },
      remove(name) { failedPopupClasses.delete(name); },
      contains(name) { return failedPopupClasses.has(name); }
    }
  };
  await assert.rejects(
    detachWrapper.fn.call(
      failedFloatingPopup,
      async () => { throw new Error("simulated native popup detach failure"); },
      {}
    ),
    /simulated native popup detach failure/
  );
  assert.equal(failedFloatingPopup.parent, floatingPopupHost,
    "a failed detach keeps the popup parent relationship intact");
  assert.equal(failedFloatingPopup.element.hidden, false,
    "a failed detach does not hide a floating popup as though it were a tab");
  assert.equal(failedPopupClasses.has("tabbed-foundry-popup"), true,
    "a failed detach preserves the popup's own presentation class");
  assert.equal(failedPopupClasses.has("tabbed-foundry-child"), false,
    "a failed detach does not apply tab-only styling to the popup");
  floatingPopupHost.children.delete(failedFloatingPopup.id);
  await floatingPopupHost.close();

  // A missing/inactive libWrapper must fail closed: no wrapper and no prototype edit.
  const noLibrary = await boot({ libWrapperActive: false });
  assert.equal(noLibrary.registrations.length, 0);
  assert.equal(noLibrary.ApplicationV2.prototype.detachWindow, noLibrary.nativeDetachMethod);

  // A wrapper conflict must also fail safely without changing Foundry's method.
  const conflict = await boot({ registerThrows: true });
  assert.equal(conflict.registrations.length, 0);
  assert.equal(conflict.ApplicationV2.prototype.detachWindow, conflict.nativeDetachMethod);

  // A malformed macro/session tree must recover into one panel and keep
  // live plus pending applications instead of crashing on a null child node.
  const recoveryHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  recoveryHost.rendered = true;
  recoveryHost._tabbedApps = new Map([["recovery-live-app", {}]]);
  recoveryHost._pendingRestore = { apps: [{ id: "recovery-pending-app" }] };
  recoveryHost._layoutTree = {
    type: "split",
    id: "broken-session-split",
    direction: "horizontal",
    ratio: 0.5,
    first: null,
    second: { type: "pane", id: "orphan-pane", tabs: [], activeId: null }
  };
  recoveryHost.element = {
    classList: { remove() {} },
    querySelector(selector) {
      return selector === "[data-tabbed-workspace]" ? { replaceChildren() {} } : null;
    }
  };
  let recoveredLayoutTree = null;
  recoveryHost._renderLayoutNode = node => { recoveredLayoutTree = node; };
  recoveryHost._scheduleLayout = () => {};
  recoveryHost.persistLayout = () => Promise.resolve();
  recoveryHost._renderWorkspace();
  assert.equal(recoveredLayoutTree.type, "pane",
    "a null split child is replaced by a valid fallback pane");
  assert.deepEqual(Array.from(recoveredLayoutTree.tabs), [
    "recovery-live-app",
    "recovery-pending-app"
  ], "layout recovery preserves currently open and pending tabs");
  await recoveryHost.close();

  // Internal JournalEntryPage views must never be detached as independent
  // applications, even when the automatic detach interceptor sees them.
  const journalOwner = new env.ApplicationV2({ id: "MonksEnhancedJournal" });
  const internalJournalPage = new env.ApplicationV2({ id: "internal-mej-page-view" });
  internalJournalPage.document = { documentName: "JournalEntryPage" };
  // This legacy page sheet has no inline-view marker; its MEJ owner is
  // identified through the parent application instead.
  internalJournalPage.options = {};
  internalJournalPage.parent = journalOwner;
  internalJournalPage.window = {};
  let internalPageNativeDetaches = 0;
  const internalPageDetachResult = await detachWrapper.fn.call(
    internalJournalPage,
    async () => {
      internalPageNativeDetaches += 1;
      return "native-detach";
    },
    {}
  );
  assert.equal(internalPageDetachResult, internalJournalPage);
  assert.equal(internalPageNativeDetaches, 0,
    "an internal Journal page remains inside its owning Journal application");
  assert.equal(internalJournalPage.parent, journalOwner);

  // ApplicationV2 can race a detached-window close while Tabbed is being
  // focused. A stale focus target must not abort session restoration.
  const focusRecoveryHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  focusRecoveryHost.rendered = true;
  focusRecoveryHost.window = { windowId: "stale-window-id" };
  const originalBringToFront = env.ApplicationV2.prototype.bringToFront;
  try {
    env.ApplicationV2.prototype.bringToFront = function () {
      throw new TypeError("Cannot read properties of null (reading 'focus')");
    };
    assert.doesNotThrow(() => focusRecoveryHost.bringToFront(),
      "a missing detached window focus target does not interrupt session restoration");
  } finally {
    env.ApplicationV2.prototype.bringToFront = originalBringToFront;
  }
  await focusRecoveryHost.close();

  // Structural regression guards for previously observed failure modes.
  assert.match(source, /A organização salva contém uma árvore inválida/,
    "a persisted layout loader recovers a malformed saved tree");
  assert.match(source, /A sessão do macro contém uma árvore de painéis inválida/,
    "macro sessions recover a malformed split tree");
  assert.match(source, /internal-journal-page-kept-with-owner/,
    "the detach interceptor leaves internal Journal pages inside their owner");
  assert.match(source, /isStaleWindowFocusError/,
    "bringToFront safely ignores a stale detached-window focus target");
  assert.match(source, /_enqueueTransition\(operation\)/, "state transitions are serialized");
  assert.match(source, /async _replaceClosingApplication\(previousApp, app, options = \{\}\)/,
    "a closing application can be replaced by a same-ID instance without changing its pane");
  assert.match(source, /isKeepNativeApplication\(app\)/,
    "registered native application classes are excluded from Tabbed adoption");
  assert.match(source, /application-registered-to-remain-native/,
    "registered native applications use Foundry's native detach implementation");

  assert.match(source, /if \(this\._tabbedApps\.get\(app\.id\) !== app\) return;/,
    "late close callbacks cannot release a newer instance with the same ID");
  assert.match(source, /await existingHost\._transitionQueue/, "new captures wait for an active return transition");
  assert.match(source, /_layoutFrameView/, "animation frames are cancelled against their originating Electron view");
  assert.doesNotMatch(source, /new view\.ResizeObserver\(\(\) => this\._scheduleLayout\(\)\)/,
    "child ResizeObservers do not feed layout writes back into another layout pass");
  assert.match(source, /SETTING_LAYOUT_STATE/, "the workspace layout has a persistent client setting");
  assert.match(source, /game\.settings\.set\(MODULE_ID, SETTING_LAYOUT_STATE, snapshot\)/, "layout changes are saved as they happen");
  assert.match(source, /async restorePersistedLayout\(snapshot = undefined\)/,
    "the normal settings restore resolves canonical applications without a clone mode");
  assert.match(source, /async applySessionSnapshot\(snapshot\)/,
    "macro execution applies the saved layout to an existing Tabbed host");
  assert.match(source, /const instance = await getOrCreateHost\(\{ restoreSavedLayout: false \}\)/,
    "macro execution reuses the normal workspace host without first applying a different saved layout");
  assert.match(source, /async function getOrCreateHost\(\{ restoreSavedLayout = true \} = \{\}\)/,
    "normal host startup still restores the automatic layout unless a macro preset is being applied");
  assert.match(source, /await instance\.applySessionSnapshot\(snapshot\)/,
    "the saved macro snapshot is applied as a layout preset");
  assert.doesNotMatch(source, /function reopenSessionApplication\(/,
    "macro restoration no longer constructs application copies");
  assert.doesNotMatch(source, /new ApplicationClass\(options\)/,
    "generic ApplicationV2 constructors are not used to recreate saved tabs");
  assert.doesNotMatch(source, /sessionCloneRecords|createSessionApplicationId/,
    "the old session-clone authorization path has been removed");
  assert.match(source, /findSessionApplicationSource\(record\)/,
    "preset restoration first reuses a live application instance");
  assert.match(source, /sourceHost\.release\(app\.id, \{ restorePosition: false, closeWhenEmpty: false \}\)/,
    "a page is released from its previous Tabbed host before being adopted by the active host");
  assert.match(source, /game\[Symbol\.for\("tabbed-foundry\.set-application-owner"\)\]\?\.\(app, this\)/,
    "the popup router is notified when an application changes host ownership");
  assert.match(source, /async function openSessionSnapshot\(/, "macro commands use the layout-preset entry point");
  assert.match(source, /async openSession\(snapshot, sessionName = ""\)/, "the public API accepts saved layout presets");
  assert.match(source, /app\.changeTab\(tab, group, \{ force: true \}\)/, "application tab groups are restored from the snapshot");
  assert.match(source, /target\.restorePendingApplication\(app\)/, "intercepted popouts retain their original saved pane");
  assert.match(source, /isDirectoryPopout[\s\S]*?app\.isPopout === true/, "native directory tabs are not mistaken for saved popout windows");
  assert.match(source, /directoryMatches\.length === 1/, "a recreated directory popout is mapped to its unique saved pane by class");
  assert.match(
    source,
    /if \(this\._detachingApps\.has\(app\.id\)\) return;/,
    "a close event emitted during native detach must not release and close the Tabbed host"
  );
  assert.match(
    source,
    /this\.parent === parent \|\| parent\.children\?\.get\(this\.id\) === this/,
    "the native detach must sever the parent-child link before the host releases the app"
  );
  assert.ok(source.includes("await attachApplicationToMainWorkspace(app)"), "reattachment moves the selected app directly to the main workspace");
  assert.doesNotMatch(source, /makeItem\("Voltar para o Foundry"/, "the tab context menu no longer offers the return-to-Foundry action");
  assert.match(source, /dragHandle\.draggable = true/, "the title of a standalone detached app is the drag source");
  assert.match(source, /_hasTabbedFoundryDrag\(event\)/, "external cross-window drags are accepted before DataTransfer payloads can be read");
  assert.match(source, /setData\("application\/x-tabbed-foundry-app", app\.id\)/, "detached app drags carry the ApplicationV2 id");
  assert.match(source, /this\._adoptDraggedApplication\(draggedId, node\.id, appId\)/, "dropping on an existing tab adopts the external app into this host");
  assert.match(source, /this\._adoptDraggedApplication\(draggedId, node\.id\)/, "dropping on the empty tab strip adopts the external app into this host");
  assert.doesNotMatch(source, /_workspaceReturnDropTarget|_setupWorkspaceReturnDropTarget/, "dragging into Tabbed does not target the Foundry-native sidebar");
  assert.doesNotMatch(source, /MODO DE SEGURANÇA|temporariamente suspenso/, "emergency safe mode is removed");
  assert.doesNotMatch(source, /ApplicationV2\.prototype\.detachWindow\s*=/, "direct prototype monkey-patching stays removed");

  assert.doesNotMatch(source, /activePopupCapture|installPopupCapture|_adoptPopupApplication/, "pop-up capture stays out of the module");
  assert.doesNotMatch(stylesheet, /tabbed-foundry-popup/, "pop-up capture styling stays removed");
  assert.ok(
    source.includes("parent.release(this.id, { restorePosition: false, closeWhenEmpty: false })"),
    "a native detach must not auto-close its host while Foundry is transferring the child window"
  );
  assert.ok(
    stylesheet.includes(".tabbed-foundry-child {\n  /* The child inherits pointer-events:none from the transparent host surface. */\n  pointer-events: auto !important;"),
    "interactive child applications must restore pointer events inside the transparent host"
  );

  // Reattaching an app replaces the old parent link rather than restoring it.
  const mainWorkspace = new env.ApplicationV2();
  mainWorkspace.rendered = true;
  mainWorkspace.children = new Map();
  mainWorkspace.renderChild = async (app, options = {}) => {
    mainWorkspace.children.set(app.id, app);
    app.parent = mainWorkspace;
    app.rendered = true;
    app.lastParentRenderOptions = options;
    return app;
  };
  env.context.ui.sidebar = mainWorkspace;

  const formerHost = new env.ApplicationV2();
  const returnedApp = new env.ApplicationV2();
  returnedApp.id = "returned-journal";
  returnedApp.parent = formerHost;
  formerHost.children.set(returnedApp.id, returnedApp);
  const returned = await env.context.attachApplicationToMainWorkspace(returnedApp, { focus: true });
  assert.equal(returned, returnedApp);
  assert.equal(returnedApp.parent, mainWorkspace, "returned Journal is parented to the main workspace");
  assert.equal(mainWorkspace.children.get(returnedApp.id), returnedApp);
  assert.equal(formerHost.children.has(returnedApp.id), false, "old Tabbed parent no longer retains the app");
  assert.equal(returnedApp.lastParentRenderOptions.focus, true);

  // Native attachWindow for an app last detached from Tabbed is routed to the
  // primary workspace instead of Foundry restoring its remembered Tabbed parent.
  const nativeReturnedApp = new env.ApplicationV2();
  nativeReturnedApp.id = "native-returned-journal";
  env.context.rememberTabbedDetach(nativeReturnedApp);
  const attachWrapper = env.registrations.find(
    entry => entry.target === "foundry.applications.api.ApplicationV2.prototype.attachWindow"
  ).fn;
  let nativeAttachCalled = false;
  const nativeAttachResult = await attachWrapper.call(
    nativeReturnedApp,
    async () => { nativeAttachCalled = true; return "native-attach"; },
    { focus: true }
  );
  assert.equal(nativeAttachResult, nativeReturnedApp);
  assert.equal(nativeAttachCalled, false, "Foundry's remembered-parent attach is bypassed for Tabbed children");
  assert.equal(nativeReturnedApp.parent, mainWorkspace);
  assert.equal(mainWorkspace.children.get(nativeReturnedApp.id), nativeReturnedApp);

  // The MEJ close X is handled once at the root capture phase. Its own method
  // runs, while the click never reaches the parent .journal-tab activation.
  const closeControl = {
    closest(selector) {
      if (selector === ".journal-tab .close") return this;
      if (selector === ".journal-tab") return tabElement;
      return null;
    }
  };
  const tabElement = { dataset: { tabid: "mej-tab-to-close" } };
  const closeListeners = new Map();
  const closeRoot = {
    addEventListener(type, callback, capture) { closeListeners.set(type, { callback, capture }); },
    contains(element) { return element === closeControl; }
  };
  const closedTabs = [];
  const mejApp = {
    element: closeRoot,
    tabs: [{ id: "mej-tab-to-close" }],
    async removeTab(tab, event) { closedTabs.push({ id: tab.id, event }); }
  };
  assert.equal(env.context.installMejTabCloseCapture(mejApp), true);
  assert.equal(closeListeners.get("click").capture, true, "MEJ close interception runs in capture phase");
  let defaultPrevented = false;
  let propagationStopped = false;
  let immediatePropagationStopped = false;
  const closeEvent = {
    target: { closest: selector => selector === ".journal-tab .close" ? closeControl : null },
    preventDefault() { defaultPrevented = true; },
    stopPropagation() { propagationStopped = true; },
    stopImmediatePropagation() { immediatePropagationStopped = true; }
  };
  await closeListeners.get("click").callback(closeEvent);
  assert.equal(closedTabs.length, 1, "MEJ's removeTab method runs exactly once");
  assert.equal(closedTabs[0].id, "mej-tab-to-close");
  assert.equal(defaultPrevented, true);
  assert.equal(propagationStopped, true);
  assert.equal(immediatePropagationStopped, true);
  assert.ok(source.includes("await app.removeTab(tab, event)"), "MEJ close capture calls Monk's original removal routine");

  const returnMethod = source.slice(
    source.indexOf("async _returnApplicationToWorkspaceNow"),
    source.indexOf("async _detachApplicationToNativeWindow")
  );
  assert.ok(returnMethod.includes("await attachApplicationToMainWorkspace(app)"));
  assert.doesNotMatch(returnMethod, /this\.attachWindow\(|this\.detachWindow\(/, "returning one tab no longer reattaches and re-detaches the entire Tabbed host");

  // A macro is a saved layout preset. Repeated execution reuses the same
  // host and the same ApplicationV2 instance rather than creating a new session.
  env.context.ui.sidebar = new env.ApplicationV2();
  const originalSavedLayout = { sentinel: "replaced-by-applied-preset" };
  env.settings.set("tabbed-foundry.layoutState.value", originalSavedLayout);
  for (const callback of env.hooks.get("ready") ?? []) await callback();

  const api = env.moduleObjects.get("tabbed-foundry").api;
  assert.equal(typeof api?.openSession, "function", "the public API exposes layout-preset restoration");

  class MacroSessionTab extends env.ApplicationV2 {
    constructor(options = {}) {
      super(options);
      this.title = "Macro Session Directory";
      this.tabName = "macroSessionTab";
      this.tabGroups = { primary: "folders" };
      this.changedTabs = [];
    }
    changeTab(tab, group, options = {}) {
      this.tabGroups[group] = tab;
      this.changedTabs.push({ tab, group, options });
    }
  }
  const originalTab = new MacroSessionTab({
    id: "original-macro-session-tab",
    uniqueId: "macroSessionTab"
  });
  originalTab.rendered = true;
  const originalParent = {
    id: "existing-foundry-parent",
    children: new Map([[originalTab.id, originalTab]])
  };
  originalTab.parent = originalParent;

  const originalIdentity = env.context.getApplicationIdentity(originalTab);

  class MacroMEJApplication extends env.ApplicationV2 {
    constructor() {
      super({ id: "MonksEnhancedJournal" });
      this.id = "MonksEnhancedJournal";
      this.options = { id: "MonksEnhancedJournal" };
      this.title = "Monk's Enhanced Journal";
      this.rendered = true;
      this.openedDocuments = [];
    }
    async open(document) {
      this.openedDocuments.push(document);
      return true;
    }
  }
  const existingMEJ = new MacroMEJApplication();
  const existingMEJIdentity = env.context.getApplicationIdentity(existingMEJ);

  // A live page of the same class must not be mistaken for the saved page
  // when the document identity points elsewhere.
  class SameClassDocumentPage extends env.ApplicationV2 {}
  const wrongTabbedPage = new SameClassDocumentPage();
  wrongTabbedPage.document = { uuid: "JournalEntry.wrong" };
  const rightDocumentPage = new SameClassDocumentPage();
  rightDocumentPage.document = { uuid: "JournalEntry.right" };
  const fakeHostPrototype = vm.runInNewContext("TabbedFoundryHost.prototype", env.context);
  const fakeOwnerHost = Object.create(fakeHostPrototype);
  fakeOwnerHost._tabbedApps = new Map([[wrongTabbedPage.id, wrongTabbedPage]]);
  wrongTabbedPage.parent = fakeOwnerHost;
  assert.equal(
    env.context.findSessionApplicationSource({
      id: "old-saved-page-id",
      className: "SameClassDocumentPage",
      documentUuid: "JournalEntry.right",
      identity: env.context.getApplicationIdentity(rightDocumentPage)
    }),
    rightDocumentPage,
    "an unrelated Tabbed page of the same class cannot override the saved document identity"
  );

  const sessionSnapshot = {
    version: 1,
    tree: {
      type: "split",
      id: "tabbed-split-macro-test",
      direction: "horizontal",
      ratio: 0.42,
      first: {
        type: "pane",
        id: "tabbed-pane-macro-left",
        tabs: [originalTab.id],
        activeId: originalTab.id
      },
      second: {
        type: "pane",
        id: "tabbed-pane-macro-right",
        tabs: [
          existingMEJ.id,
          "inline-journal-page-view",
          "embedded-mej-page-sheet",
          "legacy-mej-journal-page-sheet"
        ],
        activeId: existingMEJ.id
      }
    },
    activePaneId: "tabbed-pane-macro-left",
    apps: [{
      id: originalTab.id,
      className: "MacroSessionTab",
      configId: originalTab.options.id,
      title: originalTab.title,
      documentUuid: null,
      identity: originalIdentity,
      options: { uniqueId: "macroSessionTab" },
      tabName: "macroSessionTab",
      tabGroups: { primary: "entries" }
    }, {
      id: existingMEJ.id,
      className: existingMEJ.constructor.name,
      configId: "MonksEnhancedJournal",
      title: existingMEJ.title,
      documentUuid: null,
      identity: existingMEJIdentity,
      options: { id: "MonksEnhancedJournal" }
    }, {
      id: "inline-journal-page-view",
      className: "JournalEntryPageView",
      configId: null,
      title: "Página inline do Journal",
      documentUuid: "JournalEntry.inline-parent.JournalEntryPage.inline-page",
      options: {
        tag: "div",
        mode: "view",
        window: { frame: false, positioned: false }
      }
    }, {
      id: "embedded-mej-page-sheet",
      className: "PersonSheet",
      configId: null,
      title: "Página interna do Monk's Journal",
      documentUuid: "JournalEntry.embedded-parent.JournalEntryPage.person-page",
      options: { tag: "form", window: { frame: true, positioned: true } },
      embeddedJournalPage: true
    }, {
      id: "legacy-mej-journal-page-sheet",
      className: "PersonSheet",
      configId: null,
      title: "Página antiga salva separadamente",
      documentUuid: "JournalEntry.legacy-parent.JournalEntryPage.legacy-page",
      options: { tag: "form" },
      embeddedJournalPage: true
    }]
  };

  const macroSnapshot = vm.runInNewContext(
    "JSON.parse(" + JSON.stringify(JSON.stringify(sessionSnapshot)) + ")",
    env.context
  );
  const firstMacroHost = await api.openSession(macroSnapshot, "Sessão de teste");

  // A standalone JournalEntryPage editor must remain a valid Tabbed tab even
  // when the same host also contains Monk's Enhanced Journal.
  const editableJournalPage = new env.ApplicationV2({ id: "editable-journal-page" });
  editableJournalPage.title = "Página editável do Journal";
  editableJournalPage.document = {
    documentName: "JournalEntryPage",
    id: "editable-page",
    uuid: "JournalEntry.editable-parent.JournalEntryPage.editable-page"
  };
  editableJournalPage.options = { tag: "form", window: { frame: true, positioned: true } };
  editableJournalPage.rendered = true;
  await firstMacroHost.adopt(editableJournalPage);
  assert.equal(firstMacroHost._tabbedApps.get(editableJournalPage.id), editableJournalPage,
    "a JournalEntryPage editor can be adopted alongside a managed MEJ application");
  assert.equal(editableJournalPage.parent, firstMacroHost);
  const layoutWithEditableJournal = firstMacroHost._serializeLayout();
  assert.ok(layoutWithEditableJournal.apps.some(record => record.id === editableJournalPage.id),
    "the editable JournalEntryPage is preserved when the Tabbed layout is serialized");

  // Simulate a legacy JournalEntryPage that was already captured as its own
  // Tabbed tab by an older build. Reapplying a macro that includes MEJ must
  // return this page to the existing MEJ owner, without restoring a window
  // position or leaving it in the Tabbed child registry.
  const staleMEJPageDocument = {
    documentName: "JournalEntryPage",
    id: "stale-mej-page",
    uuid: "JournalEntry.stale-parent.JournalEntryPage.stale-mej-page"
  };
  const staleMEJPage = new env.ApplicationV2({ id: "stale-mej-page-tab" });
  staleMEJPage.document = staleMEJPageDocument;
  staleMEJPage.rendered = true;
  staleMEJPage.enhancedjournal = {
    open: existingMEJ.open.bind(existingMEJ),
    renderSubSheet() {}
  };
  staleMEJPage.parent = firstMacroHost;
  staleMEJPage.setPosition = () => {
    throw new Error("An internal Journal page must not be restored as a standalone window");
  };
  firstMacroHost._tabbedApps.set(staleMEJPage.id, staleMEJPage);
  firstMacroHost.children.set(staleMEJPage.id, staleMEJPage);
  firstMacroHost._originalPositions.set(staleMEJPage.id, {
    left: 10, top: 10, width: 400, height: 300
  });
  firstMacroHost._layoutTree.second.tabs.push(staleMEJPage.id);

  const secondMacroHost = await api.openSession(macroSnapshot, "Sessão de teste");
  assert.equal(existingMEJ.openedDocuments.at(-1), staleMEJPageDocument,
    "a legacy JournalEntryPage is routed back through the owning MEJ.open(document)");
  assert.equal(firstMacroHost._tabbedApps.has(staleMEJPage.id), false,
    "the legacy JournalEntryPage is removed from Tabbed after MEJ accepts it");
  assert.equal(firstMacroHost.children.has(staleMEJPage.id), false,
    "the Tabbed host no longer owns the legacy JournalEntryPage");
  const firstMacroChild = [...firstMacroHost._tabbedApps.values()][0];
  const secondMacroChild = [...secondMacroHost._tabbedApps.values()][0];

  assert.equal(firstMacroHost, secondMacroHost,
    "running a saved macro reuses the existing Tabbed workspace");
  assert.equal(firstMacroChild, originalTab,
    "the original live ApplicationV2 instance is adopted instead of cloned");
  assert.equal(secondMacroChild, originalTab,
    "repeated macro execution keeps the same canonical application instance");
  assert.equal(firstMacroHost._persistLayoutToSettings, true,
    "the preset uses the normal host and its ordinary layout persistence");
  assert.equal(firstMacroHost._layoutTree.type, "split", "the saved split layout is restored");
  assert.equal(firstMacroHost._layoutTree.id, macroSnapshot.tree.id);
  assert.equal(firstMacroHost._layoutTree.ratio, macroSnapshot.tree.ratio);
  assert.equal(firstMacroHost._layoutTree.first.id, macroSnapshot.tree.first.id);
  assert.equal(firstMacroHost._layoutTree.first.tabs[0], originalTab.id,
    "the saved pane points to the original application's ID");
  assert.equal(firstMacroHost._layoutTree.second.id, macroSnapshot.tree.second.id);
  assert.equal(firstMacroHost._layoutTree.second.tabs.length, 1,
    "only the Monk's Enhanced Journal application remains in the saved pane");
  assert.equal(firstMacroHost._layoutTree.second.tabs[0], existingMEJ.id,
    "the MEJ application is preserved as the tab that owns its internal pages");
  assert.equal(firstMacroHost._layoutTree.second.activeId, existingMEJ.id,
    "the active tab remains the owning Monk's Enhanced Journal application");
  assert.equal(firstMacroHost._tabbedApps.get(existingMEJ.id), existingMEJ,
    "the existing MEJ application is restored as one independent Tabbed tab");
  assert.equal(firstMacroHost._tabbedApps.has("inline-journal-page-view"), false,
    "Foundry inline Journal page views are never adopted from a macro snapshot");
  assert.equal(firstMacroHost._tabbedApps.has("embedded-mej-page-sheet"), false,
    "MEJ-owned page sheets are never adopted as independent macro tabs");
  assert.equal(firstMacroHost._tabbedApps.has("legacy-mej-journal-page-sheet"), false,
    "explicitly marked legacy MEJ page records remain internal when restoring a macro");
  assert.notEqual(editableJournalPage.parent, firstMacroHost,
    "switching to a preset returns an ordinary Journal editor to the Foundry workspace instead of routing it into MEJ");
  assert.equal(originalTab.changedTabs.at(-1).tab, "entries",
    "the saved internal tab is restored on the original application");
  assert.equal(originalTab.changedTabs.at(-1).group, "primary");
  assert.equal(originalTab.changedTabs.at(-1).options.force, true);
  assert.equal(originalTab.parent, firstMacroHost,
    "the same application is transferred from its previous parent into Tabbed");
  assert.equal(originalParent.children.has(originalTab.id), false,
    "the previous parent no longer retains a stale child reference");
  const persistedPreset = env.context.game.settings.get("tabbed-foundry", "layoutState");
  assert.notEqual(persistedPreset, originalSavedLayout,
    "applying a macro updates the normal persisted Tabbed layout");
  assert.equal(persistedPreset.apps[0].id, originalTab.id);

  const embeddedPageId = "live-mej-embedded-page";
  const embeddedPageApp = new env.ApplicationV2({ id: embeddedPageId });
  embeddedPageApp.document = {
    documentName: "JournalEntryPage",
    id: "live-embedded-page",
    uuid: "JournalEntry.live-parent.JournalEntryPage.live-embedded-page"
  };
  embeddedPageApp.enhancedjournal = {
    open() {},
    renderSubSheet() {}
  };
  const originalFirstPaneTabs = [...firstMacroHost._layoutTree.first.tabs];
  const originalFirstPaneActive = firstMacroHost._layoutTree.first.activeId;
  firstMacroHost._tabbedApps.set(embeddedPageId, embeddedPageApp);
  firstMacroHost._layoutTree.first.tabs.push(embeddedPageId);
  firstMacroHost._layoutTree.first.activeId = embeddedPageId;
  const serializedWithoutEmbeddedPage = firstMacroHost._serializeLayout();
  assert.equal(serializedWithoutEmbeddedPage.apps.some(app => app.id === embeddedPageId), false,
    "MEJ-owned Journal page sheets are omitted when creating a new session macro");
  assert.equal(firstMacroHost._collectLayoutAppIds(serializedWithoutEmbeddedPage.tree).includes(embeddedPageId), false,
    "the serialized macro layout removes the corresponding internal page tab ID");
  firstMacroHost._tabbedApps.delete(embeddedPageId);
  firstMacroHost._layoutTree.first.tabs = originalFirstPaneTabs;
  firstMacroHost._layoutTree.first.activeId = originalFirstPaneActive;

  const frameButtons = firstMacroHost._getFrameButtons({});
  const macroButton = frameButtons.find(button => button.action === "create-session-macro");
  assert.ok(macroButton, "the Tabbed frame exposes a button to create a session macro");
  assert.equal(macroButton.label, "Criar macro desta sessão");
  assert.equal(typeof macroButton.onClick, "undefined", "frame buttons rely on ApplicationV2 action dispatch");
  const macroAction = firstMacroHost.constructor.DEFAULT_OPTIONS.actions[macroButton.action];
  assert.equal(typeof macroAction, "function", "the frame action is registered in ApplicationV2 DEFAULT_OPTIONS");
  const invokeMacroButton = (event = {}) => macroAction.call(firstMacroHost, event, {
    dataset: { action: macroButton.action }
  });

  let buttonDefaultPrevented = false;
  const createdMacro = await invokeMacroButton({
    preventDefault() { buttonDefaultPrevented = true; }
  });
  assert.equal(buttonDefaultPrevented, true, "the header button prevents the default frame action");
  assert.ok(createdMacro, "clicking the frame button creates a Macro document");
  assert.equal(typeof env.context.getDocumentClass, "undefined", "macro creation does not rely on a non-existent global helper");
  assert.equal(typeof env.context.game.macros.documentClass.createDocuments, "function", "the macro class is resolved from the real world collection");
  assert.equal(createdMacro.type, "script");
  assert.equal(createdMacro.scope, "global", "the session macro is explicitly global");
  assert.equal(createdMacro.name, "Tabbed Foundry - Macro Session Directory");
  assert.equal(createdMacro.ownership.default, 0, "session macro defaults to private ownership");
  assert.equal(createdMacro.ownership["test-user"], 3, "the creating user owns the session macro");
  assert.ok(createdMacro.command.includes("api.openSession(snapshot,"), "the generated macro applies its saved layout preset");
  assert.ok(createdMacro.command.includes("\n"), "the stored macro command uses valid line breaks");
  assert.doesNotThrow(() => new Function(createdMacro.command), "the generated macro command is valid JavaScript");

  // Clicking the same control again must create another Macro with a unique
  // name instead of silently colliding with the first document.
  const secondCreatedMacro = await invokeMacroButton();
  assert.ok(secondCreatedMacro, "a second click creates another Macro document");
  assert.equal(env.createdMacros.length, 2, "two clicks create two Macro documents");
  assert.equal(secondCreatedMacro.name, "Tabbed Foundry - Macro Session Directory (2)");
  assert.notEqual(secondCreatedMacro.id, createdMacro.id);
  assert.equal(new Set(env.macroCollection.contents.map(macro => macro.name)).size, 2, "created Macro names are unique");
  // Failure paths must be contained and must not escape the button handler.
  const macroDocumentClass = env.macroCollection.documentClass;
  const originalCanUserCreate = macroDocumentClass.canUserCreate;
  const originalCreateDocuments = macroDocumentClass.createDocuments;

  macroDocumentClass.canUserCreate = () => false;
  assert.equal(await invokeMacroButton(), null, "a permission denial is reported without throwing");
  macroDocumentClass.canUserCreate = originalCanUserCreate;

  macroDocumentClass.createDocuments = async () => {
    throw new Error("simulated createDocuments failure");
  };
  assert.equal(await invokeMacroButton(), null, "a createDocuments rejection is reported without throwing");
  macroDocumentClass.createDocuments = originalCreateDocuments;

  macroDocumentClass.createDocuments = async () => [
    { id: "unpersisted-macro", name: "Unpersisted macro" }
  ];
  assert.equal(await invokeMacroButton(), null, "a returned Macro absent from game.macros is not reported as saved");
  macroDocumentClass.createDocuments = originalCreateDocuments;

  const originalSerializeLayout = firstMacroHost._serializeLayout;
  firstMacroHost._serializeLayout = () => {
    throw new Error("simulated snapshot failure");
  };
  assert.equal(await firstMacroHost._createSessionMacro(), null, "snapshot errors are caught by the creation flow");
  firstMacroHost._serializeLayout = originalSerializeLayout;


  const beforeMacroExecution = api.instances.length;
  await vm.runInNewContext(createdMacro.command, env.context);
  await vm.runInNewContext(createdMacro.command, env.context);
  assert.equal(api.instances.length, beforeMacroExecution,
    "running the same macro repeatedly does not create additional Tabbed hosts");
  assert.equal(api.instances.filter(instance => instance === firstMacroHost).length, 1,
    "the active workspace remains the only host for this layout");
  assert.equal(originalTab.parent, firstMacroHost,
    "repeated macro execution preserves the original application's ownership");
  assert.equal(
    env.context.game.settings.get("tabbed-foundry", "layoutState").apps[0].id,
    originalTab.id,
    "repeated macro execution persists the canonical application's identity"
  );

  // Layout geometry is read for every pane before child styles are written.
  // This guards against read/write interleaving that can force repeated layout.
  const geometryHost = firstMacroHost;
  const geometryBackup = {
    element: geometryHost.element,
    tree: geometryHost._layoutTree,
    apps: geometryHost._tabbedApps,
    panes: geometryHost._paneContentElements,
    detaching: geometryHost._detachingApps
  };
  const geometryEvents = [];
  const makeGeometryChild = label => {
    const values = new Map();
    const attributes = new Map();
    return {
      style: {
        setProperty(property, value, priority) {
          geometryEvents.push("write:" + label + ":" + property);
          values.set(property, { value, priority });
        },
        getPropertyValue(property) {
          return values.get(property)?.value ?? "";
        }
      },
      classList: {
        contains() { return false; },
        add() {}
      },
      hidden: false,
      getAttribute(name) {
        return attributes.get(name) ?? null;
      },
      setAttribute(name, value) {
        attributes.set(name, value);
      },
      values
    };
  };
  const geometryChildA = makeGeometryChild("child-a");
  const geometryChildB = makeGeometryChild("child-b");
  const geometryAppA = "geometry-app-a";
  const geometryAppB = "geometry-app-b";
  const geometryPaneA = {
    type: "pane",
    id: "geometry-pane-a",
    tabs: [geometryAppA],
    activeId: geometryAppA
  };
  const geometryPaneB = {
    type: "pane",
    id: "geometry-pane-b",
    tabs: [geometryAppB],
    activeId: geometryAppB
  };
  geometryHost.element = {};
  geometryHost._layoutTree = {
    type: "split",
    id: "geometry-split",
    direction: "horizontal",
    ratio: 0.5,
    first: geometryPaneA,
    second: geometryPaneB
  };
  geometryHost._tabbedApps = new Map([
    [geometryAppA, { element: geometryChildA }],
    [geometryAppB, { element: geometryChildB }]
  ]);
  geometryHost._paneContentElements = new Map([
    [geometryPaneA.id, {
      getBoundingClientRect() {
        geometryEvents.push("read:pane-a");
        return { left: 10, top: 20, width: 400, height: 600 };
      }
    }],
    [geometryPaneB.id, {
      getBoundingClientRect() {
        geometryEvents.push("read:pane-b");
        return { left: 415, top: 20, width: 400, height: 600 };
      }
    }]
  ]);
  geometryHost._detachingApps = new Set();

  geometryHost._layoutChildren();
  const firstGeometryWrite = geometryEvents.findIndex(event => event.startsWith("write:"));
  assert.deepEqual(
    geometryEvents.slice(0, firstGeometryWrite),
    ["read:pane-a", "read:pane-b"],
    "all panel geometry is read before any child style is written"
  );
  assert.equal(
    geometryEvents.filter(event => event.startsWith("write:")).length,
    12,
    "both children receive all six required positioning styles"
  );
  assert.equal(geometryChildA.style.getPropertyValue("left"), "10px");
  assert.equal(geometryChildA.style.getPropertyValue("width"), "400px");
  assert.equal(geometryChildB.style.getPropertyValue("left"), "415px");
  assert.equal(geometryChildB.style.getPropertyValue("width"), "400px");

  geometryHost.element = geometryBackup.element;
  geometryHost._layoutTree = geometryBackup.tree;
  geometryHost._tabbedApps = geometryBackup.apps;
  geometryHost._paneContentElements = geometryBackup.panes;
  geometryHost._detachingApps = geometryBackup.detaching;

  // Layout passes must still read current bounds, but should not rewrite
  // identical CSS/visibility state on every ResizeObserver or animation frame.
  const layoutStateBackup = {
    element: firstMacroHost.element,
    tree: firstMacroHost._layoutTree,
    apps: firstMacroHost._tabbedApps,
    paneContent: firstMacroHost._paneContentElements,
    detaching: firstMacroHost._detachingApps
  };
  const styleValues = new Map();
  const stylePriorities = new Map();
  let styleWriteCount = 0;
  const layoutStyle = {
    getPropertyValue(property) {
      return styleValues.get(property) ?? "";
    },
    getPropertyPriority(property) {
      return stylePriorities.get(property) ?? "";
    },
    setProperty(property, value, priority) {
      styleWriteCount += 1;
      styleValues.set(property, value);
      stylePriorities.set(property, priority);
    }
  };
  const classes = new Set();
  let classAddCount = 0;
  const layoutAttributes = new Map();
  let attributeWriteCount = 0;
  const layoutChild = {
    style: layoutStyle,
    classList: {
      contains(name) {
        return classes.has(name);
      },
      add(name) {
        classAddCount += 1;
        classes.add(name);
      }
    },
    hidden: false,
    getAttribute(name) {
      return layoutAttributes.get(name) ?? null;
    },
    setAttribute(name, value) {
      attributeWriteCount += 1;
      layoutAttributes.set(name, value);
    }
  };
  let geometryReadCount = 0;
  const currentBounds = { left: 20, top: 30, width: 900, height: 600 };
  const layoutAppId = "layout-write-test-app";
  const layoutPaneId = "layout-write-test-pane";
  firstMacroHost.element = {};
  firstMacroHost._layoutTree = {
    type: "pane",
    id: layoutPaneId,
    tabs: [layoutAppId],
    activeId: layoutAppId
  };
  firstMacroHost._tabbedApps = new Map([[layoutAppId, { element: layoutChild }]]);
  firstMacroHost._paneContentElements = new Map([[layoutPaneId, {
    getBoundingClientRect() {
      geometryReadCount += 1;
      return { ...currentBounds };
    }
  }]]);
  firstMacroHost._detachingApps = new Set();

  firstMacroHost._layoutChildren();
  assert.equal(styleWriteCount, 6, "the initial layout applies the six required important style properties");
  assert.equal(classAddCount, 1, "the child layout class is added once");
  assert.equal(attributeWriteCount, 1, "the initial aria-hidden state is set once");
  assert.equal(geometryReadCount, 1);

  firstMacroHost._layoutChildren();
  assert.equal(styleWriteCount, 6, "an unchanged layout pass performs no redundant inline style writes");
  assert.equal(classAddCount, 1, "an unchanged layout pass does not re-add the child class");
  assert.equal(attributeWriteCount, 1, "an unchanged layout pass does not rewrite aria-hidden");
  assert.equal(geometryReadCount, 2, "each layout pass still reads live geometry");

  currentBounds.left = 44;
  firstMacroHost._layoutChildren();
  assert.equal(styleWriteCount, 7, "only the changed left coordinate is rewritten when geometry changes");
  assert.equal(layoutStyle.getPropertyValue("left"), "44px");

  firstMacroHost._layoutTree.activeId = "another-app";
  firstMacroHost._layoutChildren();
  assert.equal(layoutChild.hidden, true, "tab visibility still updates when the active tab changes");
  assert.equal(layoutChild.getAttribute("aria-hidden"), "true", "accessibility visibility still updates with the active tab");
  assert.equal(attributeWriteCount, 2);
  assert.equal(styleWriteCount, 7, "visibility-only changes do not rewrite unchanged geometry styles");
  assert.equal(geometryReadCount, 4);

  firstMacroHost.element = layoutStateBackup.element;
  firstMacroHost._layoutTree = layoutStateBackup.tree;
  firstMacroHost._tabbedApps = layoutStateBackup.apps;
  firstMacroHost._paneContentElements = layoutStateBackup.paneContent;
  firstMacroHost._detachingApps = layoutStateBackup.detaching;


  // Switching an active tab should update only active-state UI, preserving the
  // existing tab nodes and their event handlers instead of rebuilding panes.
  const activationHost = firstMacroHost;
  const activationBackup = {
    element: activationHost.element,
    tree: activationHost._layoutTree,
    activePaneId: activationHost._activePaneId,
    scheduleLayout: activationHost._scheduleLayout,
    renderWorkspace: activationHost._renderWorkspace,
    persistLayout: activationHost.persistLayout
  };
  const createClassList = (initial = []) => {
    const values = new Set(initial);
    return {
      contains(name) { return values.has(name); },
      add(name) { values.add(name); },
      remove(name) { values.delete(name); }
    };
  };
  const createTabElement = (appId, active) => {
    const attributes = new Map([["aria-pressed", String(active)]]);
    const button = {
      getAttribute(name) { return attributes.get(name) ?? null; },
      setAttribute(name, value) { attributes.set(name, value); }
    };
    return {
      dataset: { appId },
      classList: createClassList(active ? ["active"] : []),
      querySelector(selector) {
        return selector === ".tabbed-foundry-tab-label" ? button : null;
      },
      button
    };
  };
  const firstTab = createTabElement("activation-app-1", true);
  const secondTab = createTabElement("activation-app-2", false);
  const thirdTab = createTabElement("activation-app-3", true);
  const firstPaneElement = {
    dataset: { paneId: "activation-pane-a" },
    classList: createClassList(["active"]),
    querySelectorAll(selector) {
      return selector === ".tabbed-foundry-tab" ? [firstTab, secondTab] : [];
    }
  };
  const secondPaneElement = {
    dataset: { paneId: "activation-pane-b" },
    classList: createClassList(),
    querySelectorAll(selector) {
      return selector === ".tabbed-foundry-tab" ? [thirdTab] : [];
    }
  };
  const workspace = {
    querySelectorAll(selector) {
      return selector === ".tabbed-foundry-pane"
        ? [firstPaneElement, secondPaneElement]
        : [];
    }
  };
  activationHost.element = {
    querySelector(selector) {
      return selector === "[data-tabbed-workspace]" ? workspace : null;
    }
  };
  const activationPaneA = {
    type: "pane",
    id: "activation-pane-a",
    tabs: ["activation-app-1", "activation-app-2"],
    activeId: "activation-app-1"
  };
  const activationPaneB = {
    type: "pane",
    id: "activation-pane-b",
    tabs: ["activation-app-3"],
    activeId: "activation-app-3"
  };
  activationHost._layoutTree = {
    type: "split",
    id: "activation-split",
    direction: "horizontal",
    ratio: 0.5,
    first: activationPaneA,
    second: activationPaneB
  };
  activationHost._activePaneId = activationPaneA.id;
  let activationLayoutSchedules = 0;
  let activationWorkspaceRenders = 0;
  let activationPersists = 0;
  activationHost._scheduleLayout = () => { activationLayoutSchedules += 1; };
  activationHost._renderWorkspace = () => { activationWorkspaceRenders += 1; };
  activationHost.persistLayout = () => { activationPersists += 1; };

  activationHost.activate("activation-app-2", activationPaneA.id);
  assert.equal(activationPaneA.activeId, "activation-app-2", "activation updates the active tab in the layout model");
  assert.equal(firstTab.classList.contains("active"), false, "the previous tab loses its active class");
  assert.equal(secondTab.classList.contains("active"), true, "the selected tab gains its active class");
  assert.equal(firstTab.button.getAttribute("aria-pressed"), "false");
  assert.equal(secondTab.button.getAttribute("aria-pressed"), "true");
  assert.equal(firstPaneElement.classList.contains("active"), true, "the selected pane remains marked active");
  assert.equal(secondPaneElement.classList.contains("active"), false, "other panes remain inactive");
  assert.equal(activationLayoutSchedules, 1, "tab activation schedules child visibility/layout updates");
  assert.equal(activationWorkspaceRenders, 0, "a normal tab switch does not rebuild the workspace");
  assert.equal(activationPersists, 1, "tab activation still persists the layout");
  assert.equal(workspace.querySelectorAll(".tabbed-foundry-pane")[0], firstPaneElement, "pane DOM nodes are retained");
  assert.equal(firstPaneElement.querySelectorAll(".tabbed-foundry-tab")[1], secondTab, "tab DOM nodes are retained");

  activationHost.activate("activation-app-3", activationPaneB.id);
  assert.equal(activationHost._activePaneId, activationPaneB.id, "activating a tab in another pane changes the focused pane");
  assert.equal(firstPaneElement.classList.contains("active"), false);
  assert.equal(secondPaneElement.classList.contains("active"), true);
  assert.equal(thirdTab.classList.contains("active"), true, "the other pane keeps its own active tab");
  assert.equal(thirdTab.button.getAttribute("aria-pressed"), "true");
  assert.equal(activationLayoutSchedules, 2);
  assert.equal(activationWorkspaceRenders, 0);
  assert.equal(activationPersists, 2);

  activationHost.activate("activation-app-3", activationPaneB.id);
  assert.equal(activationLayoutSchedules, 2, "activating the already active tab is a no-op");
  assert.equal(activationWorkspaceRenders, 0);
  assert.equal(activationPersists, 2, "an unchanged active state is not redundantly persisted");

  activationHost.element = {
    querySelector() {
      return { querySelectorAll() { return []; } };
    }
  };
  activationHost.activate("activation-app-1", activationPaneA.id);
  assert.equal(activationPaneA.activeId, "activation-app-1", "activation still updates the model when workspace DOM is stale");
  assert.equal(activationWorkspaceRenders, 1, "a missing pane in the rendered workspace falls back to a full render");
  assert.equal(activationPersists, 3);

  activationHost.element = activationBackup.element;
  activationHost._layoutTree = activationBackup.tree;
  activationHost._activePaneId = activationBackup.activePaneId;
  activationHost._scheduleLayout = activationBackup.scheduleLayout;
  activationHost._renderWorkspace = activationBackup.renderWorkspace;
  activationHost.persistLayout = activationBackup.persistLayout;



  // Closing one tab in a pane with remaining tabs should preserve the live
  // workspace DOM instead of replacing every pane and event handler.
  const closeHost = firstMacroHost;
  const closeBackup = {
    element: closeHost.element,
    tree: closeHost._layoutTree,
    activePaneId: closeHost._activePaneId,
    apps: closeHost._tabbedApps,
    listeners: closeHost._childListeners,
    positions: closeHost._originalPositions,
    detaching: closeHost._detachingApps,
    observed: closeHost._observedChildren,
    resizeObserver: closeHost._childResizeObserver,
    renderWorkspace: closeHost._renderWorkspace,
    scheduleLayout: closeHost._scheduleLayout,
    persistLayout: closeHost.persistLayout,
    closeWhenEmpty: closeHost._closeWhenEmpty
  };
  const closingId = "closing-tab-app";
  const remainingId = "remaining-tab-app";
  const closePane = {
    type: "pane",
    id: "close-pane",
    tabs: [closingId, remainingId],
    activeId: closingId
  };
  const closingTabElement = createTabElement(closingId, true);
  const remainingTabElement = createTabElement(remainingId, false);
  const renderedCloseTabs = [closingTabElement, remainingTabElement];
  closingTabElement.remove = () => {
    const index = renderedCloseTabs.indexOf(closingTabElement);
    if (index >= 0) renderedCloseTabs.splice(index, 1);
  };
  const closePaneElement = {
    dataset: { paneId: closePane.id },
    classList: createClassList(["active"]),
    querySelectorAll(selector) {
      return selector === ".tabbed-foundry-tab" ? renderedCloseTabs : [];
    }
  };
  const closeWorkspace = {
    querySelectorAll(selector) {
      return selector === ".tabbed-foundry-pane" ? [closePaneElement] : [];
    }
  };
  const makeChildElement = hidden => {
    const attributes = new Map();
    const classes = createClassList();
    return {
      classList: {
        contains: name => classes.contains(name),
        add: name => classes.add(name),
        remove: name => classes.remove(name)
      },
      style: { removeProperty() {} },
      hidden,
      getAttribute(name) { return attributes.get(name) ?? null; },
      setAttribute(name, value) { attributes.set(name, value); },
      removeAttribute(name) { attributes.delete(name); }
    };
  };
  const closingApp = { id: closingId, rendered: false, element: makeChildElement(false) };
  const remainingApp = { id: remainingId, rendered: true, element: makeChildElement(true) };
  closeHost.element = {
    querySelector(selector) {
      return selector === "[data-tabbed-workspace]" ? closeWorkspace : null;
    }
  };
  closeHost._layoutTree = closePane;
  closeHost._activePaneId = closePane.id;
  closeHost._tabbedApps = new Map([[closingId, closingApp], [remainingId, remainingApp]]);
  closeHost._childListeners = new Map();
  closeHost._originalPositions = new Map();
  closeHost._detachingApps = new Set();
  closeHost._observedChildren = new Map();
  closeHost._childResizeObserver = null;
  let closeWorkspaceRenders = 0;
  let closeLayoutSchedules = 0;
  closeHost._renderWorkspace = () => { closeWorkspaceRenders += 1; };
  closeHost._scheduleLayout = () => { closeLayoutSchedules += 1; };
  closeHost.persistLayout = () => Promise.resolve();
  closeHost._closeWhenEmpty = () => {};
  closeHost.release(closingId, { closeWhenEmpty: false });
  assert.equal(closeWorkspaceRenders, 0, "closing one of multiple tabs does not rebuild the workspace");
  assert.equal(closeLayoutSchedules, 0, "an in-place tab close does not schedule redundant geometry work");
  assert.deepEqual(closePane.tabs, [remainingId], "the closed application is removed from the pane model");
  assert.equal(closePane.activeId, remainingId, "closing the active tab selects the remaining tab");
  assert.deepEqual(renderedCloseTabs, [remainingTabElement], "only the closed tab element is removed");
  assert.equal(remainingTabElement.classList.contains("active"), true, "the remaining tab becomes active immediately");
  assert.equal(remainingTabElement.button.getAttribute("aria-pressed"), "true");
  assert.equal(remainingApp.element.hidden, false, "the remaining application becomes visible immediately");

  closeHost.element = closeBackup.element;
  closeHost._layoutTree = closeBackup.tree;
  closeHost._activePaneId = closeBackup.activePaneId;
  closeHost._tabbedApps = closeBackup.apps;
  closeHost._childListeners = closeBackup.listeners;
  closeHost._originalPositions = closeBackup.positions;
  closeHost._detachingApps = closeBackup.detaching;
  closeHost._observedChildren = closeBackup.observed;
  closeHost._childResizeObserver = closeBackup.resizeObserver;
  closeHost._renderWorkspace = closeBackup.renderWorkspace;
  closeHost._scheduleLayout = closeBackup.scheduleLayout;
  closeHost.persistLayout = closeBackup.persistLayout;
  closeHost._closeWhenEmpty = closeBackup.closeWhenEmpty;

  // Rapid layout updates are coalesced to the newest snapshot. A forced flush
  // (used by the host close lifecycle) writes immediately and resolves waiters.
  const persistHost = activationHost;
  const persistBackup = {
    persistEnabled: persistHost._persistLayoutToSettings,
    restoring: persistHost._restoringLayout,
    serialize: persistHost._serializeLayout,
    queue: persistHost._persistQueue,
    pending: persistHost._pendingPersistSnapshot,
    timer: persistHost._persistTimer,
    waiters: persistHost._persistWaiters
  };
  const originalSettingsSet = env.context.game.settings.set;
  const persistedSnapshots = [];
  env.context.game.settings.set = async (namespace, key, value) => {
    if (namespace === "tabbed-foundry" && key === "layoutState") persistedSnapshots.push(value);
    return originalSettingsSet(namespace, key, value);
  };
  let snapshotSequence = 0;
  let serializeCalls = 0;
  persistHost._persistLayoutToSettings = true;
  persistHost._restoringLayout = false;
  persistHost._persistQueue = Promise.resolve();
  persistHost._pendingPersistSnapshot = null;
  persistHost._persistTimer = null;
  persistHost._persistWaiters = [];
  persistHost._serializeLayout = () => {
    serializeCalls += 1;
    return { version: 1, sequence: ++snapshotSequence };
  };
  const firstPersist = persistHost.persistLayout();
  const secondPersist = persistHost.persistLayout();
  const thirdPersist = persistHost.persistLayout();
  await Promise.all([firstPersist, secondPersist, thirdPersist]);
  assert.equal(persistedSnapshots.length, 1, "three rapid persistence requests write only once");
  assert.equal(serializeCalls, 1, "three rapid requests serialize the layout only once");
  assert.equal(persistedSnapshots[0].sequence, 1, "the coalesced write snapshots the latest layout once");

  const queuedPersist = persistHost.persistLayout();
  const flushedPersist = persistHost.persistLayout({ flush: true });
  await Promise.all([queuedPersist, flushedPersist]);
  assert.equal(persistedSnapshots.length, 2, "a forced flush writes the pending snapshot immediately");
  assert.equal(serializeCalls, 2, "a forced flush serializes once, without an earlier timer serialization");
  assert.equal(persistedSnapshots[1].sequence, 2, "the forced flush persists the newest snapshot");
  persistHost._persistLayoutToSettings = false;
  await persistHost.persistLayout({ flush: true });
  assert.equal(persistedSnapshots.length, 2, "disabled persistence does not write settings");
  env.context.game.settings.set = originalSettingsSet;
  persistHost._persistLayoutToSettings = persistBackup.persistEnabled;
  persistHost._restoringLayout = persistBackup.restoring;
  persistHost._serializeLayout = persistBackup.serialize;
  persistHost._persistQueue = persistBackup.queue;
  persistHost._pendingPersistSnapshot = persistBackup.pending;
  persistHost._persistTimer = persistBackup.timer;
  persistHost._persistWaiters = persistBackup.waiters;

  // A DataTransfer object is enumerated only once during dragover. Drop-time
  // validation is fresh, so cached candidates cannot become stale approvals.
  const dragHost = firstMacroHost;
  const dragCandidate = new env.ApplicationV2();
  dragCandidate.id = "drag-cache-candidate";
  let dragLookups = 0;
  const originalFindApplicationById = env.context.findApplicationById;
  env.context.findApplicationById = id => {
    dragLookups += 1;
    return id === dragCandidate.id ? dragCandidate : null;
  };
  const dragEvent = { dataTransfer: {} };
  assert.equal(dragHost._canAcceptDraggedApplication(dragCandidate.id, dragEvent), true);
  assert.equal(dragHost._canAcceptDraggedApplication(dragCandidate.id, dragEvent), true);
  assert.equal(dragLookups, 1, "repeated dragover checks reuse the lookup for one drag");
  assert.equal(dragHost._canAcceptDraggedApplication(dragCandidate.id, dragEvent, { fresh: true }), true);
  assert.equal(dragLookups, 2, "drop validation performs a fresh application lookup");
  env.context.findApplicationById = originalFindApplicationById;

  // Removing the only tab from the root pane must not force a synchronous
  // geometry read. The empty host can close on the following task, while the
  // safe workspace rebuild path schedules layout for the next animation frame.
  const structuralCloseHost = firstMacroHost;
  const structuralBackup = {
    element: structuralCloseHost.element,
    tree: structuralCloseHost._layoutTree,
    activePaneId: structuralCloseHost._activePaneId,
    apps: structuralCloseHost._tabbedApps,
    listeners: structuralCloseHost._childListeners,
    positions: structuralCloseHost._originalPositions,
    detaching: structuralCloseHost._detachingApps,
    observed: structuralCloseHost._observedChildren,
    resizeObserver: structuralCloseHost._childResizeObserver,
    renderWorkspace: structuralCloseHost._renderWorkspace,
    scheduleLayout: structuralCloseHost._scheduleLayout,
    persistLayout: structuralCloseHost.persistLayout,
    closeWhenEmpty: structuralCloseHost._closeWhenEmpty
  };
  const singleCloseId = "single-tab-to-close";
  const singleClosePane = {
    type: "pane",
    id: "single-close-pane",
    tabs: [singleCloseId],
    activeId: singleCloseId
  };
  const singleCloseApp = {
    id: singleCloseId,
    rendered: false,
    element: makeChildElement(false)
  };
  structuralCloseHost.element = {};
  structuralCloseHost._layoutTree = singleClosePane;
  structuralCloseHost._activePaneId = singleClosePane.id;
  structuralCloseHost._tabbedApps = new Map([[singleCloseId, singleCloseApp]]);
  structuralCloseHost._childListeners = new Map();
  structuralCloseHost._originalPositions = new Map();
  structuralCloseHost._detachingApps = new Set();
  structuralCloseHost._observedChildren = new Map();
  structuralCloseHost._childResizeObserver = null;
  let structuralRenderOptions = null;
  structuralCloseHost._renderWorkspace = options => { structuralRenderOptions = options; };
  structuralCloseHost._scheduleLayout = () => {};
  structuralCloseHost.persistLayout = () => Promise.resolve();
  structuralCloseHost._closeWhenEmpty = () => {};
  structuralCloseHost.release(singleCloseId, { closeWhenEmpty: false });
  assert.equal(
    structuralRenderOptions?.immediateLayout,
    undefined,
    "closing the only root tab does not synchronously remeasure the workspace"
  );
  // Closing the only tab in one side of a split promotes the surviving
  // subtree in place. It must not replace the workspace or rebuild listeners.
  const splitCloseHost = firstMacroHost;
  const splitBackup = {
    element: splitCloseHost.element,
    tree: splitCloseHost._layoutTree,
    activePaneId: splitCloseHost._activePaneId,
    apps: splitCloseHost._tabbedApps,
    listeners: splitCloseHost._childListeners,
    positions: splitCloseHost._originalPositions,
    detaching: splitCloseHost._detachingApps,
    observed: splitCloseHost._observedChildren,
    resizeObserver: splitCloseHost._childResizeObserver,
    paneContentElements: splitCloseHost._paneContentElements,
    renderWorkspace: splitCloseHost._renderWorkspace,
    scheduleLayout: splitCloseHost._scheduleLayout,
    persistLayout: splitCloseHost.persistLayout,
    closeWhenEmpty: splitCloseHost._closeWhenEmpty,
    updateActivation: splitCloseHost._updateWorkspaceActivation
  };
  const splitClosingId = "split-pane-closing-app";
  const splitRemainingId = "split-pane-remaining-app";
  const splitClosingPane = {
    type: "pane",
    id: "split-pane-closing",
    tabs: [splitClosingId],
    activeId: splitClosingId
  };
  const splitRemainingPane = {
    type: "pane",
    id: "split-pane-remaining",
    tabs: [splitRemainingId],
    activeId: splitRemainingId
  };
  const splitTree = {
    type: "split",
    id: "split-close-root",
    direction: "horizontal",
    ratio: 0.5,
    first: splitClosingPane,
    second: splitRemainingPane
  };
  const splitClosingPaneElement = {
    dataset: { paneId: splitClosingPane.id },
    parentElement: null
  };
  const splitRemainingPaneElement = {
    dataset: { paneId: splitRemainingPane.id },
    parentElement: null
  };
  const splitClass = createClassList(["tabbed-foundry-split"]);
  let promotedSplitSubtree = null;
  const splitFirstWrapper = {
    classList: createClassList(["tabbed-foundry-split-child"]),
    firstElementChild: splitClosingPaneElement
  };
  const splitSecondWrapper = {
    classList: createClassList(["tabbed-foundry-split-child"]),
    firstElementChild: splitRemainingPaneElement
  };
  const splitElement = {
    classList: splitClass,
    children: [splitFirstWrapper, {}, splitSecondWrapper],
    replaceWith(node) { promotedSplitSubtree = node; }
  };
  splitFirstWrapper.parentElement = splitElement;
  splitSecondWrapper.parentElement = splitElement;
  splitClosingPaneElement.parentElement = splitFirstWrapper;
  splitRemainingPaneElement.parentElement = splitSecondWrapper;
  const splitWorkspace = {
    querySelectorAll(selector) {
      if (selector !== ".tabbed-foundry-pane") return [];
      return [splitClosingPaneElement, splitRemainingPaneElement];
    }
  };
  const splitClosingApp = {
    id: splitClosingId,
    rendered: false,
    element: makeChildElement(false)
  };
  const splitRemainingApp = {
    id: splitRemainingId,
    rendered: true,
    element: makeChildElement(true)
  };
  let splitWorkspaceRenders = 0;
  let splitLayoutSchedules = 0;
  splitCloseHost.element = {
    querySelector(selector) {
      return selector === "[data-tabbed-workspace]" ? splitWorkspace : null;
    }
  };
  splitCloseHost._layoutTree = splitTree;
  splitCloseHost._activePaneId = splitClosingPane.id;
  splitCloseHost._tabbedApps = new Map([
    [splitClosingId, splitClosingApp],
    [splitRemainingId, splitRemainingApp]
  ]);
  splitCloseHost._childListeners = new Map();
  splitCloseHost._originalPositions = new Map();
  splitCloseHost._detachingApps = new Set();
  splitCloseHost._observedChildren = new Map();
  splitCloseHost._childResizeObserver = null;
  splitCloseHost._paneContentElements = new Map([
    [splitClosingPane.id, {}],
    [splitRemainingPane.id, {}]
  ]);
  splitCloseHost._renderWorkspace = () => { splitWorkspaceRenders += 1; };
  splitCloseHost._scheduleLayout = () => { splitLayoutSchedules += 1; };
  splitCloseHost._updateWorkspaceActivation = () => true;
  splitCloseHost.persistLayout = () => Promise.resolve();
  splitCloseHost._closeWhenEmpty = () => {};
  splitCloseHost.release(splitClosingId, { closeWhenEmpty: false });
  assert.equal(splitWorkspaceRenders, 0, "closing a single-tab split pane does not rebuild the workspace");
  assert.equal(splitLayoutSchedules, 1, "the surviving subtree is measured on the next animation frame");
  assert.equal(promotedSplitSubtree, splitRemainingPaneElement, "the surviving split subtree is promoted without being recreated");
  assert.equal(splitCloseHost._layoutTree, splitRemainingPane, "the layout tree collapses to the surviving pane");
  assert.equal(splitCloseHost._activePaneId, splitRemainingPane.id, "the surviving pane becomes active");
  assert.equal(splitCloseHost._paneContentElements.has(splitClosingPane.id), false, "the removed pane's geometry reference is discarded");
  assert.equal(splitCloseHost._paneContentElements.has(splitRemainingPane.id), true, "the surviving pane keeps its live geometry reference");

  splitCloseHost.element = splitBackup.element;
  splitCloseHost._layoutTree = splitBackup.tree;
  splitCloseHost._activePaneId = splitBackup.activePaneId;
  splitCloseHost._tabbedApps = splitBackup.apps;
  splitCloseHost._childListeners = splitBackup.listeners;
  splitCloseHost._originalPositions = splitBackup.positions;
  splitCloseHost._detachingApps = splitBackup.detaching;
  splitCloseHost._observedChildren = splitBackup.observed;
  splitCloseHost._childResizeObserver = splitBackup.resizeObserver;
  splitCloseHost._paneContentElements = splitBackup.paneContentElements;
  splitCloseHost._renderWorkspace = splitBackup.renderWorkspace;
  splitCloseHost._scheduleLayout = splitBackup.scheduleLayout;
  splitCloseHost.persistLayout = splitBackup.persistLayout;
  splitCloseHost._closeWhenEmpty = splitBackup.closeWhenEmpty;
  splitCloseHost._updateWorkspaceActivation = splitBackup.updateActivation;

  structuralCloseHost.element = structuralBackup.element;
  structuralCloseHost._layoutTree = structuralBackup.tree;
  structuralCloseHost._activePaneId = structuralBackup.activePaneId;
  structuralCloseHost._tabbedApps = structuralBackup.apps;
  structuralCloseHost._childListeners = structuralBackup.listeners;
  structuralCloseHost._originalPositions = structuralBackup.positions;
  structuralCloseHost._detachingApps = structuralBackup.detaching;
  structuralCloseHost._observedChildren = structuralBackup.observed;
  structuralCloseHost._childResizeObserver = structuralBackup.resizeObserver;
  structuralCloseHost._renderWorkspace = structuralBackup.renderWorkspace;
  structuralCloseHost._scheduleLayout = structuralBackup.scheduleLayout;
  structuralCloseHost.persistLayout = structuralBackup.persistLayout;
  structuralCloseHost._closeWhenEmpty = structuralBackup.closeWhenEmpty;

  // Closing a tab removes its visual tab immediately, without waiting for the
  // ApplicationV2 close Promise (which may await module hooks or document work).
  const responsiveCloseHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  responsiveCloseHost.rendered = true;
  const responsiveApp = new env.ApplicationV2({ id: "responsive-close-app" });
  responsiveApp.rendered = true;
  responsiveApp.element = makeChildElement(false);
  responsiveApp.position = { width: 400, height: 300 };
  responsiveApp.parent = responsiveCloseHost;
  responsiveCloseHost.children.set(responsiveApp.id, responsiveApp);
  const responsivePane = {
    type: "pane",
    id: "responsive-close-pane",
    tabs: [responsiveApp.id],
    activeId: responsiveApp.id
  };
  responsiveCloseHost._layoutTree = responsivePane;
  responsiveCloseHost._activePaneId = responsivePane.id;
  responsiveCloseHost._tabbedApps = new Map([[responsiveApp.id, responsiveApp]]);
  responsiveCloseHost._childListeners = new Map();
  responsiveCloseHost._originalPositions = new Map();
  responsiveCloseHost._detachingApps = new Set();
  responsiveCloseHost._renderWorkspace = () => {};
  responsiveCloseHost.persistLayout = () => Promise.resolve();
  let finishResponsiveClose;
  let responsiveCloseStarted = false;
  responsiveApp.close = () => {
    responsiveCloseStarted = true;
    return new Promise(resolve => {
      finishResponsiveClose = () => {
        responsiveApp.rendered = false;
        if (responsiveApp.parent?.children?.get(responsiveApp.id) === responsiveApp) {
          responsiveApp.parent.children.delete(responsiveApp.id);
        }
        responsiveApp.parent = null;
        resolve(responsiveApp);
      };
    });
  };
  const responsiveClosePromise = responsiveCloseHost._closeTabApplication(responsiveApp);
  assert.equal(responsiveCloseHost._tabbedApps.has(responsiveApp.id), false,
    "the tab is removed from the layout synchronously when its close button is clicked");
  assert.equal(responsiveCloseStarted, true,
    "the application close begins immediately after the tab is removed");
  assert.equal(responsiveCloseHost.rendered, true,
    "the host remains available while the application close Promise is pending");
  finishResponsiveClose();
  await responsiveClosePromise;
  assert.equal(responsiveCloseHost.rendered, false,
    "closing the final tab closes its empty Tabbed host after the child finishes");

  // Manually closing the host closes both tab applications and pop-up children,
  // removes its session state, and clears the persisted snapshot after any
  // in-flight settings write has settled.
  const manualCloseHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: true })",
    env.context
  );
  manualCloseHost.rendered = true;
  const manualTabApp = new env.ApplicationV2({ id: "manual-close-tab-app" });
  manualTabApp.rendered = true;
  manualTabApp.element = makeChildElement(false);
  const manualPopupApp = new env.ApplicationV2({ id: "manual-close-popup-app" });
  manualPopupApp.rendered = true;
  manualPopupApp.element = makeChildElement(false);
  const nestedPopupApp = new env.ApplicationV2({ id: "manual-close-nested-popup-app" });
  nestedPopupApp.rendered = true;
  nestedPopupApp.element = makeChildElement(false);
  await manualCloseHost.renderChild(manualTabApp);
  await manualCloseHost.renderChild(manualPopupApp);
  await manualPopupApp.renderChild(nestedPopupApp);
  manualCloseHost._tabbedApps.set(manualTabApp.id, manualTabApp);
  manualCloseHost._childListeners.set(manualTabApp.id, {
    app: manualTabApp,
    onRender() {},
    onPosition() {},
    onClose() {}
  });
  env.settings.set("tabbed-foundry.layoutState.value", {
    version: 1,
    tree: { type: "pane", id: "old-session", tabs: [manualTabApp.id], activeId: manualTabApp.id },
    activePaneId: "old-session",
    apps: [{ id: manualTabApp.id, className: "ApplicationV2" }]
  });
  let cleanupHostCalled = null;
  env.context.game[Symbol.for("tabbed-foundry.close-host-session")] = async target => {
    cleanupHostCalled = target;
  };
  let resolvePendingSettings;
  manualCloseHost._persistQueue = new Promise(resolve => {
    resolvePendingSettings = resolve;
  });
  let persistenceWaiterResolved = false;
  manualCloseHost._persistWaiters.push(() => { persistenceWaiterResolved = true; });
  let deferredTimerRan = false;
  manualCloseHost._persistTimer = setTimeout(() => { deferredTimerRan = true; }, 1000);
  const manualClosePromise = manualCloseHost.close();
  assert.equal(manualCloseHost._sessionClosing, true,
    "manual host close marks the session as closing before asynchronous cleanup");
  assert.equal(manualCloseHost._tabbedApps.size, 1,
    "the tab registry remains intact until child applications have been collected");
  resolvePendingSettings();
  await manualClosePromise;
  assert.equal(manualTabApp.rendered, false);
  assert.equal(manualPopupApp.rendered, false,
    "pop-up ApplicationV2 children are closed along with tabbed applications");
  assert.equal(nestedPopupApp.rendered, false,
    "nested pop-up descendants are also closed when the Tabbed session ends");
  assert.equal(cleanupHostCalled, manualCloseHost,
    "the popup router receives a host-session cleanup request");
  assert.equal(manualCloseHost._tabbedApps.size, 0);
  assert.equal(manualCloseHost.children.size, 0);
  assert.equal(manualCloseHost._childListeners.size, 0);
  assert.equal(env.settings.get("tabbed-foundry.layoutState.value"), null,
    "closing the host clears the persisted session instead of reopening it after F5");
  assert.equal(persistenceWaiterResolved, true);
  assert.equal(manualCloseHost._persistTimer, null);
  assert.equal(deferredTimerRan, false,
    "a deferred layout write cannot resurrect the closed session");
  assert.equal(manualCloseHost.rendered, false);

  console.log("Tabbed Foundry smoke tests passed.");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
