const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const lifecyclePath = path.join(__dirname, "..", "scripts", "application-lifecycle-manager.js");
const lifecycleSource = fs.readFileSync(lifecyclePath, "utf8");
const sourcePath = path.join(__dirname, "..", "scripts", "tabbed-foundry.js");
const source = fs.readFileSync(sourcePath, "utf8");
const stylesheetPath = path.join(__dirname, "..", "styles", "tabbed-foundry.css");
const stylesheet = fs.readFileSync(stylesheetPath, "utf8");

async function boot({ libWrapperActive = true, registerThrows = false } = {}) {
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

  class AbstractSidebarTab extends ApplicationV2 {}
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
          tabs: { PlaceableTab, TokenTab, RegionTab }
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
      user: { isGM: true, id: "test-user" }
    },
    libWrapper,
    CONST: { DOCUMENT_OWNERSHIP_LEVELS: { NONE: 0, OWNER: 3 } },
    ui: { sidebar: null, notifications: { warn() {}, error() {}, info() {} } },
    console,
    Element: class Element {},
    HTMLElement: class HTMLElement {},
    setTimeout,
    clearTimeout,
    WeakMap,
    Map,
    Set,
    Promise,
    TypeError
  };

  context.HTMLButtonElement = class HTMLButtonElement extends context.HTMLElement {};
  context.SVGElement = class SVGElement extends context.Element {};
  context.Event = class Event {};
  context.MouseEvent = class MouseEvent extends context.Event {};
  // Load the generic lifecycle registry before the Tabbed host so both share
  // the exact same Foundry ApplicationV2 constructor and Hooks instance.
  vm.runInNewContext(lifecycleSource, context, { filename: "application-lifecycle-manager.js" });
  vm.runInNewContext(source, context, { filename: "tabbed-foundry.js" });
  for (const callback of hooks.get("init") ?? []) await callback();

  return {
    context,
    ApplicationV2,
    AbstractSidebarTab,
    PlaceableTab,
    TokenTab,
    RegionTab,
    SceneControls,
    PlaylistDirectory,
    ElementClass: context.Element,
    HTMLElementClass: context.HTMLElement,
    HTMLButtonClass: context.HTMLButtonElement,
    SVGElementClass: context.SVGElement,
    EventClass: context.Event,
    MouseEventClass: context.MouseEvent,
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
  class DetachedWindowHTMLElement extends DetachedWindowElement {}
  class DetachedWindowButton extends DetachedWindowHTMLElement {}
  class DetachedWindowMouseEvent {}
  const detachedButton = Object.create(DetachedWindowButton.prototype);
  detachedButton.nodeType = 1;
  detachedButton.ownerDocument = {
    defaultView: {
      Element: DetachedWindowElement,
      HTMLElement: DetachedWindowHTMLElement,
      HTMLButtonElement: DetachedWindowButton,
      MouseEvent: DetachedWindowMouseEvent
    }
  };
  const detachedRealm = detachedButton.ownerDocument.defaultView;
  env.context.installCrossRealmElementCompatibility(detachedRealm);
  assert.equal(
    detachedButton instanceof env.HTMLButtonClass,
    true,
    "HTMLButtonElement instanceof accepts real buttons from the detached window"
  );
  assert.equal(
    detachedButton instanceof env.ElementClass,
    true,
    "Element instanceof accepts genuine elements from a detached Tabbed window"
  );
  assert.equal(
    detachedButton instanceof env.HTMLElementClass,
    true,
    "HTMLElement instanceof accepts genuine HTML elements from a detached Tabbed window"
  );

  const detachedMouseEvent = Object.create(DetachedWindowMouseEvent.prototype);
  detachedMouseEvent.target = detachedButton;
  assert.equal(detachedMouseEvent instanceof env.MouseEventClass, true,
    "MouseEvent instanceof accepts events originating in the detached window");

  const primaryRealmElement = Object.create(env.HTMLElementClass.prototype);
  primaryRealmElement.nodeType = 1;
  primaryRealmElement.ownerDocument = { defaultView: env.context };
  assert.equal(primaryRealmElement instanceof detachedRealm.HTMLElement, true,
    "the detached window realm also recognizes genuine elements from the primary window");

  const forgedElement = {
    nodeType: 1,
    ownerDocument: { defaultView: { Element: class ForeignElement {} } }
  };
  assert.equal(
    forgedElement instanceof env.ElementClass,
    false,
    "cross-window compatibility does not accept plain objects that only imitate DOM elements"
  );
  assert.equal(
    forgedElement instanceof env.HTMLElementClass,
    false,
    "cross-window HTMLElement compatibility does not accept plain objects"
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
  assert.equal(
    detachedButton instanceof env.HTMLElementClass,
    false,
    "native HTMLElement instanceof behaviour is restored after the final Tabbed host closes"
  );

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

  // A session macro must still clone OP2 panels when their source windows are
  // closed. The system exposes singleton openers, not the module-scoped classes.
  await investigationPanel.close();
  await actionPanel.close();
  env.ApplicationV2._instances.delete(investigationPanel);
  env.ApplicationV2._instances.delete(actionPanel);

  const investigationClone = await env.context.reopenSessionApplication({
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
  }, "macro-op2");
  assert.ok(investigationClone instanceof PainelInvestigacao);
  assert.match(investigationClone.id, /^tabbed-session-macro-op2-painelinvestigacao-/);
  assert.notEqual(investigationClone, investigationPanel, "OP2 investigation macros clone instead of reusing the singleton source");
  assert.equal(investigationPanel.rendered, false, "the temporary OP2 investigation source is closed after resolving its class");

  const actionClone = await env.context.reopenSessionApplication({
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
  }, "macro-op2");
  assert.ok(actionClone instanceof PainelAcaoApp);
  assert.match(actionClone.id, /^tabbed-session-macro-op2-painelacaoapp-/);
  assert.notEqual(actionClone, actionPanel, "OP2 action macros clone instead of reusing the singleton source");
  assert.equal(actionPanel.rendered, false, "the temporary OP2 action source is closed after resolving its class");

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

  // Session macros must clone the outer EnhancedJournal app, not its internal
  // JournalEntrySheet. MEJ's saved document UUID identifies the active inner
  // page, so the clone path must resolve the outer class through the public API.
  const originalMejSingleton = mej.journal;
  mej.journal = null;
  env.ApplicationV2._instances.delete(originalMejSingleton);
  const cloneDocumentLookups = [];
  env.context.fromUuid = async uuid => {
    cloneDocumentLookups.push(uuid);
    throw new Error("MEJ macro cloning must not resolve its internal document UUID");
  };
  const clonedMej = await env.context.reopenSessionApplication({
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
  }, "macro-mej");
  assert.ok(clonedMej instanceof EnhancedJournal, "a session macro recreates the outer EnhancedJournal application");
  assert.match(clonedMej.id, /^tabbed-session-macro-mej-enhancedjournal-/);
  assert.equal(clonedMej.document, undefined, "a session clone does not turn the internal page into its document");
  assert.deepEqual(cloneDocumentLookups, [], "MEJ macro cloning never resolves the saved internal JournalEntry UUID");
  assert.equal(mej.openArguments.length, 0, "MEJ class resolution reopens its singleton without navigating to an inner document");
  assert.equal(mej.journal, null, "the temporary singleton used to resolve MEJ's class is closed again");

  const replacementMejSingleton = new EnhancedJournal(undefined);
  replacementMejSingleton.rendered = true;
  mej.journal = replacementMejSingleton;
  await clonedMej.close();
  assert.equal(
    mej.journal,
    replacementMejSingleton,
    "closing an independent MEJ session clone does not clear another live MEJ singleton"
  );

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

  // Windowless ApplicationV2 overlays are not detachable windows. Their DOM
  // is intended to be mounted by their owning module in a host UI container.
  const WindowlessOverlay = vm.runInNewContext(`(
    class WindowlessOverlay extends ApplicationV2 {
      static get DEFAULT_OPTIONS() {
        return { window: { frame: false, positioned: false } };
      }
    }
  )`, env.context);
  const windowlessOverlay = new WindowlessOverlay({ id: "windowless-overlay" });
  windowlessOverlay.window.windowId = null;
  assert.equal(await nativeCall(windowlessOverlay, { source: "windowless-overlay" }), "native-detach");
  assert.equal(windowlessOverlay.nativeCalls, 1,
    "windowless overlay applications preserve their native lifecycle instead of entering Tabbed");
  assert.equal(windowlessOverlay.parent, null,
    "windowless overlays are not adopted into a Tabbed host");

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

  // A missing/inactive libWrapper must fail closed: no wrapper and no prototype edit.
  const noLibrary = await boot({ libWrapperActive: false });
  assert.equal(noLibrary.registrations.length, 0);
  assert.equal(noLibrary.ApplicationV2.prototype.detachWindow, noLibrary.nativeDetachMethod);

  // A wrapper conflict must also fail safely without changing Foundry's method.
  const conflict = await boot({ registerThrows: true });
  assert.equal(conflict.registrations.length, 0);
  assert.equal(conflict.ApplicationV2.prototype.detachWindow, conflict.nativeDetachMethod);

  // Structural regression guards for previously observed failure modes.
  assert.match(source, /_enqueueTransition\(operation\)/, "state transitions are serialized");
  assert.match(source, /await existingHost\._transitionQueue/, "new captures wait for an active return transition");
  assert.match(source, /_layoutFrameView/, "animation frames are cancelled against their originating Electron view");
  assert.doesNotMatch(source, /new view\.ResizeObserver\(\(\) => this\._scheduleLayout\(\)\)/,
    "child ResizeObservers do not feed layout writes back into another layout pass");
  assert.match(source, /SETTING_LAYOUT_STATE/, "the workspace layout has a persistent client setting");
  assert.match(source, /game\.settings\.set\(MODULE_ID, SETTING_LAYOUT_STATE, snapshot\)/, "layout changes are saved as they happen");
  assert.match(source, /async restorePersistedLayout\(snapshot = undefined, \{ cloneApplications = false \} = \{\}\)/, "saved settings and explicit macro snapshots use the same layout restoration path");
  assert.match(source, /documentUuid: getApplicationDocumentUuid\(app\)/, "document UUIDs are persisted for document-backed applications");
  assert.match(source, /identity: getApplicationIdentity\(app\)/, "persistent application identity is saved alongside legacy layout metadata");
  assert.match(source, /applicationMatchesIdentity\(app, identity\)/, "restoration matches applications through persistent identity");
  assert.match(source, /identityMatches.length === 1/, "ambiguous identity matches are not guessed");
  assert.match(source, /isNonWindowedApplication\(this\)/,
    "automatic grouping preserves apps configured without a positioned window");
  assert.match(source, /isNonWindowedApplicationRecord\(record\)/,
    "macro restoration drops stale records for windowless overlays");
  assert.match(source, /options\.window = \{ \.\.\.\(options\.window \?\? \{\}\), positioned: true \}/,
    "recreated native sidebar tabs use positioned windows even when their in-sidebar class defaults to positioned:false");
  assert.match(source, /findOwningTabbedHost\(app\)/,
    "a render event from an app already owned by another Tabbed host cannot race into the global host");

  assert.match(source, /await reopenDocumentSheet\(record\)/, "document-backed applications are recreated from saved UUIDs");
  assert.match(source, /restorePendingApplication\(app\)/, "applications created after startup can rejoin their saved tabs");
  assert.match(source, /if \(isNonWindowedApplication\(app\) \|\| findOwningTabbedHost\(app\)\) return;/,
    "the global restore hook skips windowless overlays and applications already owned by a session");
  assert.match(source, /PainelInvestigacao: game\.op2\?\.painelInvestigacao/, "the Ordem Paranormal investigation panel uses its public reopen function");
  assert.match(source, /PainelAcaoApp: game\.op2\?\.painelAcao/, "the Ordem Paranormal action panel uses its public reopen function");
  assert.match(source, /mej\.openJournalEntry\(\)/, "Monk's Enhanced Journal reopens without changing its active internal tab");
  assert.match(source, /getOpenApplications\(\)[\s\S]*?app\.isPopout !== true/, "sidebar popout restoration locates the original tab among ApplicationV2 instances");
  assert.match(source, /CONFIG\.ui\?\.\[tabName\]/, "sidebar popout restoration can fall back to the Foundry v14 core class registry");
  assert.match(source, /await tab\.renderPopout\(\)/, "core sidebar popouts are restored through the native sidebar API");
  assert.match(source, /matchingSidebarPopout/, "sidebar popouts can match stable tab identity when options.id differs");
  assert.match(source, /isRegisteredSidebarPopout/, "registered sidebar popouts are distinguished from their native in-sidebar tabs");
  assert.match(source, /async openHost\(\)/, "the public API can reopen a closed Tabbed host");
  assert.match(source, /function buildSessionMacroCommand\(/, "session macro commands are built from a serialized snapshot");
  assert.match(source, /registerSessionApplicationFactory\(factoryId, factory\)/,
    "third-party modules can register app-specific macro serializers and recreators");
  assert.doesNotMatch(source, /instance\._tabbedApps\.size !== snapshot\.apps\.length/,
    "macro validation counts restored snapshot records instead of rejecting extra module-created tabs");
  assert.match(source, /captured-as-macro-session-auxiliary/,
    "detachable children created by an owned module app are routed into the same macro session");
  assert.match(source, /function createSessionApplicationId\(/, "each macro session assigns fresh IDs to cloned applications");
  assert.match(source, /async function openSessionSnapshot\(/, "macros open a dedicated session host");
  assert.match(source, /id: "tabbed-foundry-session-" \+ sessionId/, "each macro host receives a unique ApplicationV2 ID");
  assert.match(source, /persistLayout: false/, "macro hosts are isolated from the automatic layout setting");
  assert.match(source, /tabbedHosts\.add\(this\)/, "all simultaneous hosts are registered independently");
  assert.match(source, /async openSession\(snapshot, sessionName = ""\)/, "the module API can open a captured macro session");
  assert.match(source, /const duplicateId = getOpenApplications\(\)\.find/, "cloning refuses IDs already owned by another application");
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

  // A macro session must create distinct hosts and distinct application objects
  // without replacing the source application or the ordinary saved layout.
  env.context.ui.sidebar = new env.ApplicationV2();
  const originalSavedLayout = { sentinel: "do-not-overwrite" };
  env.settings.set("tabbed-foundry.layoutState.value", originalSavedLayout);
  for (const callback of env.hooks.get("ready") ?? []) await callback();

  const api = env.moduleObjects.get("tabbed-foundry").api;
  assert.equal(typeof api?.openSession, "function", "the public API exposes independent session opening");
  assert.equal(typeof api?.registerSessionApplicationFactory, "function",
    "modules can register a factory for applications that cannot be recreated from CONFIG.ui or a document UUID");
  assert.equal(typeof api?.adoptAuxiliaryApplication, "function",
    "modules can explicitly associate parentless auxiliary applications with their owning Tabbed tab");

  // Windowless apps must not become serialized macro tabs, even if an older
  // or third-party module caused one to enter the current host.
  const serializationHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  const normalSerializedApp = new env.ApplicationV2({ id: "normal-windowed-app" });
  const inlineSerializedApp = new WindowlessOverlay({ id: "inline-windowless-app" });
  // A child app can share the Tabbed host's BrowserWindow ID without owning
  // a positioned window of its own. This must not make a windowless overlay
  // eligible for macro serialization.
  inlineSerializedApp.window.windowId = "shared-tabbed-host-window";
  const sidebarPopoutSerializedApp = new WindowlessOverlay({ id: "sidebar-popout-overlay" });
  sidebarPopoutSerializedApp.isPopout = true;
  sidebarPopoutSerializedApp.window.windowId = "detached-sidebar-popout-window";
  serializationHost._tabbedApps.set(normalSerializedApp.id, normalSerializedApp);
  serializationHost._tabbedApps.set(inlineSerializedApp.id, inlineSerializedApp);
  serializationHost._tabbedApps.set(sidebarPopoutSerializedApp.id, sidebarPopoutSerializedApp);
  serializationHost._layoutTree = {
    type: "pane",
    id: "tabbed-pane-windowless-serialization",
    tabs: [normalSerializedApp.id, inlineSerializedApp.id, sidebarPopoutSerializedApp.id],
    activeId: inlineSerializedApp.id
  };
  serializationHost._activePaneId = serializationHost._layoutTree.id;
  const serializedWindowedOnly = serializationHost._serializeLayout();
  assert.equal(
    serializedWindowedOnly.apps.map(record => record.id).join(","),
    [normalSerializedApp.id, sidebarPopoutSerializedApp.id].join(","),
    "macro serialization excludes windowless overlays but preserves detached native sidebar popouts"
  );
  assert.equal(
    serializedWindowedOnly.tree.tabs.join(","),
    [normalSerializedApp.id, sidebarPopoutSerializedApp.id].join(","),
    "only the true windowless overlay ID is removed from the serialized layout"
  );
  const preservedPopoutRecord = serializedWindowedOnly.apps.find(record => record.id === sidebarPopoutSerializedApp.id);
  assert.equal(preservedPopoutRecord.isPopout, true,
    "macro records persist the native sidebar popout identity");
  assert.equal(preservedPopoutRecord.windowPositioned, true,
    "a sidebar popout overrides positioned:false inherited from its in-sidebar class");

  const staleWindowlessId = "legacy-windowless-overlay";
  const staleWindowlessRecord = {
    id: staleWindowlessId,
    className: inlineSerializedApp.constructor.name,
    configId: "inline-windowless-app",
    title: "Legacy windowless overlay",
    documentUuid: null,
    identity: env.context.getApplicationIdentity(inlineSerializedApp),
    // Old macro records did not persist a window-positioned marker, and the
    // generic option serializer intentionally omits the browser Window object.
    options: {},
    windowPositioned: null,
    tabName: null,
    recreation: {
      type: "live-class",
      className: inlineSerializedApp.constructor.name,
      options: {}
    },
    tabGroups: null
  };
  const staleWindowlessSnapshot = {
    version: 1,
    tree: {
      type: "pane",
      id: "tabbed-pane-legacy-windowless",
      tabs: [staleWindowlessId],
      activeId: staleWindowlessId
    },
    activePaneId: "tabbed-pane-legacy-windowless",
    apps: [staleWindowlessRecord]
  };
  const restoredLegacyWindowlessHost = await api.openSession(
    vm.runInNewContext(
      "JSON.parse(" + JSON.stringify(JSON.stringify(staleWindowlessSnapshot)) + ")",
      env.context
    ),
    "Legacy windowless record"
  );
  assert.equal(restoredLegacyWindowlessHost._tabbedApps.size, 0,
    "an old macro drops windowless applications instead of recreating broken tabs");
  assert.equal(restoredLegacyWindowlessHost._macroExpectedRecordCount, 0,
    "the expected restoration count excludes legacy windowless records");
  assert.equal(restoredLegacyWindowlessHost._collectLayoutAppIds().length, 0,
    "the stale tab ID is removed from the restored pane tree");
  await restoredLegacyWindowlessHost.close();

  // Normalize layout topology independently of application records:
  // one logical tab ID must occur in exactly one pane, stale IDs are discarded,
  // missing records are recovered, and empty split branches collapse.
  const normalizedSessionLayout = vm.runInNewContext(
    "deduplicateSessionApplications(" +
      JSON.stringify({
        type: "split",
        id: "split-duplicate-investigation",
        direction: "horizontal",
        ratio: 0.5,
        first: {
          type: "pane",
          id: "pane-left",
          tabs: ["investigation-copy", "action-panel", "stale-missing-id"],
          activeId: "investigation-copy"
        },
        second: {
          type: "pane",
          id: "pane-right",
          tabs: ["investigation-copy"],
          activeId: "investigation-copy"
        }
      }) +
      "," +
      JSON.stringify([
        { id: "investigation-copy", className: "InvestigationPanel", identity: { key: "investigation" } },
        { id: "action-panel", className: "ActionPanel", identity: { key: "action" } },
        { id: "macro-directory", className: "MacroDirectory", identity: { key: "macros" } }
      ]) +
      ",\"pane-left\")",
    env.context
  );
  const flattenSessionTabs = node => node.type === "pane"
    ? [...node.tabs]
    : [...flattenSessionTabs(node.first), ...flattenSessionTabs(node.second)];
  assert.equal(flattenSessionTabs(normalizedSessionLayout.tree).join(","),
    "investigation-copy,action-panel,macro-directory",
    "duplicate tab IDs are removed, missing application records are restored, and no blank split panel remains");
  assert.equal(new Set(flattenSessionTabs(normalizedSessionLayout.tree)).size, 3,
    "a logical application can appear in only one pane of the restored tree");
  assert.equal(normalizedSessionLayout.duplicateTreeIds.join(","), "investigation-copy");
  assert.equal(normalizedSessionLayout.staleTreeIds.join(","), "stale-missing-id");
  assert.equal(normalizedSessionLayout.missingRecordIds.join(","), "macro-directory");

  class ModuleFactoryPanel extends env.ApplicationV2 {
    constructor(options = {}) {
      super(options);
      this.panelMode = options.panelMode ?? "default";
    }
  }
  const unregisterModuleFactory = api.registerSessionApplicationFactory("test-module/panel", {
    matches: app => app instanceof ModuleFactoryPanel,
    serialize: app => vm.runInNewContext(
      "({ panelMode: \"" + app.panelMode + "\" })",
      env.context
    ),
    recreate: (data, context) => new ModuleFactoryPanel({
      ...context.options,
      panelMode: data.panelMode
    })
  });
  const moduleFactorySource = new ModuleFactoryPanel({
    id: "module-factory-source",
    panelMode: "compact"
  });
  const moduleFactoryDescriptor = env.context.getSessionApplicationRecreation(moduleFactorySource);
  assert.equal(moduleFactoryDescriptor.type, "module-factory");
  assert.equal(moduleFactoryDescriptor.factoryId, "test-module/panel");
  const moduleFactoryClone = await env.context.reopenSessionApplication({
    id: moduleFactorySource.id,
    className: "ModuleFactoryPanel",
    title: "Module factory panel",
    recreation: moduleFactoryDescriptor
  }, "module-factory-test");
  assert.ok(moduleFactoryClone instanceof ModuleFactoryPanel);
  assert.equal(moduleFactoryClone.panelMode, "compact");
  assert.match(moduleFactoryClone.id, /^tabbed-session-module-factory-test-/);
  assert.equal(unregisterModuleFactory(), true);
  assert.equal(unregisterModuleFactory(), false);

  class MacroSessionTab extends env.ApplicationV2 {
    constructor(options = {}) {
      super(options);
      this.title = "Macro Session Directory";
      this.tabName = "macroSessionTab";
      this.tabGroups = { primary: "folders" };
      this.changedTabs = [];
    }
    async changeTab(tab, group, options = {}) {
      await new Promise(resolve => setTimeout(resolve, 10));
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
    id: "existing-tabbed-host",
    children: new Map([[originalTab.id, originalTab]])
  };
  originalTab.parent = originalParent;

  const originalIdentity = env.context.getApplicationIdentity(originalTab);
  const capturedRecreation = env.context.getSessionApplicationRecreation(originalTab);
  assert.equal(capturedRecreation.type, "live-class",
    "unregistered third-party classes are explicitly marked as requiring a live source or module factory");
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
        tabs: [],
        activeId: null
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
    }]
  };

  // A macro executes JSON embedded in the same browser realm as Foundry.
  const macroSnapshot = vm.runInNewContext(
    "JSON.parse(" + JSON.stringify(JSON.stringify(sessionSnapshot)) + ")",
    env.context
  );
  const firstMacroHost = await api.openSession(macroSnapshot, "Sessão de teste");
  const secondMacroHost = await api.openSession(macroSnapshot, "Sessão de teste");
  const firstMacroChildForTabRestore = [...firstMacroHost._tabbedApps.values()][0];
  assert.equal(firstMacroChildForTabRestore.tabGroups.primary, "entries",
    "macro creation waits for asynchronous internal tab restoration");
  assert.equal(firstMacroChildForTabRestore.changedTabs.length, 1,
    "the saved internal tab is restored exactly once");
  // Divider resize should measure the split once at pointerdown, then reuse
  // that measurement for every pointermove in the same resize interaction.
  const previousHostElement = firstMacroHost.element;
  const pointerListeners = new Map();
  const fakeView = {
    addEventListener(type, callback) {
      pointerListeners.set(type, callback);
    },
    removeEventListener(type, callback) {
      if (pointerListeners.get(type) === callback) pointerListeners.delete(type);
    },
    requestAnimationFrame() {
      return 101;
    },
    cancelAnimationFrame() {}
  };
  firstMacroHost.element = { ownerDocument: { defaultView: fakeView } };
  let splitGeometryReads = 0;
  const resizeSplit = {
    getBoundingClientRect() {
      splitGeometryReads += 1;
      return { left: 10, top: 20, width: 1000, height: 500 };
    }
  };
  const resizeFirst = { style: {} };
  const resizeSecond = { style: {} };
  const resizeNode = { direction: "horizontal", ratio: 0.5 };
  firstMacroHost._startDividerResize({
    button: 0,
    pointerId: 7,
    currentTarget: {},
    clientX: 260,
    preventDefault() {}
  }, resizeNode, resizeSplit, resizeFirst, resizeSecond);
  assert.equal(splitGeometryReads, 1, "divider bounds are measured once when resizing starts");
  pointerListeners.get("pointermove")({ clientX: 610, clientY: 20 });
  assert.equal(splitGeometryReads, 1, "pointermove reuses the initial divider measurement");
  assert.equal(resizeNode.ratio, 0.6, "divider resizing preserves the expected horizontal ratio");
  assert.equal(resizeFirst.style.flex, "0.6 1 0px");
  assert.equal(resizeSecond.style.flex, "0.4 1 0px");
  firstMacroHost._stopDividerResize();
  firstMacroHost._removeLayoutObservers();
  firstMacroHost.element = previousHostElement;
  const firstMacroChild = [...firstMacroHost._tabbedApps.values()][0];
  const secondMacroChild = [...secondMacroHost._tabbedApps.values()][0];

  assert.notEqual(firstMacroHost, secondMacroHost, "opening the same snapshot twice creates two Tabbed hosts");
  assert.notEqual(firstMacroHost.id, secondMacroHost.id, "macro hosts receive independent ApplicationV2 IDs");
  assert.notEqual(firstMacroChild, secondMacroChild, "each host gets a new application instance");
  assert.notEqual(firstMacroChild.id, secondMacroChild.id, "cloned applications receive independent IDs");
  assert.equal(firstMacroHost._persistLayoutToSettings, false, "macro hosts do not persist over the automatic layout setting");
  assert.equal(secondMacroHost._persistLayoutToSettings, false, "every macro host has isolated layout persistence");
  assert.equal(firstMacroHost._layoutTree.type, "split", "the macro host preserves the split node");
  assert.equal(firstMacroHost._layoutTree.id, macroSnapshot.tree.id);
  assert.equal(firstMacroHost._layoutTree.ratio, macroSnapshot.tree.ratio);
  assert.equal(firstMacroHost._layoutTree.first.id, macroSnapshot.tree.first.id);
  assert.equal(firstMacroHost._layoutTree.first.tabs[0], firstMacroChild.id, "the saved first pane points to its cloned application");
  assert.equal(firstMacroHost._layoutTree.second.id, macroSnapshot.tree.second.id);
  assert.equal(firstMacroChild.changedTabs[0].tab, "entries", "the cloned application restores the saved internal tab");
  assert.equal(firstMacroChild.changedTabs[0].group, "primary");
  assert.equal(firstMacroChild.changedTabs[0].options.force, true);
  assert.equal(originalTab.parent, originalParent, "opening macro sessions never moves the original application");
  assert.deepEqual(env.context.game.settings.get("tabbed-foundry", "layoutState"), originalSavedLayout, "macro sessions do not overwrite the user's ordinary Tabbed layout");
  const serializedMacroSnapshot = firstMacroHost._serializeLayout();
  assert.equal(serializedMacroSnapshot.apps.length, 1);
  assert.equal(serializedMacroSnapshot.apps[0].recreation?.type, "live-class",
    "the snapshot generated by the macro button serializes a reconstruction descriptor for each tab");

  // Session macros may recreate a registered Foundry sidebar tab as a fresh
  // ApplicationV2 instance. Such clones are native UI classes by inheritance,
  // but they are explicitly part of this macro session and must be adoptable.
  class ParanormalActionCombatTracker extends env.AbstractSidebarTab {
    constructor(options = {}) {
      super(options);
      this.title = "Combat Tracker";
      this.tabName = "combat";
    }
  }
  env.context.CONFIG.ui.combat = ParanormalActionCombatTracker;
  env.context.CONFIG.ui.playlists = env.PlaylistDirectory;

  const nativeSources = [
    new ParanormalActionCombatTracker({ id: "combat-popout", uniqueId: "combat" }),
    new env.PlaylistDirectory({ id: "playlists-popout", uniqueId: "playlists" })
  ];
  nativeSources[0].title = "Combat Tracker";
  nativeSources[0].tabName = "combat";
  nativeSources[1].title = "Playlist Directory";
  nativeSources[1].tabName = "playlists";
  for (const app of nativeSources) {
    app.rendered = true;
    app.isPopout = true;
  }

  const nativeSessionSnapshot = {
    version: 1,
    tree: {
      type: "pane",
      id: "tabbed-pane-native-session",
      tabs: nativeSources.map(app => app.id),
      activeId: nativeSources[0].id
    },
    activePaneId: "tabbed-pane-native-session",
    apps: nativeSources.map(app => ({
      id: app.id,
      className: app.constructor.name,
      configId: app.options.id,
      title: app.title,
      documentUuid: null,
      identity: env.context.getApplicationIdentity(app),
      options: { uniqueId: app.options.uniqueId },
      tabName: app.tabName,
      recreation: env.context.getSessionApplicationRecreation(app),
      tabGroups: null
    }))
  };
  const serializedNativeSnapshot = vm.runInNewContext(
    "JSON.parse(" + JSON.stringify(JSON.stringify(nativeSessionSnapshot)) + ")",
    env.context
  );
  for (const sourceApp of nativeSources) {
    await sourceApp.close();
    env.ApplicationV2._instances.delete(sourceApp);
  }

  const hostPrototype = vm.runInNewContext("TabbedFoundryHost.prototype", env.context);
  const originalPendingRestore = hostPrototype.restorePendingApplication;
  let pendingRestoreCalls = 0;
  hostPrototype.restorePendingApplication = async function (...args) {
    pendingRestoreCalls += 1;
    return originalPendingRestore.apply(this, args);
  };
  const nativeSessionHost = await api.openSession(serializedNativeSnapshot, "Native UI clones");
  hostPrototype.restorePendingApplication = originalPendingRestore;
  assert.equal(pendingRestoreCalls, 0,
    "macro recreation adopts its captured factory instances without using live-layout pending restore");
  assert.equal(nativeSessionHost._tabbedApps.size, 2,
    "macro sessions recreate native Combat Tracker and Playlist Directory from captured factory descriptors");
  assert.equal(nativeSources.every(sourceApp => sourceApp.rendered === false),
    true, "macro recreation succeeds after the original sidebar pop-outs have been closed");
  assert.equal(serializedNativeSnapshot.apps.every(record =>
    record.recreation?.type === "sidebar-tab" &&
    typeof record.recreation.tabName === "string"
  ), true, "the macro payload contains stable sidebar factory keys instead of relying on old application instances");
  assert.equal(nativeSessionHost._macroRestoredRecordIds.size, 2,
    "the macro session validates the two captured records independently of its total tab count");

  // Macro clones retain a link to the original public singleton. A module
  // that calls ui.combat.render() must also refresh the macro-hosted tracker.
  const referenceSource = new ParanormalActionCombatTracker({
    id: "combat-reference-source",
    uniqueId: "combat"
  });
  referenceSource.title = "Combat Tracker";
  referenceSource.tabName = "combat";
  referenceSource.isPopout = true;
  referenceSource.rendered = true;
  env.context.ui.combat = referenceSource;
  const referenceRecord = {
    // Simulate a macro saved from a previous Tabbed clone. The record has a
    // session-specific uniqueId and id, while the live ui.combat singleton
    // retains its canonical sidebar identity ("combat").
    id: "tabbed-session-previous-paranormalactioncombattracker",
    className: referenceSource.constructor.name,
    configId: referenceSource.options.id,
    title: referenceSource.title,
    documentUuid: null,
    identity: {
      ...env.context.getApplicationIdentity(referenceSource),
      key: "application:ParanormalActionCombatTracker:{id}:tabbed-session-previous-paranormalactioncombattracker",
      uniqueId: "tabbed-session-previous-paranormalactioncombattracker"
    },
    options: { uniqueId: "tabbed-session-previous-paranormalactioncombattracker" },
    tabName: referenceSource.tabName,
    recreation: {
      ...env.context.getSessionApplicationRecreation(referenceSource),
      uniqueId: "tabbed-session-previous-paranormalactioncombattracker"
    },
    tabGroups: null
  };
  const referenceSnapshot = {
    version: 1,
    tree: {
      type: "pane",
      id: "tabbed-pane-reference-replica",
      tabs: [referenceRecord.id],
      activeId: referenceRecord.id
    },
    activePaneId: "tabbed-pane-reference-replica",
    apps: [referenceRecord]
  };
  const referenceMacroHost = await api.openSession(
    vm.runInNewContext(
      "JSON.parse(" + JSON.stringify(JSON.stringify(referenceSnapshot)) + ")",
      env.context
    ),
    "Reference propagation test"
  );
  const referenceReplica = [...referenceMacroHost._tabbedApps.values()][0];
  assert.ok(referenceReplica && referenceReplica !== referenceSource,
    "the macro creates a distinct ApplicationV2 instance");
  assert.equal(
    api.applicationLifecycle.getSnapshot(referenceSource).replicaCount,
    1,
    "the lifecycle manager links the macro clone to the original UI singleton"
  );
  await referenceSource.render({ force: true });
  assert.equal(referenceReplica.lastRenderOptions?.force, true,
    "a render request sent to ui.combat also refreshes the macro-hosted tracker");
  await referenceMacroHost.close();
  await referenceSource.close();
  delete env.context.ui.combat;

  const duplicateSourceRecords = [
    { ...serializedNativeSnapshot.apps[0], id: "combat-popout-duplicate-a" },
    { ...serializedNativeSnapshot.apps[0], id: "combat-popout-duplicate-b" }
  ];
  const duplicateSnapshot = {
    version: 1,
    tree: {
      type: "pane",
      id: "tabbed-pane-duplicate-macro",
      tabs: duplicateSourceRecords.map(record => record.id),
      activeId: duplicateSourceRecords[1].id
    },
    activePaneId: "tabbed-pane-duplicate-macro",
    apps: duplicateSourceRecords
  };
  const deduplicatedMacroHost = await api.openSession(
    vm.runInNewContext(
      "JSON.parse(" + JSON.stringify(JSON.stringify(duplicateSnapshot)) + ")",
      env.context
    ),
    "Duplicate sidebar tab test"
  );
  assert.equal(deduplicatedMacroHost._tabbedApps.size, 1,
    "a legacy macro containing the same sidebar tab twice recreates only one page");
  assert.equal(deduplicatedMacroHost._macroExpectedRecordCount, 1,
    "macro validation counts unique logical applications rather than duplicate records");
  assert.equal(deduplicatedMacroHost._macroRestoredRecordIds.size, 1,
    "duplicate logical records do not inflate the restored record count");

  // A module-created detachable owned by the Combat Tracker must remain in
  // that macro host. It must not leak into the user's ordinary Tabbed host.
  const clonedCombatTracker = [...nativeSessionHost._tabbedApps.values()]
    .find(app => app instanceof ParanormalActionCombatTracker);
  assert.ok(clonedCombatTracker, "the macro session contains the reconstructed Combat Tracker");

  // A render/restoration callback from one session must never let another
  // host steal the same ApplicationV2 instance into an inaccessible tab.
  const foreignOwnerGuardHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  const foreignOwnerRecord = {
    id: clonedCombatTracker.id,
    className: clonedCombatTracker.constructor.name,
    title: clonedCombatTracker.title
  };
  foreignOwnerGuardHost._pendingRestore = { apps: [foreignOwnerRecord] };
  const originalCombatTrackerParent = clonedCombatTracker.parent;
  assert.equal(await foreignOwnerGuardHost.restorePendingApplication(
    clonedCombatTracker,
    foreignOwnerRecord
  ), false, "an app owned by another Tabbed session cannot be adopted a second time");
  assert.equal(clonedCombatTracker.parent, originalCombatTrackerParent,
    "the first session keeps ownership of its tab");
  await foreignOwnerGuardHost.close();

  const auxiliaryTrackerPanel = new env.ApplicationV2({ id: "tracker-auxiliary-panel" });
  auxiliaryTrackerPanel.parent = clonedCombatTracker;
  clonedCombatTracker.children.set(auxiliaryTrackerPanel.id, auxiliaryTrackerPanel);
  const auxiliaryDetachResult = await env.registrations[0].fn.call(
    auxiliaryTrackerPanel,
    async () => {
      auxiliaryTrackerPanel.nativeDetachCalled = true;
      return "native-detach";
    },
    { source: "module-created-tracker-child" }
  );
  assert.equal(auxiliaryDetachResult, auxiliaryTrackerPanel);
  assert.equal(auxiliaryTrackerPanel.nativeDetachCalled, undefined,
    "a child detachable is captured by its owning macro session");
  assert.equal(nativeSessionHost._tabbedApps.get(auxiliaryTrackerPanel.id), auxiliaryTrackerPanel);
  assert.equal(nativeSessionHost._macroAuxiliaryApplicationIds.has(auxiliaryTrackerPanel.id), true);
  assert.equal(nativeSessionHost._tabbedApps.size, 3,
    "a macro session can contain an auxiliary tab in addition to its two serialized tabs");

  const parentlessAuxiliaryPanel = new env.ApplicationV2({ id: "tracker-parentless-auxiliary" });
  await api.adoptAuxiliaryApplication(parentlessAuxiliaryPanel, clonedCombatTracker);
  assert.equal(parentlessAuxiliaryPanel.parent, nativeSessionHost,
    "a module can explicitly add a parentless detachable to its owning macro session");
  assert.equal(nativeSessionHost._macroAuxiliaryApplicationIds.has(parentlessAuxiliaryPanel.id), true);
  assert.equal(nativeSessionHost._tabbedApps.size, 4);

  for (const clone of nativeSessionHost._tabbedApps.values()) {
    assert.equal(clone.parent, nativeSessionHost,
      "a native sidebar clone is attached to the macro's Tabbed host");
    if (clone !== auxiliaryTrackerPanel && clone !== parentlessAuxiliaryPanel) {
      assert.match(clone.id, /^tabbed-session-/,
        "a native sidebar clone receives a session-specific application ID");
    }
  }
  await nativeSessionHost.close();

  // The exception is limited to clones explicitly created for a macro session:
  // an unrelated native sidebar application must still be rejected.
  const guardHost = vm.runInNewContext(
    "new TabbedFoundryHost({}, { persistLayout: false })",
    env.context
  );
  guardHost._pendingRestore = { apps: [] };
  const unrelatedNativeTab = new ParanormalActionCombatTracker({
    id: "unrelated-native-combat",
    uniqueId: "combat"
  });
  assert.equal(await guardHost.restorePendingApplication(unrelatedNativeTab), false,
    "ordinary native sidebar applications are not admitted without a matching session clone record");
  await guardHost.close();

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
  assert.ok(createdMacro.command.includes("api.openSession(snapshot,"), "the generated macro calls the session-opening API");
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


  const hostsBeforeMacroExecution = new Set(api.instances);
  const beforeMacroExecution = api.instances.length;
  await vm.runInNewContext(createdMacro.command, env.context);
  await vm.runInNewContext(createdMacro.command, env.context);
  const afterMacroHosts = api.instances.filter(instance => !hostsBeforeMacroExecution.has(instance));
  assert.equal(api.instances.length, beforeMacroExecution + 2, "running the same macro twice creates two more independent hosts");
  assert.equal(afterMacroHosts.length, 2,
    "only the two hosts created by the repeated macro executions are counted");
  assert.equal(new Set(api.instances.map(instance => instance.id)).size, api.instances.length, "all simultaneously active Tabbed hosts have unique IDs");
  assert.equal(originalTab.parent, originalParent, "repeated macro execution still leaves the original app in its original host");
  assert.deepEqual(env.context.game.settings.get("tabbed-foundry", "layoutState"), originalSavedLayout, "running the macro never overwrites the ordinary Tabbed layout");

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
