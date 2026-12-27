const MODULE_ID = "tabbed-foundry";
const SETTING_AUTO_GROUP = "autoGrouping";
const SETTING_LAYOUT_STATE = "layoutState";
const KEEP_NATIVE_APPLICATION = Symbol.for("tabbed-foundry.keep-native-application");
const keepNativeApplicationClasses = new Set();

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

function isKeepNativeApplication(app) {
  const ApplicationClass = app?.constructor;
  return Boolean(
    app?.[KEEP_NATIVE_APPLICATION] === true ||
    ApplicationClass?.[KEEP_NATIVE_APPLICATION] === true ||
    ApplicationClass?.prototype?.[KEEP_NATIVE_APPLICATION] === true ||
    (ApplicationClass && keepNativeApplicationClasses.has(ApplicationClass))
  );
}

function isKeepNativeApplicationRecord(record) {
  if (!record?.className) return false;
  return [...keepNativeApplicationClasses].some(ApplicationClass =>
    ApplicationClass.name === record.className &&
    (
      record.configId == null ||
      ApplicationClass.DEFAULT_OPTIONS?.id == null ||
      String(ApplicationClass.DEFAULT_OPTIONS.id) === String(record.configId)
    )
  );
}

function isInlineApplicationViewOptions(options) {
  const windowOptions = options?.window;
  return options?.tag === "div" &&
    options?.mode === "view" &&
    (
      !windowOptions ||
      (windowOptions.frame === false && windowOptions.positioned === false)
    );
}

function isMEJEmbeddedJournalPage(app) {
  const document = app?.document ?? app?.object;
  const owner = app?.enhancedjournal;
  return document?.documentName === "JournalEntryPage" &&
    owner &&
    typeof owner.open === "function" &&
    typeof owner.renderSubSheet === "function";
}

function isMonksEnhancedJournalApplication(app) {
  return app?.id === "MonksEnhancedJournal" ||
    app?.options?.id === "MonksEnhancedJournal" ||
    app?.constructor?.name === "EnhancedJournal";
}

function isMonksEnhancedJournalRecord(record) {
  return record?.id === "MonksEnhancedJournal" ||
    record?.configId === "MonksEnhancedJournal" ||
    record?.className === "EnhancedJournal";
}

function isJournalEntryPageApplication(app) {
  const document = app?.document ?? app?.object;
  return document?.documentName === "JournalEntryPage";
}

function isMEJOwnedJournalPage(app, ownerHost = null) {
  if (!isJournalEntryPageApplication(app)) return false;
  if (
    isMEJEmbeddedJournalPage(app) ||
    isMonksEnhancedJournalApplication(app?.parent)
  ) return true;

  // Some legacy MEJ page sheets have no enhancedjournal reference or parent
  // link. Keep them internal only when their rendered element is actually
  // nested inside the managed Enhanced Journal DOM. A standalone page editor
  // opened with page.sheet.render(true) must remain a normal Tabbed application.
  const element = app?.element;
  if (!element || !ownerHost) return false;
  const candidates = new Set([
    ...(ownerHost._tabbedApps?.values?.() ?? []),
    ...(ownerHost.children?.values?.() ?? [])
  ]);
  return [...candidates].some(owner =>
    owner &&
    owner !== app &&
    isMonksEnhancedJournalApplication(owner) &&
    owner.rendered !== false &&
    owner.element &&
    owner.element !== element &&
    owner.element.ownerDocument === element.ownerDocument &&
    owner.element.contains?.(element)
  );
}

function isInternalJournalPageApplication(app, ownerHost = null) {
  return isInlineApplicationViewOptions(app?.options) ||
    (isJournalEntryPageApplication(app) && isMEJOwnedJournalPage(app, ownerHost));
}

function isInternalJournalPageRecord(record) {
  // Saved records can identify inline views and explicitly embedded MEJ pages.
  // Do not infer ownership from the presence of another MEJ tab: ordinary
  // JournalEntryPage editor windows are valid, persistent Tabbed tabs.
  return isInlineApplicationViewOptions(record?.options) ||
    record?.embeddedJournalPage === true;
}

const HandlebarsApplication = HandlebarsApplicationMixin(ApplicationV2);

let host = null;
let workspaceAnchor = null;
let hostCreation = null;
let detachInterceptorInstalled = false;
const tabbedHosts = new Set();
const reservedSessionMacroNames = new Set();
const pendingCaptures = new WeakMap();
const detachedFromTabbedApps = new WeakSet();
const patchedMejCloseRoots = new WeakSet();
let attachInterceptorInstalled = false;
let lastDetachDecision = null;
const detachDecisionHistory = [];
const CORE_UI_CONFIG_KEYS = [
  "actors", "cards", "chat", "combat", "compendium", "controls", "hotbar",
  "items", "journal", "macros", "menu", "nav", "notifications", "pause",
  "placeables", "players", "playlists", "scenes", "settings", "sidebar",
  "tables", "webrtc"
];

const externalDragApplications = new WeakSet();

let crossRealmElementPatch = null;

/**
 * ApplicationV2 children can be adopted into Tabbed's detached BrowserWindow.
 * Their event handlers still execute in the module's original JS realm, so
 * checks such as "event.target instanceof Element" otherwise reject valid
 * elements owned by the detached document.
 *
 * Extend only the global Element instanceof check while at least one Tabbed
 * host exists. This keeps third-party handlers working without knowing which
 * module created the child application, and restores native behaviour after
 * the final host closes.
 */
function installCrossRealmElementCompatibility() {
  const ElementConstructor = globalThis.Element;
  if (typeof ElementConstructor !== "function") return false;
  if (crossRealmElementPatch?.constructor === ElementConstructor) return true;

  const originalDescriptor = Object.getOwnPropertyDescriptor(
    ElementConstructor,
    Symbol.hasInstance
  );
  const originalHasInstance = ElementConstructor[Symbol.hasInstance];
  if (typeof originalHasInstance !== "function") return false;

  const compatibleHasInstance = function (value) {
    // Keep the overwhelmingly common same-realm case on the native fast path.
    // Cross-window inspection is only needed after native instanceof rejects it.
    if (Reflect.apply(originalHasInstance, this, [value])) return true;
    if (this !== ElementConstructor || value?.nodeType !== 1) return false;

    const ownerElementConstructor = value.ownerDocument?.defaultView?.Element;
    return typeof ownerElementConstructor === "function" &&
      ownerElementConstructor.prototype?.isPrototypeOf(value);
  };

  try {
    Object.defineProperty(ElementConstructor, Symbol.hasInstance, {
      configurable: true,
      value: compatibleHasInstance
    });
    crossRealmElementPatch = {
      constructor: ElementConstructor,
      originalDescriptor,
      compatibleHasInstance
    };
    return true;
  } catch (error) {
    console.warn(
      "[" + MODULE_ID + "] Não foi possível habilitar verificações Element entre janelas.",
      error
    );
    return false;
  }
}

function uninstallCrossRealmElementCompatibility() {
  const patch = crossRealmElementPatch;
  if (!patch) return;

  if (
    globalThis.Element === patch.constructor &&
    patch.constructor[Symbol.hasInstance] === patch.compatibleHasInstance
  ) {
    try {
      if (patch.originalDescriptor) {
        Object.defineProperty(
          patch.constructor,
          Symbol.hasInstance,
          patch.originalDescriptor
        );
      } else {
        Reflect.deleteProperty(patch.constructor, Symbol.hasInstance);
      }
    } catch (error) {
      console.warn(
        "[" + MODULE_ID + "] Não foi possível restaurar a verificação nativa de Element.",
        error
      );
    }
  }

  crossRealmElementPatch = null;
}

function getOpenApplications() {
  const apps = new Set(Object.values(ui?.windows ?? {}).filter(Boolean));
  try {
    const instances = ApplicationV2.instances?.();
    if (instances && typeof instances[Symbol.iterator] === "function") {
      for (const app of instances) apps.add(app);
    }
  } catch (error) {
    console.debug("[" + MODULE_ID + "] Não foi possível enumerar todas as instâncias ApplicationV2.", error);
  }

  const registry = foundry.applications.instances;
  if (registry instanceof Map) {
    for (const app of registry.values()) apps.add(app);
  }
  // Include the core directories even when they are not registered as
  // children of Sidebar itself.
  for (const app of Object.values(ui?.sidebar?.popouts ?? {})) {
    if (app instanceof ApplicationV2) apps.add(app);
  }
  for (const app of Object.values(ui?.sidebar?.tabs ?? {})) {
    if (app instanceof ApplicationV2) apps.add(app);
  }
  if (ui?.sidebar instanceof ApplicationV2) apps.add(ui.sidebar);
  return [...apps];
}

function setImportantStyleIfChanged(style, property, value) {
  if (
    style.getPropertyValue(property) === value &&
    style.getPropertyPriority(property) === "important"
  ) return false;

  style.setProperty(property, value, "important");
  return true;
}

function getApplicationDocumentUuid(app) {
  const uuid = app?.document?.uuid ?? app?.object?.uuid ?? null;
  return typeof uuid === "string" && uuid.length ? uuid : null;
}

function getApplicationIdentity(app) {
  const className = app?.constructor?.name ?? "";
  const documentUuid = getApplicationDocumentUuid(app);
  const configuredId = app?.options?.id == null ? null : String(app.options.id);
  const uniqueId = app?.options?.uniqueId == null ? null : String(app.options.uniqueId);
  let moduleId = null;

  if (className === "EnhancedJournal" || app?.id === "MonksEnhancedJournal") {
    moduleId = "monks-enhanced-journal";
  } else if (["PainelInvestigacao", "PainelAcaoApp"].includes(className)) {
    moduleId = "ordem-paranormal";
  }

  let key;
  if (documentUuid) {
    key = "document:" + documentUuid + ":" + className + ":" + (uniqueId ?? "");
  } else if (moduleId) {
    key = "module:" + moduleId + ":" + className + ":" + (configuredId ?? "") + ":" + (uniqueId ?? "");
  } else if (configuredId || uniqueId) {
    key = "application:" + className + ":" + (configuredId ?? "") + ":" + (uniqueId ?? "");
  } else {
    // Legacy/runtime fallback only; this key is not claimed to survive reloads.
    key = "runtime:" + String(app?.id ?? "");
  }

  return { key, moduleId, className, configuredId, uniqueId, documentUuid };
}

function getRecordIdentity(record) {
  if (record?.identity && typeof record.identity === "object") return record.identity;
  // Compatibility with version-1 layouts written before persistent identities.
  return {
    key: record?.documentUuid
      ? "document:" + record.documentUuid + ":" + (record.className ?? "") + ":"
      : "runtime:" + String(record?.id ?? ""),
    moduleId: null,
    className: record?.className ?? "",
    configuredId: record?.configId == null ? null : String(record.configId),
    uniqueId: null,
    documentUuid: record?.documentUuid ?? null
  };
}

function applicationMatchesIdentity(app, identity) {
  if (!app || !identity) return false;
  const candidate = getApplicationIdentity(app);
  if (identity.documentUuid && candidate.documentUuid !== identity.documentUuid) return false;
  if (identity.className && candidate.className !== identity.className) return false;
  if (identity.moduleId && candidate.moduleId !== identity.moduleId) return false;

  // AbstractSidebarTab pop-outs keep the tab's uniqueId, but Foundry may
  // expose the configured id as a template (for example "{id}") on the
  // native sidebar tab and a concrete popout id on the detached instance.
  // For a real popout, tabName + className is the stable identity.
  const matchingSidebarPopout = app.isPopout === true &&
    typeof app.tabName === "string" &&
    identity.uniqueId != null &&
    app.tabName === String(identity.uniqueId);

  if (
    identity.configuredId != null &&
    candidate.configuredId !== String(identity.configuredId) &&
    !matchingSidebarPopout
  ) return false;
  if (
    identity.uniqueId != null &&
    candidate.uniqueId !== String(identity.uniqueId) &&
    !matchingSidebarPopout
  ) return false;

  return Boolean(
    identity.documentUuid ||
    identity.moduleId ||
    identity.configuredId != null ||
    identity.uniqueId != null
  );
}

function getNativeFoundryUIApplicationClasses() {
  const sidebarAPI = foundry.applications?.sidebar;
  const tabAPI = sidebarAPI?.tabs;
  const classes = new Set([
    sidebarAPI?.AbstractSidebarTab,
    tabAPI?.PlaceableTab,
    ...Object.values(tabAPI ?? {}),
    ...CORE_UI_CONFIG_KEYS.map(key => CONFIG.ui?.[key])
  ]);
  return [...classes].filter(candidate =>
    typeof candidate === "function" && candidate.prototype
  );
}

function isNativeSidebarTabApplication(app) {
  const AbstractSidebarTab = foundry.applications.sidebar?.AbstractSidebarTab;
  return typeof AbstractSidebarTab === "function" && app instanceof AbstractSidebarTab;
}

const COMBAT_TRACKER_REFRESH_HOOKS = [
  // Document lifecycle hooks run after the world collection has accepted the
  // change. combatTurnChange is also post-database; combatTurn/combatRound/
  // combatStart are pre-update intents and must not drive a render.
  "createCombat",
  "updateCombat",
  "deleteCombat",
  "createCombatant",
  "updateCombatant",
  "deleteCombatant",
  "combatTurnChange",
  "updateActor",
  "updateToken",
  "createActiveEffect",
  "updateActiveEffect",
  "deleteActiveEffect",
  "canvasReady"
];

// Keep a Tabbed-hosted tracker in Foundry's documented WorldCollection
// application registry. The collection can then deliver its own native
// collection-change refreshes even when the Sidebar tab is inactive.
const combatTrackerCollectionSubscriptions = new WeakMap();
const combatTrackerRefreshStates = new WeakMap();

function isCombatTrackerApplication(app) {
  const CombatTracker = foundry.applications.sidebar?.tabs?.CombatTracker;
  if (typeof CombatTracker === "function") {
    try {
      if (app instanceof CombatTracker) return true;
    } catch (_error) {
      // Fall through to the stable tab identity for non-standard wrappers.
    }
  }
  return app?.constructor?.name === "CombatTracker" && app?.tabName === "combat";
}

function isCombatTrackerClosed(app) {
  const renderStates = app?.constructor?.RENDER_STATES ?? ApplicationV2.RENDER_STATES;
  return app?._closed === true || [
    renderStates?.CLOSING,
    renderStates?.CLOSED,
    renderStates?.ERROR
  ].filter(state => state !== undefined).includes(app?.state);
}

function ensureCombatTrackerCollectionSubscription(app) {
  if (!isCombatTrackerApplication(app)) return false;
  const collection = game.combats;
  const apps = collection?.apps;
  if (!Array.isArray(apps)) return false;

  let subscription = combatTrackerCollectionSubscriptions.get(app);
  if (!subscription || subscription.collection !== collection) {
    subscription = {
      collection,
      addedByTabbed: false,
      closeListener: null
    };
    combatTrackerCollectionSubscriptions.set(app, subscription);
  }

  // Core may remove inactive sidebar applications from its update registry.
  // Reinsert only while Tabbed owns the tracker, and avoid duplicate entries.
  if (!apps.includes(app)) {
    try {
      apps.push(app);
      subscription.addedByTabbed = true;
    } catch (error) {
      console.warn(
        "[" + MODULE_ID + "] Não foi possível registrar o Combat Tracker na coleção nativa de combates; a atualização por hooks continuará ativa.",
        { application: app.id, error }
      );
      return false;
    }
  }

  if (!subscription.closeListener && typeof app.addEventListener === "function") {
    subscription.closeListener = () => releaseCombatTrackerCollectionSubscription(app);
    app.addEventListener("close", subscription.closeListener, { once: true });
  }
  return true;
}

function releaseCombatTrackerCollectionSubscription(app) {
  const subscription = combatTrackerCollectionSubscriptions.get(app);
  if (!subscription) return false;
  const apps = subscription.collection?.apps;
  if (Array.isArray(apps)) {
    // A closed ApplicationV2 must not remain in the collection's automatic
    // update list, regardless of whether core or Tabbed first registered it.
    let index = apps.indexOf(app);
    while (index >= 0) {
      apps.splice(index, 1);
      index = apps.indexOf(app);
    }
  }
  if (subscription.closeListener) {
    app.removeEventListener?.("close", subscription.closeListener);
  }
  combatTrackerCollectionSubscriptions.delete(app);
  return true;
}

function enqueueCombatTrackerRefresh(app, state) {
  if (state.scheduled) return;
  state.scheduled = true;

  // Do not use requestAnimationFrame here. Detached/background Electron
  // windows may throttle animation frames, which is unsuitable for keeping
  // document state synchronized.
  Promise.resolve().then(async () => {
    state.scheduled = false;
    if (isCombatTrackerClosed(app)) {
      combatTrackerRefreshStates.delete(app);
      return;
    }
    if (state.rendering) {
      state.dirty = true;
      return;
    }

    const renderStates = app.constructor?.RENDER_STATES ?? ApplicationV2.RENDER_STATES;
    if (app.state === renderStates?.RENDERING) {
      // The native WorldCollection may already have started a render before
      // our document hook fires. Wait for that render to finish, then perform
      // a trailing pass so updates that arrived after its context was prepared
      // are not lost.
      state.dirty = true;
      if (!state.waitingForExternalRender && typeof app.addEventListener === "function") {
        state.waitingForExternalRender = true;
        const onRender = () => {
          app.removeEventListener?.("render", onRender);
          app.removeEventListener?.("close", onClose);
          state.waitingForExternalRender = false;
          if (isCombatTrackerClosed(app)) combatTrackerRefreshStates.delete(app);
          else if (state.dirty) enqueueCombatTrackerRefresh(app, state);
        };
        const onClose = () => {
          app.removeEventListener?.("render", onRender);
          state.waitingForExternalRender = false;
          combatTrackerRefreshStates.delete(app);
        };
        app.addEventListener("render", onRender, { once: true });
        app.addEventListener("close", onClose, { once: true });
      }
      return;
    }

    state.rendering = true;
    state.dirty = false;
    try {
      await app.render({ force: true });
    } catch (error) {
      console.warn(
        "[" + MODULE_ID + "] Não foi possível atualizar o Combat Tracker dentro do Tabbed.",
        { application: app.id, error }
      );
    } finally {
      state.rendering = false;
      if (isCombatTrackerClosed(app)) {
        combatTrackerRefreshStates.delete(app);
      } else if (state.dirty) {
        // An update landed while render() was preparing or replacing its
        // content. Never drop it: run one trailing render using the newest
        // persisted Combat/Combatant state.
        enqueueCombatTrackerRefresh(app, state);
      } else {
        combatTrackerRefreshStates.delete(app);
      }
    }
  });
}

function scheduleCombatTrackerRefresh(app) {
  if (!app || typeof app.render !== "function" || isCombatTrackerClosed(app)) return false;

  let state = combatTrackerRefreshStates.get(app);
  if (!state) {
    state = { scheduled: false, rendering: false, dirty: false };
    combatTrackerRefreshStates.set(app, state);
  }

  if (state.scheduled || state.rendering) {
    state.dirty = true;
    return false;
  }

  enqueueCombatTrackerRefresh(app, state);
  return true;
}

function getCollectionDocuments(collection) {
  if (!collection) return [];
  if (Array.isArray(collection)) return collection;
  if (Array.isArray(collection.contents)) return collection.contents;
  try {
    return typeof collection[Symbol.iterator] === "function" ? [...collection] : [];
  } catch (_error) {
    return [];
  }
}

function getCombatTrackerCombats(app) {
  const combats = [];
  try {
    combats.push(...getCollectionDocuments(app?.combats));
  } catch (_error) {
    // A non-standard tracker may not expose the core combats accessor.
  }
  // Foundry exposes the globally viewed encounter on game.combats.viewed.
  // Include it even when an inactive tracker instance still holds an older
  // local view, so event filtering cannot ignore the combat actually shown.
  const viewed = game.combats?.viewed ?? game.combat ?? app?.viewed ?? null;
  for (const combat of [app?.viewed, viewed]) {
    if (combat && !combats.some(candidate => candidate?.id === combat.id)) {
      combats.push(combat);
    }
  }
  return combats;
}

function getActorForActiveEffect(effect) {
  let current = effect?.parent ?? null;
  const visited = new Set();
  while (current && !visited.has(current)) {
    if (
      current.documentName === "Actor" ||
      current.constructor?.metadata?.name === "Actor"
    ) return current;
    visited.add(current);
    current = current.parent ?? null;
  }
  return null;
}

function isCombatTrackerAffectedByHook(app, hookName, document) {
  if (
    hookName === "createCombat" ||
    hookName === "updateCombat" ||
    hookName === "deleteCombat" ||
    hookName === "canvasReady"
  ) return true;

  const combats = getCombatTrackerCombats(app);
  if (
    hookName === "combatTurnChange" ||
    hookName === "createCombatant" ||
    hookName === "updateCombatant" ||
    hookName === "deleteCombatant"
  ) {
    const combatId = document?.id && document?.documentName === "Combat"
      ? document.id
      : document?.parent?.id ?? document?.combat?.id ?? document?.combatId;
    if (!combatId) {
      return combats.length === 0 ||
        combats.some(combat => getCollectionDocuments(combat?.combatants)
          .some(combatant => combatant?.id === document?.id));
    }
    return combats.some(combat => combat?.id === combatId);
  }

  let actorId = null;
  let tokenId = null;
  if (hookName === "updateActor") {
    actorId = document?.id ?? null;
  } else if (hookName === "updateToken") {
    tokenId = document?.id ?? null;
    actorId = document?.actor?.id ?? document?.actorId ?? null;
  } else if (
    hookName === "createActiveEffect" ||
    hookName === "updateActiveEffect" ||
    hookName === "deleteActiveEffect"
  ) {
    actorId = getActorForActiveEffect(document)?.id ?? null;
  }

  // Unknown document shapes use a conservative fallback rather than silently
  // missing a visible update from a non-core or legacy system.
  if (!actorId && !tokenId) return true;
  return combats.some(combat =>
    getCollectionDocuments(combat?.combatants).some(combatant =>
      (actorId && (
        combatant?.actorId === actorId ||
        combatant?.actor?.id === actorId ||
        combatant?.token?.actorId === actorId
      )) ||
      (tokenId && (
        combatant?.tokenId === tokenId ||
        combatant?.token?.id === tokenId
      ))
    )
  );
}

function refreshTabbedCombatTrackers(hookName, document) {
  const activeHosts = [...tabbedHosts].filter(instance => instance?.rendered);
  if (!activeHosts.length) return 0;

  // Foundry keeps the native CombatTracker instance in ui.sidebar.tabs even
  // while that tab is inactive. ApplicationV2.instances() and the open-app
  // registry also include Tabbed popouts. Refresh both presentations without
  // activating the native sidebar; document-specific hooks are filtered to
  // combatants actually visible in each tracker's current scene/combat.
  const candidates = new Set(getOpenApplications());
  for (const instance of activeHosts) {
    for (const app of instance._tabbedApps?.values?.() ?? []) candidates.add(app);
    for (const app of instance.children?.values?.() ?? []) candidates.add(app);
  }

  let scheduled = 0;
  for (const app of candidates) {
    if (!isCombatTrackerApplication(app)) continue;

    const hostedByTabbed = activeHosts.some(instance =>
      instance._tabbedApps?.get?.(String(app.id)) === app ||
      instance.children?.get?.(String(app.id)) === app
    );
    if (hostedByTabbed) ensureCombatTrackerCollectionSubscription(app);

    if (
      isCombatTrackerAffectedByHook(app, hookName, document) &&
      scheduleCombatTrackerRefresh(app)
    ) scheduled += 1;
  }
  return scheduled;
}

function getCombatTrackerDiagnostics() {
  const collection = game.combats;
  const candidates = new Set(getOpenApplications());
  for (const instance of tabbedHosts) {
    for (const app of instance._tabbedApps?.values?.() ?? []) candidates.add(app);
    for (const app of instance.children?.values?.() ?? []) candidates.add(app);
  }

  return {
    viewedCombatUuid: collection?.viewed?.uuid ?? null,
    activeCombatUuid: collection?.active?.uuid ?? null,
    collectionApplicationCount: Array.isArray(collection?.apps) ? collection.apps.length : null,
    trackers: [...candidates].filter(isCombatTrackerApplication).map(app => {
      const subscription = combatTrackerCollectionSubscriptions.get(app);
      const refresh = combatTrackerRefreshStates.get(app);
      return {
        id: app.id ?? null,
        title: app.title ?? null,
        rendered: app.rendered === true,
        activeInNativeSidebar: app.active ?? null,
        parentId: app.parent?.id ?? null,
        localViewedCombatUuid: app.viewed?.uuid ?? null,
        visibleCombatUuids: getCombatTrackerCombats(app)
          .map(combat => combat?.uuid ?? combat?.id ?? null)
          .filter(Boolean),
        registeredInCombatCollection: Array.isArray(collection?.apps)
          ? collection.apps.includes(app)
          : false,
        collectionSubscriptionAddedByTabbed: subscription?.addedByTabbed === true,
        refreshScheduled: refresh?.scheduled === true,
        refreshRunning: refresh?.rendering === true,
        refreshPendingAfterCurrentRender: refresh?.dirty === true
      };
    })
  };
}

function isNativeFoundryUIApplication(app) {
  if (!(app instanceof ApplicationV2)) return false;
  const sidebar = ui?.sidebar;
  if (app === sidebar) return true;

  // Sidebar owns its registered tabs and pop-outs independently of whether
  // Foundry currently exposes their parent link.
  if (
    Object.values(sidebar?.tabs ?? {}).includes(app) ||
    Object.values(sidebar?.popouts ?? {}).includes(app)
  ) return true;

  // Foundry v14 exposes its native Foundry UI applications through these base classes.
  // PlaceableTab covers TokenTab, RegionTab, and all other placeable panels.
  for (const TabClass of getNativeFoundryUIApplicationClasses()) {
    try {
      if (app instanceof TabClass) return true;
    } catch (_error) {
      // Ignore non-standard registry entries without disrupting native render.
    }
  }
  return false;
}

function isNativeFoundryUIRecord(record) {
  const sidebar = ui?.sidebar;
  if (
    sidebar instanceof ApplicationV2 &&
    record?.className === sidebar.constructor?.name &&
    (
      String(record?.id ?? "") === String(sidebar.id) ||
      applicationMatchesIdentity(sidebar, getRecordIdentity(record))
    )
  ) return true;

  // A saved record for an ordinary core directory is valid: it exists in a
  // Tabbed layout only because the user explicitly detached it. Classifying
  // every CONFIG.ui application as non-restorable would lose those tabs on
  // reload. Only the actual root Sidebar is structural workspace UI.
  return false;
}

function getSidebarTabName(record) {
  const className = String(record?.className ?? "");
  const savedTabName = record?.identity?.uniqueId;
  if (
    typeof savedTabName === "string" &&
    savedTabName &&
    typeof CONFIG.ui?.[savedTabName] === "function" &&
    CONFIG.ui[savedTabName].name === className
  ) return savedTabName;

  const registered = Object.entries(CONFIG.ui ?? {}).filter(([, TabClass]) =>
    typeof TabClass === "function" && TabClass.name === className
  );
  if (registered.length === 1) return registered[0][0];

  const liveMatches = getOpenApplications().filter(app =>
    app instanceof ApplicationV2 &&
    app.constructor?.name === className &&
    typeof app.tabName === "string" &&
    typeof app.renderPopout === "function"
  );
  const names = [...new Set(liveMatches.map(app => app.tabName))];
  return names.length === 1 ? names[0] : null;
}

async function reopenSidebarTab(record) {
  const className = String(record?.className ?? "");
  const tabName = getSidebarTabName(record);
  if (!tabName) return null;

  const sidebar = ui?.sidebar;
  const isMatchingPopout = app =>
    app instanceof ApplicationV2 &&
    app.constructor?.name === className &&
    app.isPopout === true &&
    (app.tabName === tabName || String(app.id) === String(record.id));

  const existingPopouts = getOpenApplications().filter(isMatchingPopout);
  if (existingPopouts.length === 1) return existingPopouts[0];
  if (existingPopouts.length > 1) {
    console.warn(
      "[" + MODULE_ID + "] Mais de um pop-out corresponde à guia salva " + record.title + ".",
      existingPopouts.map(app => app.id)
    );
    return null;
  }

  const registeredPopout = sidebar?.popouts?.[tabName];
  if (isMatchingPopout(registeredPopout)) return registeredPopout;

  const baseTabs = getOpenApplications().filter(app =>
    app instanceof ApplicationV2 &&
    app.constructor?.name === className &&
    app.isPopout !== true &&
    app.tabName === tabName &&
    typeof app.renderPopout === "function"
  );

  let tab = baseTabs.length === 1 ? baseTabs[0] : null;
  if (!tab && baseTabs.length > 1) {
    console.warn(
      "[" + MODULE_ID + "] Mais de uma aba nativa corresponde à guia salva " + record.title + ".",
      baseTabs.map(app => app.id)
    );
    return null;
  }

  if (!tab) {
    const TabClass = CONFIG.ui?.[tabName];
    if (typeof TabClass === "function" && TabClass.name === className) {
      try {
        tab = new TabClass();
      } catch (error) {
        console.warn(
          "[" + MODULE_ID + "] Não foi possível instanciar a aba nativa " + tabName + ".",
          error
        );
        return null;
      }
    }
  }

  if (!tab || typeof tab.renderPopout !== "function") {
    console.warn(
      "[" + MODULE_ID + "] Não foi possível localizar a aba nativa para recriar " + record.title + ".",
      { className, tabName }
    );
    return null;
  }

  try {
    const popout = tab.popout ?? sidebar?.popouts?.[tabName];
    if (isMatchingPopout(popout)) return popout;

    const app = await tab.renderPopout();
    if (!(app instanceof ApplicationV2) || app.isPopout !== true) {
      console.warn(
        "[" + MODULE_ID + "] renderPopout() não retornou um pop-out ApplicationV2 válido para " + record.title + ".",
        app
      );
      return null;
    }
    return app;
  } catch (error) {
    console.warn(
      "[" + MODULE_ID + "] Não foi possível recriar o pop-out nativo " + record.title + ".",
      error
    );
    return null;
  }
}

async function reopenKnownApplication(record) {
  if (!record) return null;

  // Ordem Paranormal 2 exposes public entry points for its singleton panels.
  // These are application windows, not document sheets, so fromUuid() cannot
  // recreate them.
  const op2Openers = {
    PainelInvestigacao: game.op2?.painelInvestigacao,
    PainelAcaoApp: game.op2?.painelAcao
  };
  const op2Opener = op2Openers[record.className];
  if (typeof op2Opener === "function") {
    try {
      const app = await op2Opener.call(game.op2);
      if (!(app instanceof ApplicationV2)) return null;
      if (!app.rendered) await app.render({ force: true });
      return app;
    } catch (error) {
      console.warn("[" + MODULE_ID + "] Não foi possível reabrir " + record.title + " pelo sistema.", error);
      return null;
    }
  }

  // Monk's Enhanced Journal owns its own persisted tab list and active tab.
  // Reopen the singleton without a document so MEJ can restore that state itself.
  // Passing record.documentUuid here would navigate MEJ to that document and can
  // overwrite the active tab that MEJ already persisted for this user.
  if (record.className === "EnhancedJournal" || record.id === "MonksEnhancedJournal") {
    const mej = game.MonksEnhancedJournal;
    if (typeof mej?.openJournalEntry !== "function") return null;
    try {
      const opened = await mej.openJournalEntry();
      if (!opened) return null;
      const app = mej.journal;
      return app instanceof ApplicationV2 ? app : null;
    } catch (error) {
      console.warn("[" + MODULE_ID + "] Não foi possível reabrir o Monk's Enhanced Journal sem alterar a guia ativa.", error);
      return null;
    }
  }

  // Foundry v14 sidebar tabs (directories, Settings, ChatLog, etc.) all
  // expose renderPopout() through AbstractSidebarTab. Recreate them through
  // their native tab controller instead of trying to construct a second
  // detached instance with guessed options.
  const sidebarPopout = await reopenSidebarTab(record);
  if (sidebarPopout) return sidebarPopout;

  return null;
}

async function reopenDocumentSheet(record) {
  if (!record || (!record.documentUuid && (!record.className || !record.title))) return null;

  try {
    let document = null;
    if (record.documentUuid && typeof fromUuid === "function") {
      document = await fromUuid(record.documentUuid);
    } else if (!record.documentUuid) {
      // Migrate layouts saved before document UUIDs were recorded. Only reopen
      // a world document when its name and sheet class identify one unique match.
      const matches = [];
      for (const collection of game.collections?.values?.() ?? []) {
        for (const candidate of collection ?? []) {
          if (candidate?.name !== record.title) continue;
          const sheet = candidate.sheet;
          if (sheet instanceof ApplicationV2 && sheet.constructor?.name === record.className) {
            matches.push(candidate);
          }
        }
      }
      if (matches.length === 1) document = matches[0];
    }

    const app = document?.sheet;
    if (!(app instanceof ApplicationV2)) return null;
    if (record.className && app.constructor?.name !== record.className) return null;
    if (record.documentUuid && getApplicationDocumentUuid(app) !== record.documentUuid) return null;
    return app;
  } catch (error) {
    console.warn(
      "[" + MODULE_ID + "] Não foi possível reabrir o documento " +
      (record.documentUuid ?? record.title) + ".",
      error
    );
    return null;
  }
}

function cloneSerializableValue(value, depth = 0) {
  if (depth > 8 || value === undefined || typeof value === "function" || typeof value === "symbol") return undefined;
  if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
  if (Array.isArray(value)) {
    return value.map(item => cloneSerializableValue(item, depth + 1)).filter(item => item !== undefined);
  }
  if (typeof value !== "object") return undefined;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const result = {};
  for (const [key, nested] of Object.entries(value)) {
    if (["document", "object", "parent", "element", "window", "children"].includes(key)) continue;
    const cloned = cloneSerializableValue(nested, depth + 1);
    if (cloned !== undefined) result[key] = cloned;
  }
  return result;
}

function getSerializableApplicationOptions(app) {
  const options = cloneSerializableValue(app?.options ?? {}) ?? {};
  delete options.id;
  return options;
}

function findSessionApplicationSource(record) {
  const apps = getOpenApplications().filter(app =>
    app instanceof ApplicationV2 && app.constructor?.name === record.className
  );
  const identity = getRecordIdentity(record);

  const matchesRecord = app =>
    applicationMatchesIdentity(app, identity) ||
    (!record.documentUuid && String(app.id) === String(record.id));

  if (record.documentUuid) {
    const documentMatches = apps.filter(app =>
      getApplicationDocumentUuid(app) === record.documentUuid
    );
    if (documentMatches.length === 1) return documentMatches[0];
    if (documentMatches.length > 1) return null;
  }

  const isTabbedOwned = app =>
    app.parent instanceof TabbedFoundryHost ||
    [...tabbedHosts].some(instance => instance._tabbedApps?.get(app.id) === app);
  const tabbedMatches = apps.filter(isTabbedOwned);
  const tabbedIdentityMatches = tabbedMatches.filter(matchesRecord);
  if (tabbedIdentityMatches.length === 1) return tabbedIdentityMatches[0];
  if (tabbedIdentityMatches.length > 1) return null;

  const identityMatches = apps.filter(app =>
    applicationMatchesIdentity(app, identity)
  );
  const tabName = record.tabName || getSidebarTabName(record);
  if (tabName) {
    // A native in-sidebar controller is not the detached application saved
    // in a Tabbed layout. Prefer the real pop-out and let renderPopout() reopen
    // it when no pop-out instance is currently available.
    const popouts = identityMatches.filter(app => app.isPopout === true);
    if (popouts.length === 1) return popouts[0];
    if (popouts.length > 1) return null;
    const nonNative = identityMatches.filter(app => !isNativeFoundryUIApplication(app));
    if (nonNative.length === 1) return nonNative[0];
    return null;
  }

  if (identityMatches.length === 1) return identityMatches[0];
  if (identityMatches.length > 1) return null;
  return apps.find(app => String(app.id) === String(record.id)) ?? null;
}

function reserveUniqueSessionMacroName(baseName) {
  const existingMacros = game.macros?.contents ??
    (typeof game.macros?.values === "function" ? [...game.macros.values()] : []);
  const existingNames = new Set(
    [...existingMacros].map(macro => String(macro?.name ?? "").trim().toLocaleLowerCase())
  );
  let candidate = String(baseName || "Tabbed Foundry - Sessão").trim();
  let suffix = 2;

  while (
    existingNames.has(candidate.toLocaleLowerCase()) ||
    reservedSessionMacroNames.has(candidate.toLocaleLowerCase())
  ) {
    candidate = String(baseName || "Tabbed Foundry - Sessão").trim() + " (" + suffix++ + ")";
  }

  reservedSessionMacroNames.add(candidate.toLocaleLowerCase());
  return candidate;
}

function buildSessionMacroCommand(snapshot, sessionName = "Sessão") {
  return [
    "// Sessão salva pelo Tabbed Foundry.",
    "(async () => {",
    "  const module = game.modules.get(" + JSON.stringify(MODULE_ID) + ");",
    "  const api = module?.api;",
    "  if (typeof api?.openSession !== \"function\") {",
    "    ui.notifications?.error(\"Tabbed Foundry não está disponível para abrir esta sessão.\");",
    "    return;",
    "  }",
    "  const snapshot = " + JSON.stringify(snapshot) + ";",
    "  await api.openSession(snapshot, " + JSON.stringify(sessionName) + ");",
    "})().catch(error => {",
    "  console.error(\"[Tabbed Foundry] Não foi possível abrir a sessão do macro.\", error);",
    "  ui.notifications?.error(\"Não foi possível recriar esta sessão do Tabbed Foundry. Consulte o console.\");",
    "});"
  ].join("\n");
}

function findApplicationById(appId) {
  const windows = ui?.windows;
  const direct = windows?.get?.(appId) ?? windows?.[appId];
  if (direct) return direct;
  return getOpenApplications().find(app => app?.id === appId) ?? null;
}

function installExternalDragSources() {
  for (const app of getOpenApplications()) installExternalApplicationDrag(app);
}

function installExternalApplicationDrag(app) {
  if (!(app instanceof ApplicationV2) || app instanceof TabbedFoundryHost ||
      isKeepNativeApplication(app) ||
      ![...tabbedHosts].some(instance => instance.rendered)) return false;
  if (!app.window?.windowId || app.parent instanceof TabbedFoundryHost) return false;
  if (app.parent && app.parent !== workspaceAnchor) return false;
  if (externalDragApplications.has(app)) return true;

  const header = app.window?.header ?? app.element?.querySelector(":scope > .window-header");
  const dragHandle = app.window?.title ?? header?.querySelector?.(".window-title, h1, h2");
  if (!header || !dragHandle) return false;

  // Use only the visible application title as a drag handle. Keeping the rest
  // of the header untouched preserves Foundry's normal window-move behaviour.
  dragHandle.draggable = true;
  dragHandle.classList.add("tabbed-foundry-external-drag-handle");
  dragHandle.addEventListener("dragstart", (event) => {
    if (app.parent instanceof TabbedFoundryHost || !app.window?.windowId) {
      event.preventDefault();
      return;
    }
    if (event.target?.closest?.("button, a, input, select, textarea, [data-action]")) {
      event.preventDefault();
      return;
    }
    const transfer = event.dataTransfer;
    if (!transfer) {
      event.preventDefault();
      return;
    }
    transfer.setData("application/x-tabbed-foundry-app", app.id);
    transfer.setData("text/plain", app.id);
    transfer.effectAllowed = "move";
  }, true);

  externalDragApplications.add(app);
  return true;
}

class TabbedFoundryHost extends HandlebarsApplication {
  static DEFAULT_OPTIONS = {
    id: "tabbed-foundry-host",
    classes: ["tabbed-foundry-host"],
    actions: {
      "create-session-macro": function (event) {
        event?.preventDefault?.();
        return this._createSessionMacro();
      }
    },
    window: {
      title: "Tabbed Foundry",
      icon: "fas fa-layer-group",
      frame: true,
      resizable: true,
      minimizable: true
    },
    position: { width: 1100, height: 760 }
  };

  static PARTS = {
    main: { template: "modules/tabbed-foundry/templates/host.hbs" }
  };

  constructor(options = {}, { persistLayout = true } = {}) {
    super(options);
    this._persistLayoutToSettings = persistLayout;
    tabbedHosts.add(this);
    installCrossRealmElementCompatibility();
    this._tabbedApps = new Map();
    this._childListeners = new Map();
    this._originalPositions = new Map();
    this._detachingApps = new Set();
    this._paneContentElements = new Map();
    this._paneSequence = 0;
    this._splitSequence = 0;
    this._layoutTree = this._createPane();
    this._activePaneId = this._layoutTree.id;
    this._contextMenuCleanup = null;
    this._dragSession = null;
    this._dragEscapeHandler = null;
    this._boundLayout = () => this._scheduleLayout();
    this._resizeObserver = null;
    this._observedView = null;
    this._layoutFrame = null;
    this._layoutFrameView = null;
    this._dividerCleanup = null;
    this._transitionQueue = Promise.resolve();
    this._detachingHostPromise = null;
    this._closingTabApplications = new Map();
    this._sessionClosing = false;
    this._hostClosePromise = null;
    this._persistQueue = Promise.resolve();
    this._pendingPersistSnapshot = null;
    this._persistTimer = null;
    this._persistWaiters = [];
    this._dragApplicationCache = new WeakMap();
    this._lastNativeSidebarTab = null;
    this._pendingRestore = null;
    this._pendingApplicationRestores = new WeakMap();
    this._restoreStarted = false;
    this._restoringLayout = false;
    this.addEventListener("close", () => {
      tabbedHosts.delete(this);
      if (tabbedHosts.size === 0) uninstallCrossRealmElementCompatibility();
      this._removeLayoutObservers();
      this._closeTabContextMenu();
      this._finishDragSession(false);
      this._stopDividerResize({ persist: false });
      if (host === this) host = null;
      this._sessionClosing = true;
    });
    this.addEventListener("position", this._boundLayout);
  }

  bringToFront() {
    if (this._sessionClosing || !this.rendered || !this.window?.windowId) return this;

    try {
      return super.bringToFront();
    } catch (error) {
      const isStaleWindowFocusError =
        error?.name === "TypeError" &&
        /reading ['"]focus['"]/i.test(String(error.message ?? ""));
      if (!isStaleWindowFocusError) throw error;

      console.debug(
        "[" + MODULE_ID + "] A janela destacada não está mais disponível para receber foco; a sessão continuará aberta.",
        error
      );
      return this;
    }
  }

  close(options = {}) {
    if (this._hostClosePromise) return this._hostClosePromise;

    // Mark the host as closing synchronously. A detach or popup created while
    // child windows are being disposed must not reuse this session.
    this._sessionClosing = true;
    if (host === this) host = null;

    this._hostClosePromise = (async () => {
      const childApplications = new Set();
      const pendingChildren = [
        ...(this._tabbedApps?.values?.() ?? []),
        ...(this.children?.values?.() ?? [])
      ];
      while (pendingChildren.length) {
        const child = pendingChildren.pop();
        if (!child || child === this || childApplications.has(child)) continue;
        childApplications.add(child);
        for (const nested of child.children?.values?.() ?? []) pendingChildren.push(nested);
      }
      const alreadyClosingIds = new Set(this._closingTabApplications.keys());
      const closeTasks = [...this._closingTabApplications.values()];

      this._removeLayoutObservers();
      this._closeTabContextMenu();
      this._finishDragSession(false);
      this._dragSession = null;
      this._stopDividerResize({ persist: false });

      // Remove per-child listeners before closing children so their close
      // events cannot recursively mutate a session that is already shutting
      // down.
      for (const listeners of this._childListeners.values()) {
        listeners.app.removeEventListener("render", listeners.onRender);
        listeners.app.removeEventListener("position", listeners.onPosition);
        listeners.app.removeEventListener("close", listeners.onClose);
      }

      for (const app of childApplications) this._clearChildPresentation(app);

      // Also clear router ownership and close any legacy ApplicationV1
      // overlays that do not live in ApplicationV2.children.
      try {
        await game[Symbol.for("tabbed-foundry.close-host-session")]?.(this);
      } catch (error) {
        console.error("[" + MODULE_ID + "] Falha ao limpar o roteamento da sessão.", error);
      }

      for (const app of childApplications) {
        if (!app || app === this || alreadyClosingIds.has(String(app.id))) continue;
        if (!app.rendered || typeof app.close !== "function") continue;
        closeTasks.push(Promise.resolve().then(() => app.close({ force: true })));
      }
      const results = await Promise.allSettled(closeTasks);
      for (const result of results) {
        if (result.status === "rejected") {
          console.warn("[" + MODULE_ID + "] Uma aplicação filha não pôde ser fechada durante o encerramento da sessão.", result.reason);
        }
      }

      // The child close lifecycle normally removes these entries. Clear any
      // leftovers as a defensive measure against stale parent references
      // after the detached window has been refreshed with F5.
      for (const [id, app] of [...(this.children?.entries?.() ?? [])]) {
        if (!app?.rendered) this.children.delete(id);
      }

      this._tabbedApps.clear();
      this._childListeners.clear();
      this._originalPositions.clear();
      this._detachingApps.clear();
      this._closingTabApplications.clear();
      this._pendingRestore = null;
      this._pendingApplicationRestores = new WeakMap();
      this._paneContentElements.clear();
      this._layoutTree = this._createPane();
      this._activePaneId = this._layoutTree.id;

      // Cancel deferred writes and wait for any already-started settings write
      // before clearing the saved layout. Otherwise an old snapshot could
      // finish after close and resurrect the session on the next F5.
      if (this._persistTimer !== null) {
        clearTimeout(this._persistTimer);
        this._persistTimer = null;
      }
      this._pendingPersistSnapshot = null;
      for (const resolve of this._persistWaiters.splice(0)) resolve();

      if (this._persistLayoutToSettings) {
        try {
          await this._persistQueue;
          await game.settings.set(MODULE_ID, SETTING_LAYOUT_STATE, null);
        } catch (error) {
          console.error("[" + MODULE_ID + "] Não foi possível limpar a sessão salva ao fechar o Tabbed Foundry.", error);
        }
      }

      return super.close(options);
    })();

    return this._hostClosePromise;
  }

  _createPane() {
    return {
      type: "pane",
      id: "tabbed-pane-" + (++this._paneSequence),
      tabs: [],
      activeId: null
    };
  }

  _getFrameButtons(options) {
    const buttons = super._getFrameButtons(options) ?? [];
    buttons.push({
      action: "create-session-macro",
      label: "Criar macro desta sessão",
      icon: "fas fa-file-code"
    });
    return buttons;
  }

  async _createSessionMacro() {
    let stage = "snapshot";
    let macroName = null;
    let MacroClass = null;
    const collection = game.macros;

    try {
      console.info("[" + MODULE_ID + "][MACRO] Iniciando criação.", {
        hostId: this.id,
        rendered: this.rendered,
        tabCount: this._tabbedApps?.size ?? null
      });

      const snapshot = this._serializeLayout();
      if (!snapshot?.apps?.length) {
        console.warn("[" + MODULE_ID + "][MACRO] Nenhuma guia foi encontrada na sessão.", {
          hostId: this.id,
          snapshotAvailable: Boolean(snapshot),
          appCount: snapshot?.apps?.length ?? 0
        });
        ui.notifications?.warn("Adicione pelo menos uma guia antes de criar um macro desta sessão.");
        return null;
      }
      console.info("[" + MODULE_ID + "][MACRO] Snapshot gerado.", {
        appCount: snapshot.apps.length,
        version: snapshot.version
      });

      stage = "macro-name";
      const activePane = this._findPane(this._layoutTree, this._activePaneId);
      const activeApp = activePane?.activeId ? this._tabbedApps.get(activePane.activeId) : null;
      const baseMacroName = "Tabbed Foundry - " + (activeApp?.title || "Sessão");
      macroName = reserveUniqueSessionMacroName(baseMacroName);
      const command = buildSessionMacroCommand(
        snapshot,
        macroName.replace(/^Tabbed Foundry - /, "")
      );

      ui.notifications?.info("Criando macro da sessão...");

      stage = "resolve-document-class";
      MacroClass = collection?.documentClass ??
        foundry.utils.getDocumentClass?.("Macro") ??
        CONFIG.Macro?.documentClass;
      console.info("[" + MODULE_ID + "][MACRO] Classe Macro resolvida.", {
        collectionAvailable: Boolean(collection),
        collectionName: collection?.constructor?.name ?? null,
        documentClassName: MacroClass?.name ?? null,
        createDocumentsAvailable: typeof MacroClass?.createDocuments === "function"
      });
      if (!MacroClass || typeof MacroClass.createDocuments !== "function") {
        throw new Error("A classe Macro ou seu método createDocuments não está disponível.");
      }

      stage = "permission-check";
      const canCreate = typeof MacroClass.canUserCreate === "function"
        ? MacroClass.canUserCreate(game.user)
        : null;
      console.info("[" + MODULE_ID + "][MACRO] Permissão de criação verificada.", {
        userId: game.user?.id ?? null,
        isGM: game.user?.isGM ?? null,
        canCreate
      });
      if (canCreate === false) {
        throw new Error("O usuário atual não tem permissão para criar documentos Macro neste mundo.");
      }

      stage = "create-document";
      const ownershipLevels = CONST.DOCUMENT_OWNERSHIP_LEVELS;
      if (!ownershipLevels || ownershipLevels.NONE === undefined || ownershipLevels.OWNER === undefined) {
        throw new Error("Os níveis de propriedade de documentos não estão disponíveis em CONST.DOCUMENT_OWNERSHIP_LEVELS.");
      }
      const ownership = {
        default: ownershipLevels.NONE,
        [game.user.id]: ownershipLevels.OWNER
      };
      console.info("[" + MODULE_ID + "][MACRO] Chamando createDocuments.", {
        macroName,
        commandLength: command.length,
        ownership
      });
      const created = await MacroClass.createDocuments([{
        name: macroName,
        type: "script",
        scope: "global",
        img: "icons/svg/book.svg",
        command,
        ownership
      }]);
      const macro = Array.isArray(created) ? created[0] : created;
      if (!macro?.id) {
        throw new Error("createDocuments não retornou um documento Macro com ID.");
      }
      console.info("[" + MODULE_ID + "][MACRO] Documento retornado pela criação.", {
        id: macro.id,
        name: macro.name ?? macroName
      });

      stage = "verify-collection";
      const savedMacro = collection?.get?.(macro.id) ??
        collection?.contents?.find?.(entry => entry?.id === macro.id) ??
        null;
      if (!savedMacro) {
        throw new Error(
          "O Macro foi retornado com ID " + macro.id +
          ", mas não foi encontrado na coleção game.macros após createDocuments."
        );
      }
      console.info("[" + MODULE_ID + "][MACRO] Documento confirmado na coleção mundial.", {
        id: savedMacro.id,
        name: savedMacro.name
      });

      reservedSessionMacroNames.delete(macroName.toLocaleLowerCase());
      ui.notifications?.info("Macro criado com sucesso: " + savedMacro.name + ".");
      return savedMacro;
    } catch (error) {
      if (macroName) reservedSessionMacroNames.delete(macroName.toLocaleLowerCase());
      console.error("[" + MODULE_ID + "][MACRO] Falha durante a criação.", {
        stage,
        error,
        errorName: error?.name ?? null,
        errorMessage: error?.message ?? String(error),
        stack: error?.stack ?? null,
        hostId: this.id,
        userId: game.user?.id ?? null,
        isGM: game.user?.isGM ?? null,
        collectionAvailable: Boolean(collection),
        collectionClass: collection?.constructor?.name ?? null,
        documentClassName: MacroClass?.name ?? null,
        createDocumentsAvailable: typeof MacroClass?.createDocuments === "function",
        canCreate: typeof MacroClass?.canUserCreate === "function"
          ? (() => {
              try { return MacroClass.canUserCreate(game.user); }
              catch (permissionError) { return "permission check threw: " + (permissionError?.message ?? permissionError); }
            })()
          : null,
        returnedCollectionSize: collection?.contents?.length ?? null
      });
      ui.notifications?.error(
        "Falha ao criar macro na etapa '" + stage + "': " +
        (error?.message || "consulte o console para detalhes.")
      );
      return null;
    }
  }

  async _prepareContext(_options) {
    return {};
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    installExternalDragSources();
    this._renderWorkspace();
    this._setupLayoutObservers();
    this._scheduleLayout();
  }

  _enqueueTransition(operation) {
    const task = this._transitionQueue.then(operation, operation);
    this._transitionQueue = task.catch(() => undefined);
    return task;
  }

  _bindPopupRoutingDocument() {
    // The popup router receives the exact host/document pair from the owner
    // after detachWindow has completed. This is more reliable than resolving
    // a host later from openDetachedWindow's windowId during Electron window
    // transitions.
    const doc = this.element?.ownerDocument ??
      this.window?.element?.ownerDocument ??
      this.window?.content?.ownerDocument ??
      null;
    game[Symbol.for("tabbed-foundry.bind-host-document")]?.(this, doc);
  }

  async ensureDetachedWindow() {
    if (!this.rendered) await this.render({ force: true });
    if (this.window?.windowId) {
      this._bindPopupRoutingDocument();
      this._setupLayoutObservers();
      this._scheduleLayout();
      return;
    }
    if (this._detachingHostPromise) return this._detachingHostPromise;

    this._detachingHostPromise = (async () => {
      if (!this.window?.windowId) await this.detachWindow({});
      this._bindPopupRoutingDocument();
      this._setupLayoutObservers();
      this._scheduleLayout();
    })();

    try {
      await this._detachingHostPromise;
    } finally {
      this._detachingHostPromise = null;
    }
  }

  adopt(app, options = {}) {
    return this._enqueueTransition(() => this._adoptApplication(app, options));
  }

  replaceClosingApplication(app) {
    if (!(app instanceof ApplicationV2) || app === this) return Promise.resolve(false);
    const appId = String(app.id);
    const previousApp = this._tabbedApps.get(appId);
    if (
      !previousApp ||
      previousApp === app ||
      previousApp.constructor !== app.constructor ||
      (previousApp._closed !== true && previousApp.rendered !== false)
    ) return Promise.resolve(false);

    return this._enqueueTransition(async () => {
      if (this._tabbedApps.get(appId) !== previousApp) return false;
      await this._replaceClosingApplication(previousApp, app);
      return true;
    });
  }

  async _adoptApplication(app, options = {}, { preserveLayout = false } = {}) {
    if (!(app instanceof ApplicationV2) || app === this) {
      throw new TypeError("Tabbed Foundry só pode agrupar instâncias ApplicationV2.");
    }
    // The main Sidebar is Foundry's structural workspace, not a detachable tab.
    // Other native UI applications may be adopted after the user explicitly
    // invokes detachWindow(); their class alone must not veto that request.
    if (app === ui?.sidebar) {
      throw new Error("A Sidebar principal do Foundry não pode ser agrupada pelo Tabbed Foundry.");
    }
    if (isKeepNativeApplication(app)) {
      throw new Error("Esta aplicação está configurada para permanecer no workspace nativo do Foundry.");
    }
    if (isInternalJournalPageApplication(app, this)) {
      throw new Error("Uma visualização interna de página de Journal deve permanecer dentro da aplicação que a contém.");
    }

    const registeredApplication = this._tabbedApps.get(app.id);
    if (registeredApplication === app && app.parent === this) {
      const pane = this._findPaneForApp(app.id);
      if (pane) this.activate(app.id, pane.id);
      return app;
    }
    if (registeredApplication && registeredApplication !== app) {
      const previousInstanceIsClosing =
        registeredApplication._closed === true ||
        registeredApplication.rendered === false;
      if (
        registeredApplication.constructor !== app.constructor ||
        !previousInstanceIsClosing
      ) {
        throw new Error("Já existe outra aplicação com o ID " + app.id + " neste workspace.");
      }
      // Some applications recreate their singleton with the same stable ID
      // when its backing document changes (for example, a tracker following
      // the newly-created Combat). Replace the instance in its existing pane
      // instead of treating it as a second tab or retaining the closing object.
      return this._replaceClosingApplication(registeredApplication, app, options);
    }
    if (registeredApplication === app && app.parent !== this) {
      // The previous parent may have been changed by Foundry or another host
      // without releasing this host's registry. Remove only the stale
      // ownership bookkeeping and keep the saved pane slot for the same ID.
      const staleListeners = this._childListeners.get(app.id);
      if (staleListeners) {
        staleListeners.app.removeEventListener("render", staleListeners.onRender);
        staleListeners.app.removeEventListener("position", staleListeners.onPosition);
        staleListeners.app.removeEventListener("close", staleListeners.onClose);
        this._childListeners.delete(app.id);
      }
      this.children?.delete?.(app.id);
      this._tabbedApps.delete(app.id);
      this._originalPositions.delete(app.id);
      this._detachingApps.delete(app.id);
    }

    await this.ensureDetachedWindow();
    if (!this._originalPositions.has(app.id) && app.position) {
      this._originalPositions.set(app.id, { ...app.position });
    }

    this._tabbedApps.set(app.id, app);
    if (!preserveLayout) this._insertIntoActivePane(app.id);
    else if (!this._findPaneForApp(app.id)) {
      const pane = this._findPane(this._layoutTree, this._activePaneId) || this._firstPane();
      if (pane) {
        pane.tabs.push(app.id);
        pane.activeId = app.id;
      }
    }

    const onRender = () => {
      this._decorateChild(app);
      this._applyOptionalIntegrations(app);
      this._scheduleLayout();
    };
    const onPosition = () => this._scheduleLayout();
    const onClose = () => {
      // A previous instance can finish closing after a replacement with the
      // same stable ID has already taken its tab. Never let that late event
      // release the replacement.
      if (this._tabbedApps.get(app.id) !== app) return;
      // Foundry may emit the close lifecycle while a child is being moved to
      // its own native window. Let the detach wrapper finish the transition;
      // releasing here would close an empty host before the new window settles.
      if (this._detachingApps.has(app.id)) return;

      this.release(app.id);
    };

    app.addEventListener("render", onRender);
    app.addEventListener("position", onPosition);
    app.addEventListener("close", onClose);
    this._childListeners.set(app.id, { app, onRender, onPosition, onClose });

    try {
      const previousParent = app.parent;
      await this.renderChild(app, options);
      game[Symbol.for("tabbed-foundry.set-application-owner")]?.(app, this);
      if (isCombatTrackerApplication(app)) ensureCombatTrackerCollectionSubscription(app);
      // renderChild establishes the new parent relationship, but clean a stale
      // entry from the previous parent's child registry defensively. This is
      // important when an explicit detach originated inside another app.
      if (
        previousParent &&
        previousParent !== this &&
        previousParent.children?.get(app.id) === app
      ) previousParent.children.delete(app.id);
      this._decorateChild(app);
      this._applyOptionalIntegrations(app);
      this._renderWorkspace();
      this._scheduleLayout();
      if (!this._restoringLayout) this.persistLayout();
      this.bringToFront();
      return app;
    } catch (error) {
      this.release(app.id);
      throw error;
    }
  }

  async _replaceClosingApplication(previousApp, app, options = {}) {
    const appId = String(app.id);
    if (
      this._tabbedApps.get(appId) !== previousApp ||
      previousApp.constructor !== app.constructor ||
      (previousApp._closed !== true && previousApp.rendered !== false)
    ) {
      throw new Error("A aplicação anterior ainda está ativa ou não corresponde à instância substituta.");
    }

    await this.ensureDetachedWindow();

    const previousPosition = this._originalPositions.get(appId) ?? previousApp.position;
    if (!this._originalPositions.has(appId) && previousPosition) {
      this._originalPositions.set(appId, { ...previousPosition });
    }

    const previousListeners = this._childListeners.get(appId);
    if (previousListeners?.app === previousApp) {
      previousApp.removeEventListener("render", previousListeners.onRender);
      previousApp.removeEventListener("position", previousListeners.onPosition);
      previousApp.removeEventListener("close", previousListeners.onClose);
      this._childListeners.delete(appId);
    }

    this._clearChildPresentation(previousApp);
    const previousAppParent = previousApp.parent;
    const replacementPreviousParent = app.parent;

    // Keep the existing ID in _layoutTree and in its pane. Only the live
    // ApplicationV2 reference changes.
    this._tabbedApps.set(appId, app);
    this._detachingApps.delete(appId);

    const onRender = () => {
      if (this._tabbedApps.get(appId) !== app) return;
      this._decorateChild(app);
      this._applyOptionalIntegrations(app);
      this._scheduleLayout();
    };
    const onPosition = () => {
      if (this._tabbedApps.get(appId) === app) this._scheduleLayout();
    };
    const onClose = () => {
      if (this._tabbedApps.get(appId) !== app) return;
      if (this._detachingApps.has(appId)) return;
      this.release(appId);
    };

    app.addEventListener("render", onRender);
    app.addEventListener("position", onPosition);
    app.addEventListener("close", onClose);
    this._childListeners.set(appId, { app, onRender, onPosition, onClose });

    try {
      await this.renderChild(app, options);
      if (app.parent !== this) {
        throw new Error("O Foundry não confirmou a substituição da aplicação no workspace Tabbed.");
      }

      if (
        previousAppParent &&
        previousAppParent.children?.get(appId) === previousApp
      ) previousAppParent.children.delete(appId);
      if (previousApp.parent === previousAppParent) previousApp.parent = null;

      if (
        replacementPreviousParent &&
        replacementPreviousParent !== this &&
        replacementPreviousParent.children?.get(appId) === app
      ) replacementPreviousParent.children.delete(appId);

      game[Symbol.for("tabbed-foundry.set-application-owner")]?.(app, this);
      if (isCombatTrackerApplication(app)) ensureCombatTrackerCollectionSubscription(app);
      if (!this._findPaneForApp(appId)) this._insertIntoActivePane(appId);
      this._decorateChild(app);
      this._applyOptionalIntegrations(app);
      this._renderWorkspace();
      this._scheduleLayout();
      if (!this._restoringLayout) this.persistLayout();
      this.bringToFront();
      return app;
    } catch (error) {
      app.removeEventListener("render", onRender);
      app.removeEventListener("position", onPosition);
      app.removeEventListener("close", onClose);
      if (this._childListeners.get(appId)?.app === app) this._childListeners.delete(appId);

      // The old object is already closing and cannot safely be resurrected.
      // Remove the stale tab rather than leave a map entry pointing to either
      // a detached replacement or a defunct application.
      if (this._tabbedApps.get(appId) === app) {
        this.release(appId, { restorePosition: false });
      }
      throw error;
    }
  }

  _cloneLayoutNode(node) {
    if (!node || typeof node !== "object") return null;
    const isValidId = value =>
      (typeof value === "string" && value.trim().length > 0) ||
      (typeof value === "number" && Number.isFinite(value));

    if (node.type === "pane") {
      if (
        !isValidId(node.id) ||
        !Array.isArray(node.tabs) ||
        node.tabs.some(id => !isValidId(id))
      ) return null;

      const tabs = node.tabs.map(String);
      const requestedActiveId = isValidId(node.activeId) ? String(node.activeId) : null;
      return {
        type: "pane",
        id: String(node.id),
        tabs,
        activeId: requestedActiveId && tabs.includes(requestedActiveId)
          ? requestedActiveId
          : (tabs[0] ?? null)
      };
    }

    if (
      node.type !== "split" ||
      !isValidId(node.id) ||
      !["horizontal", "vertical"].includes(node.direction)
    ) return null;

    const first = this._cloneLayoutNode(node.first);
    const second = this._cloneLayoutNode(node.second);
    if (!first || !second) return null;
    return {
      type: "split",
      id: String(node.id),
      direction: node.direction,
      ratio: Math.max(0.18, Math.min(0.82, Number(node.ratio) || 0.5)),
      first,
      second
    };
  }

  _collectLayoutAppIds(node = this._layoutTree, ids = []) {
    if (!node || typeof node !== "object") return ids;
    if (node.type === "pane") {
      if (Array.isArray(node.tabs)) ids.push(...node.tabs.filter(id => id != null).map(String));
    } else if (node.type === "split") {
      this._collectLayoutAppIds(node.first, ids);
      this._collectLayoutAppIds(node.second, ids);
    }
    return ids;
  }

  _replaceLayoutAppId(oldId, newId, node = this._layoutTree) {
    if (!node || oldId === newId) return;
    if (node.type === "pane") {
      node.tabs = node.tabs.map(id => id === oldId ? newId : id);
      if (node.activeId === oldId) node.activeId = newId;
      return;
    }
    this._replaceLayoutAppId(oldId, newId, node.first);
    this._replaceLayoutAppId(oldId, newId, node.second);
  }

  _removeLayoutAppId(appId, node = this._layoutTree) {
    if (!node) return false;
    if (node.type === "pane") {
      const previousLength = node.tabs.length;
      node.tabs = node.tabs.filter(id => id !== appId);
      if (node.activeId === appId) node.activeId = node.tabs[0] ?? null;
      return node.tabs.length !== previousLength;
    }
    const firstRemoved = this._removeLayoutAppId(appId, node.first);
    const secondRemoved = this._removeLayoutAppId(appId, node.second);
    return firstRemoved || secondRemoved;
  }

  _serializeLayout() {
    const tree = this._cloneLayoutNode(this._layoutTree);
    if (!tree) return null;
    const records = new Map();
    for (const app of this._tabbedApps.values()) {
      if (isInternalJournalPageApplication(app, this)) {
        this._removeLayoutAppId(String(app.id), tree);
        continue;
      }
      records.set(String(app.id), {
        id: String(app.id),
        className: app.constructor?.name ?? "",
        configId: app.options?.id == null ? null : String(app.options.id),
        title: app.title ?? "",
        documentUuid: getApplicationDocumentUuid(app),
        identity: getApplicationIdentity(app),
        options: getSerializableApplicationOptions(app),
        tabName: typeof app.tabName === "string" ? app.tabName : null,
        tabGroups: cloneSerializableValue(app.tabGroups) ?? null,
        embeddedJournalPage: isMEJEmbeddedJournalPage(app)
      });
    }
    for (const record of this._pendingRestore?.apps ?? []) {
      if (isInternalJournalPageRecord(record)) {
        this._removeLayoutAppId(String(record.id), tree);
        continue;
      }
      if (!records.has(record.id)) records.set(record.id, record);
    }
    return {
      version: 1,
      tree,
      activePaneId: this._activePaneId,
      apps: [...records.values()]
    };
  }

  persistLayout({ flush = false } = {}) {
    if (this._sessionClosing || !this._persistLayoutToSettings || this._restoringLayout) return this._persistQueue;

    // Defer serialization as well as the settings write. Previously each
    // close/activation serialized every open application's options and
    // identity synchronously, even though the resulting settings writes were
    // coalesced. A burst of layout changes now produces one snapshot.
    const completion = new Promise(resolve => this._persistWaiters.push(resolve));

    if (this._persistTimer !== null) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }

    if (flush) {
      try {
        this._pendingPersistSnapshot = this._serializeLayout();
      } catch (error) {
        console.error("[" + MODULE_ID + "] Não foi possível preparar a organização das guias para salvar.", error);
        this._pendingPersistSnapshot = null;
      }
      return this._flushPendingLayout();
    }

    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      try {
        this._pendingPersistSnapshot = this._serializeLayout();
      } catch (error) {
        console.error("[" + MODULE_ID + "] Não foi possível preparar a organização das guias para salvar.", error);
        this._pendingPersistSnapshot = null;
      }
      this._flushPendingLayout();
    }, 100);

    return completion;
  }

  _flushPendingLayout() {
    if (this._persistTimer !== null) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }

    const snapshot = this._pendingPersistSnapshot;
    this._pendingPersistSnapshot = null;
    const waiters = this._persistWaiters.splice(0);
    if (!snapshot) {
      for (const resolve of waiters) resolve();
      return this._persistQueue;
    }

    this._persistQueue = this._persistQueue
      .then(() => game.settings.set(MODULE_ID, SETTING_LAYOUT_STATE, snapshot))
      .catch(error => {
        console.error("[" + MODULE_ID + "] Não foi possível salvar a organização das guias.", error);
      })
      .then(() => {
        for (const resolve of waiters) resolve();
      });
    return this._persistQueue;
  }

  _findRestorableApplication(record) {
    const apps = getOpenApplications().filter(app =>
      app instanceof ApplicationV2 &&
      app !== this &&
      (!isNativeFoundryUIApplication(app) || app.isPopout === true)
    );
    const isDirectoryPopout = ["ActorDirectory", "PlaylistDirectory"].includes(record.className);
    const savedSidebarTabName = record.identity?.uniqueId;
    const isRegisteredSidebarPopout =
      typeof savedSidebarTabName === "string" &&
      CONFIG.ui?.[savedSidebarTabName]?.name === record.className;
    const candidates = (isDirectoryPopout || isRegisteredSidebarPopout)
      ? apps.filter(app => app.isPopout === true)
      : apps;
    const exact = candidates.find(app => String(app.id) === record.id);
    if (exact) return exact;

    const identity = getRecordIdentity(record);
    const identityMatches = candidates.filter(app => applicationMatchesIdentity(app, identity));
    if (identityMatches.length === 1) return identityMatches[0];
    if (identityMatches.length > 1) return null;

    const matches = candidates.filter(app =>
      app.constructor?.name === record.className &&
      (record.configId == null || String(app.options?.id ?? "") === record.configId)
    );
    return matches.length === 1 ? matches[0] : null;
  }

  async restorePersistedLayout(snapshot = undefined) {
    if (this._restoreStarted) return;
    this._restoreStarted = true;
    if (snapshot === undefined) {
      try {
        snapshot = game.settings.get(MODULE_ID, SETTING_LAYOUT_STATE);
      } catch (error) {
        console.warn("[" + MODULE_ID + "] Não foi possível ler a organização salva.", error);
        return;
      }
    }
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.apps)) return;

    let tree = this._cloneLayoutNode(snapshot.tree);
    if (!tree) {
      console.warn(
        "[" + MODULE_ID + "] A organização salva contém uma árvore inválida. As aplicações serão recuperadas em um único painel.",
        snapshot.tree
      );
      tree = this._createPane();
    }
    this._restoringLayout = true;
    this._layoutTree = tree;
    this._activePaneId = snapshot.activePaneId || this._firstPane()?.id || tree.id;
    this._paneSequence = Math.max(this._paneSequence, ...this._collectLayoutIds(tree, "tabbed-pane-"));
    this._splitSequence = Math.max(this._splitSequence, ...this._collectLayoutIds(tree, "tabbed-split-"));
    const savedRecords = snapshot.apps.filter(record => record && record.id).map(record => ({
      id: String(record.id),
      className: String(record.className ?? ""),
      configId: record.configId == null ? null : String(record.configId),
      title: String(record.title ?? ""),
      documentUuid: record.documentUuid == null ? null : String(record.documentUuid),
      identity: getRecordIdentity(record),
      options: cloneSerializableValue(record.options ?? {}) ?? {},
      tabName: record.tabName == null ? null : String(record.tabName),
      tabGroups: cloneSerializableValue(record.tabGroups) ?? null,
      embeddedJournalPage: record.embeddedJournalPage === true
    }));
    const inlinePageRecords = savedRecords.filter(record =>
      isInternalJournalPageRecord(record)
    );
    for (const record of inlinePageRecords) this._removeLayoutAppId(record.id, tree);
    this._pendingRestore = {
      apps: savedRecords.filter(record =>
        !isInternalJournalPageRecord(record)
      )
    };
    this._renderWorkspace();
    for (const record of [...(this._pendingRestore?.apps ?? [])]) {
      // A corrupted older layout may contain the native Foundry UI itself.
      // Discard that stale record instead of restoring the workspace into Tabbed.
      if (isNativeFoundryUIRecord(record) || isKeepNativeApplicationRecord(record)) {
        this._removeLayoutAppId(record.id);
        this._pendingRestore.apps = this._pendingRestore.apps.filter(item => item !== record);
        continue;
      }

      let app = this._findRestorableApplication(record);
      if (!app) app = await reopenKnownApplication(record);
      if (!app) app = await reopenDocumentSheet(record);

      if (!app) {
        console.warn(
          "[" + MODULE_ID + "] Não foi possível localizar nem recriar a aplicação salva " + record.title + ".",
          {
            savedId: record.id,
            savedClass: record.className,
            savedIdentity: getRecordIdentity(record),
            availableApplications: getOpenApplications()
              .filter(candidate => candidate instanceof ApplicationV2)
              .map(candidate => ({
                id: String(candidate.id),
                className: candidate.constructor?.name ?? "",
                tabName: candidate.tabName ?? null,
                isPopout: candidate.isPopout ?? null
              }))
          }
        );
        continue;
      }

      if (!this._tabbedApps.has(app.id)) {
        const restored = await this.restorePendingApplication(app);
        if (!restored) {
          console.warn(
            "[" + MODULE_ID + "] A aplicação " + record.title +
            " foi reaberta, mas não pôde ser associada à aba salva.",
            {
              savedId: record.id,
              restoredId: app.id,
              savedClass: record.className,
              restoredClass: app.constructor?.name,
              parentId: app.parent?.id ?? null,
              workspaceId: workspaceAnchor?.id ?? null,
              restoredIdentity: getApplicationIdentity(app)
            }
          );
        }
      }
    }
    this._restoringLayout = false;
    if (!this._pendingRestore || this._pendingRestore.apps.length === 0) {
      this._pendingRestore = null;
      await this.persistLayout();
    }
    this._renderWorkspace();
  }

  async applySessionSnapshot(snapshot) {
    if (
      !snapshot ||
      snapshot.version !== 1 ||
      !Array.isArray(snapshot.apps) ||
      snapshot.apps.length === 0
    ) {
      throw new TypeError("O macro não contém uma organização válida do Tabbed Foundry.");
    }

    let requestedTree = this._cloneLayoutNode(snapshot.tree);
    if (!requestedTree) {
      console.warn(
        "[" + MODULE_ID + "] A sessão do macro contém uma árvore de painéis inválida. As aplicações serão abertas em um único painel.",
        snapshot.tree
      );
      requestedTree = this._createPane();
      requestedTree.tabs = snapshot.apps
        .filter(record => record && record.id != null)
        .map(record => String(record.id));
      requestedTree.activeId = requestedTree.tabs[0] ?? null;
    }

    let records = snapshot.apps.filter(record => record && record.id).map(record => ({
      id: String(record.id),
      className: String(record.className ?? ""),
      configId: record.configId == null ? null : String(record.configId),
      title: String(record.title ?? ""),
      documentUuid: record.documentUuid == null ? null : String(record.documentUuid),
      identity: getRecordIdentity(record),
      options: cloneSerializableValue(record.options ?? {}) ?? {},
      tabName: record.tabName == null ? null : String(record.tabName),
      tabGroups: cloneSerializableValue(record.tabGroups) ?? null,
      embeddedJournalPage: record.embeddedJournalPage === true
    }));
    const excludedRecords = records.filter(record =>
      isKeepNativeApplicationRecord(record) ||
      isInternalJournalPageRecord(record)
    );
    for (const record of excludedRecords) this._removeLayoutAppId(record.id, requestedTree);
    if (excludedRecords.length) {
      const excludedIds = new Set(excludedRecords.map(record => record.id));
      records = records.filter(record => !excludedIds.has(record.id));
    }
    const recordIds = new Set(records.map(record => record.id));
    const layoutIds = this._collectLayoutAppIds(requestedTree);
    const uniqueLayoutIds = new Set(layoutIds);
    if (
      recordIds.size !== records.length ||
      uniqueLayoutIds.size !== layoutIds.length ||
      layoutIds.length !== records.length ||
      [...recordIds].some(id => !uniqueLayoutIds.has(id))
    ) {
      throw new TypeError("As guias e os painéis do macro não correspondem entre si.");
    }

    await this.ensureDetachedWindow();
    return this._enqueueTransition(async () => {
      // Resolve every page before changing the current workspace. A saved
      // preset stores identities and layout, never serialized application objects.
      const resolved = [];
      const seenApplications = new Set();
      for (const record of records) {
        let app = findSessionApplicationSource(record);
        if (!app) app = await reopenKnownApplication(record);
        if (!app) app = await reopenDocumentSheet(record);
        if (!(app instanceof ApplicationV2) || app === ui?.sidebar) {
          throw new Error("Não foi possível localizar ou reabrir a aplicação salva: " + (record.title || record.className));
        }
        if (seenApplications.has(app)) {
          throw new Error("O macro aponta duas guias para a mesma instância de aplicação: " + (record.title || record.className));
        }
        seenApplications.add(app);
        resolved.push({ record, app });
      }

      const mejOwner =
        resolved.find(({ app }) => isMonksEnhancedJournalApplication(app))?.app ??
        [...this._tabbedApps.values()].find(isMonksEnhancedJournalApplication) ??
        null;

      const previousTree = this._cloneLayoutNode(this._layoutTree);
      const previousActivePaneId = this._activePaneId;
      const previousApps = [...this._tabbedApps.values()];
      const previousPositions = new Map(this._originalPositions);
      const previousParents = new Map([
        ...previousApps.map(app => [app, app.parent]),
        ...resolved.map(({ app }) => [app, app.parent])
      ]);
      const previousHostLayouts = new Map();
      for (const parent of previousParents.values()) {
        if (parent instanceof TabbedFoundryHost && parent !== this && !previousHostLayouts.has(parent)) {
          previousHostLayouts.set(parent, {
            tree: parent._cloneLayoutNode(parent._layoutTree),
            activePaneId: parent._activePaneId,
            positions: new Map(parent._originalPositions)
          });
        }
      }

      const desiredApplications = new Set(resolved.map(entry => entry.app));
      const transferredFromHosts = new Set();
      const oldRestoringState = this._restoringLayout;
      this._restoringLayout = true;

      try {
        // Pages that are not part of the selected preset return to Foundry's
        // normal workspace; they are not closed or left orphaned in the host.
        for (const app of previousApps) {
          if (desiredApplications.has(app)) continue;

          const pageDocument = app.document ?? app.object;
          const isMEJOwnedPage = isMEJOwnedJournalPage(app, this);
          const isInternalJournalView = isInternalJournalPageApplication(app, this);

          if (isInternalJournalView) {
            // A page that was previously captured as its own Tabbed tab must
            // return to the MEJ owner, not to Foundry's main workspace.
            // Re-open it through MEJ before releasing the stale application
            // wrapper, and do not restore a separate window position.
            if (isMEJOwnedPage && pageDocument && mejOwner?.open) {
              const navigationResult = await mejOwner.open(pageDocument);
              if (navigationResult === false) {
                throw new Error("O Monk's Enhanced Journal recusou a página que deveria ser restaurada internamente.");
              }
            }
            this.release(app.id, { restorePosition: false, closeWhenEmpty: false });
            // release() removes the Tabbed tab/ownership styling but leaves
            // child lifecycle cleanup to ApplicationV2.close(). Close this
            // obsolete standalone page wrapper after MEJ has taken ownership
            // so it cannot remain as an orphaned child of the Tabbed host.
            if (app.rendered && typeof app.close === "function") {
              await app.close({ force: true });
            }
            continue;
          }

          if (app.parent === this) await attachApplicationToMainWorkspace(app);
          this.release(app.id, { restorePosition: true, closeWhenEmpty: false });
        }

        const mappedTree = requestedTree;
        for (const { record, app } of resolved) {
          if (record.id !== String(app.id)) {
            this._replaceLayoutAppId(record.id, String(app.id), mappedTree);
          }
        }
        this._layoutTree = mappedTree;
        this._activePaneId = snapshot.activePaneId || this._firstPane()?.id || mappedTree.id;
        this._paneSequence = Math.max(this._paneSequence, ...this._collectLayoutIds(mappedTree, "tabbed-pane-"));
        this._splitSequence = Math.max(this._splitSequence, ...this._collectLayoutIds(mappedTree, "tabbed-split-"));

        for (const { record, app } of resolved) {
          if (app.parent instanceof TabbedFoundryHost && app.parent !== this) {
            const sourceHost = app.parent;
            await sourceHost._enqueueTransition(() => {
              if (sourceHost._tabbedApps?.get(app.id) === app) {
                sourceHost.release(app.id, { restorePosition: false, closeWhenEmpty: false });
              }
            });
            transferredFromHosts.add(sourceHost);
          }

          if (this._tabbedApps.get(app.id) !== app || app.parent !== this) {
            await this._adoptApplication(app, {}, { preserveLayout: true });
          }

          for (const [group, tab] of Object.entries(record.tabGroups ?? {})) {
            if (typeof tab !== "string" || !tab || typeof app.changeTab !== "function") continue;
            try {
              app.changeTab(tab, group, { force: true });
            } catch (error) {
              console.warn(
                "[" + MODULE_ID + "] Não foi possível restaurar a guia interna '" + tab +
                "' do grupo '" + group + "' em " + record.title + ".",
                error
              );
            }
          }
        }

        // _adoptApplication may activate each reused tab as it is attached.
        // Reapply the saved tree afterward so every pane's selected tab matches
        // the preset exactly.
        this._layoutTree = mappedTree;
        this._activePaneId = snapshot.activePaneId || this._firstPane()?.id || mappedTree.id;
        this._pendingRestore = null;
        this._renderWorkspace();
        this._scheduleLayout();
        this.bringToFront();

        for (const sourceHost of transferredFromHosts) {
          if (
            sourceHost.rendered &&
            sourceHost._tabbedApps?.size === 0 &&
            sourceHost.children?.size === 0
          ) {
            try {
              await sourceHost.close();
            } catch (error) {
              console.warn("[" + MODULE_ID + "] Não foi possível fechar um host antigo que ficou vazio após a transferência.", error);
            }
          }
        }

        return this;
      } catch (error) {
        // Best-effort rollback keeps the previous workspace usable if a
        // third-party renderChild lifecycle rejects a transfer.
        this._layoutTree = previousTree ?? this._createPane();
        this._activePaneId = previousActivePaneId || this._firstPane()?.id;
        this._originalPositions = new Map(previousPositions);

        for (const app of previousApps) {
          if (this._tabbedApps.get(app.id) === app) continue;
          try {
            const parent = previousParents.get(app) ?? ui?.sidebar ?? workspaceAnchor;
            if (parent instanceof TabbedFoundryHost) {
              const saved = previousHostLayouts.get(parent);
              if (saved) {
                parent._layoutTree = saved.tree ?? parent._createPane();
                parent._activePaneId = saved.activePaneId;
                parent._originalPositions = new Map(saved.positions);
              }
              await parent._adoptApplication(app, {}, { preserveLayout: true });
              if (saved) {
                parent._layoutTree = saved.tree ?? parent._layoutTree;
                parent._activePaneId = saved.activePaneId;
              }
            } else if (parent && typeof parent.renderChild === "function") {
              await parent.renderChild(app);
            } else {
              await attachApplicationToMainWorkspace(app);
            }
          } catch (rollbackError) {
            console.error("[" + MODULE_ID + "] Falha ao devolver uma aplicação à sua origem durante a reversão do macro.", rollbackError);
          }
        }

        for (const { app } of resolved) {
          const parent = previousParents.get(app);
          if (parent !== this && app.parent !== parent) {
            try {
              const currentParent = app.parent;
              if (
                currentParent instanceof TabbedFoundryHost &&
                currentParent !== this &&
                currentParent._tabbedApps?.get(app.id) === app
              ) {
                currentParent.release(app.id, { restorePosition: false, closeWhenEmpty: false });
              }
              if (this._tabbedApps.get(app.id) === app) {
                this.release(app.id, { restorePosition: false, closeWhenEmpty: false });
              }
              if (parent instanceof TabbedFoundryHost && parent.rendered) {
                const saved = previousHostLayouts.get(parent);
                if (saved) {
                  parent._layoutTree = saved.tree ?? parent._createPane();
                  parent._activePaneId = saved.activePaneId;
                  parent._originalPositions = new Map(saved.positions);
                }
                await parent._adoptApplication(app, {}, { preserveLayout: true });
                if (saved) {
                  parent._layoutTree = saved.tree ?? parent._layoutTree;
                  parent._activePaneId = saved.activePaneId;
                }
              } else if (parent && typeof parent.renderChild === "function") {
                await parent.renderChild(app);
              } else {
                await attachApplicationToMainWorkspace(app);
              }
            } catch (rollbackError) {
              console.error("[" + MODULE_ID + "] Falha ao reverter a transferência de uma guia do macro.", rollbackError);
            }
          }
        }

        this._renderWorkspace();
        throw error;
      } finally {
        this._restoringLayout = oldRestoringState;
        if (!oldRestoringState) await this.persistLayout({ flush: true });
      }
    });
  }

  _collectLayoutIds(node, prefix, ids = []) {
    if (!node) return ids;
    if (String(node.id).startsWith(prefix)) {
      const number = Number(String(node.id).slice(prefix.length));
      if (Number.isFinite(number)) ids.push(number);
    }
    if (node.type === "split") {
      this._collectLayoutIds(node.first, prefix, ids);
      this._collectLayoutIds(node.second, prefix, ids);
    }
    return ids;
  }

  async restorePendingApplication(app) {
    const existingRestore = this._pendingApplicationRestores.get(app);
    if (existingRestore) return existingRestore;

    const task = this._restorePendingApplication(app);
    this._pendingApplicationRestores.set(app, task);
    try {
      return await task;
    } finally {
      this._pendingApplicationRestores.delete(app);
    }
  }

  async _restorePendingApplication(app) {
    const pending = this._pendingRestore;
    if (!pending || !(app instanceof ApplicationV2) || app === this) return false;

    if (isInternalJournalPageApplication(app, this)) {
      const documentUuid = getApplicationDocumentUuid(app);
      const obsoleteRecords = pending.apps.filter(record =>
        String(record.id) === String(app.id) ||
        (documentUuid && record.documentUuid === documentUuid)
      );
      for (const record of obsoleteRecords) this._removeLayoutAppId(record.id);
      if (obsoleteRecords.length) {
        const obsoleteSet = new Set(obsoleteRecords);
        pending.apps = pending.apps.filter(record => !obsoleteSet.has(record));
        this._renderWorkspace();
        if (pending.apps.length === 0) {
          this._pendingRestore = null;
          this._restoringLayout = false;
          await this.persistLayout();
        }
      }
      return false;
    }

    // Registered native HUDs/windows never become Tabbed children. If an
    // earlier layout snapshot contained one, discard that stale record so its
    // empty tab does not survive after the application renders natively.
    if (isKeepNativeApplication(app)) {
      const obsoleteRecords = pending.apps.filter(item =>
        item.className === app.constructor?.name &&
        (
          String(item.id) === String(app.id) ||
          (item.configId != null && String(item.configId) === String(app.options?.id ?? ""))
        )
      );
      for (const obsoleteRecord of obsoleteRecords) this._removeLayoutAppId(obsoleteRecord.id);
      if (obsoleteRecords.length) {
        const obsoleteSet = new Set(obsoleteRecords);
        pending.apps = pending.apps.filter(item => !obsoleteSet.has(item));
        this._renderWorkspace();
        if (pending.apps.length === 0) {
          this._pendingRestore = null;
          this._restoringLayout = false;
          await this.persistLayout();
        }
      }
      return false;
    }

    // The root Sidebar and native in-sidebar controllers are structural UI.
    // Detached native pop-outs remain eligible for identity-based restoration.
    let record = null;
    if (isNativeFoundryUIApplication(app) && app.isPopout !== true) return false;
    const identityMatches = record ? [] : pending.apps.filter(item =>
      applicationMatchesIdentity(app, getRecordIdentity(item))
    );
    if (!record) record = identityMatches.length === 1 ? identityMatches[0] : null;
    if (!record && identityMatches.length > 1) return false;

    const documentUuid = getApplicationDocumentUuid(app);
    if (!record && documentUuid) {
      record = pending.apps.find(item => item.documentUuid === documentUuid);
    }
    if (!record) record = pending.apps.find(item => String(app.id) === item.id);
    if (!record && ["ActorDirectory", "PlaylistDirectory"].includes(app.constructor?.name)) {
      const directoryMatches = pending.apps.filter(item => item.className === app.constructor.name);
      if (directoryMatches.length === 1) record = directoryMatches[0];
    }
    if (!record) {
      const matches = pending.apps.filter(item =>
        app.constructor?.name === item.className &&
        item.configId != null &&
        String(app.options?.id ?? "") === item.configId
      );
      if (matches.length === 1) record = matches[0];
      else if (matches.length === 0) {
        const titleMatches = pending.apps.filter(item =>
          item.configId == null &&
          app.constructor?.name === item.className &&
          item.title === (app.title ?? "")
        );
        if (titleMatches.length === 1) record = titleMatches[0];
      }
    }
    if (!record || this._tabbedApps.has(app.id)) return false;
    if (app.parent && app.parent !== workspaceAnchor) return false;

    const oldId = record.id;
    if (oldId !== String(app.id)) {
      this._replaceLayoutAppId(oldId, String(app.id));
      record.id = String(app.id);
    }
    try {
      await this._adoptApplication(app, {}, { preserveLayout: true });
      const savedTabGroups = record.tabGroups ?? app._tabbedRestoredTabGroups ?? {};
      for (const [group, tab] of Object.entries(savedTabGroups)) {
        if (typeof tab !== "string" || !tab || typeof app.changeTab !== "function") continue;
        try {
          app.changeTab(tab, group, { force: true });
        } catch (error) {
          console.warn(
            "[" + MODULE_ID + "] Não foi possível restaurar a guia interna '" + tab +
            "' do grupo '" + group + "' em " + record.title + ".",
            error
          );
        }
      }
      delete app._tabbedRestoredTabGroups;
      pending.apps = pending.apps.filter(item => item !== record);
      this._renderWorkspace();
      if (pending.apps.length === 0) {
        this._pendingRestore = null;
        this._restoringLayout = false;
        await this.persistLayout();
      }
      return true;
    } catch (error) {
      console.warn("[" + MODULE_ID + "] Não foi possível restaurar a guia " + record.title + ".", error);
      return false;
    }
  }

  _findPane(node, paneId) {
    if (!node) return null;
    if (node.type === "pane") return node.id === paneId ? node : null;
    return this._findPane(node.first, paneId) || this._findPane(node.second, paneId);
  }

  _findPaneForApp(appId, node = this._layoutTree) {
    if (!node) return null;
    if (node.type === "pane") return node.tabs.includes(appId) ? node : null;
    return this._findPaneForApp(appId, node.first) || this._findPaneForApp(appId, node.second);
  }

  _firstPane(node = this._layoutTree) {
    if (!node) return null;
    if (node.type === "pane") return node;
    return this._firstPane(node.first) || this._firstPane(node.second);
  }

  _forEachPane(node, callback) {
    if (!node) return;
    if (node.type === "pane") {
      callback(node);
      return;
    }
    this._forEachPane(node.first, callback);
    this._forEachPane(node.second, callback);
  }

  _replacePane(node, paneId, replacement) {
    if (!node) return null;
    if (node.type === "pane") return node.id === paneId ? replacement : node;
    node.first = this._replacePane(node.first, paneId, replacement);
    node.second = this._replacePane(node.second, paneId, replacement);
    return node;
  }

  _removeFromLayout(appId, keepEmptyPaneId = null) {
    const clean = (node) => {
      if (!node) return null;
      if (node.type === "pane") {
        node.tabs = node.tabs.filter((id) => id !== appId);
        if (node.activeId === appId) node.activeId = node.tabs[0] ?? null;
        if (node.tabs.length === 0 && node.id !== keepEmptyPaneId) return null;
        return node;
      }
      node.first = clean(node.first);
      node.second = clean(node.second);
      if (!node.first) return node.second;
      if (!node.second) return node.first;
      return node;
    };

    this._layoutTree = clean(this._layoutTree) || this._createPane();
    if (!this._findPane(this._layoutTree, this._activePaneId)) {
      this._activePaneId = this._firstPane()?.id ?? this._layoutTree.id;
    }
  }

  _insertIntoActivePane(appId) {
    let pane = this._findPane(this._layoutTree, this._activePaneId);
    if (!pane) {
      pane = this._firstPane();
      this._activePaneId = pane?.id ?? null;
    }
    if (!pane) {
      this._layoutTree = this._createPane();
      pane = this._layoutTree;
      this._activePaneId = pane.id;
    }
    if (!pane.tabs.includes(appId)) pane.tabs.push(appId);
    pane.activeId = appId;
  }

  _decorateChild(app) {
    const element = app?.element;
    if (!element) return;
    if (this._detachingApps.has(app.id)) {
      this._clearChildPresentation(app);
      return;
    }
    const pane = this._findPaneForApp(app.id);
    const active = !!pane && pane.activeId === app.id;
    element.classList.add("tabbed-foundry-child");
    element.hidden = !active;
    element.setAttribute("aria-hidden", String(!active));
  }

  _syncChildElements() {
    for (const app of this._tabbedApps.values()) this._decorateChild(app);
    this._scheduleLayout();
  }

  _syncNativeSidebarTabActivation() {
    const pane = this._findPane(this._layoutTree, this._activePaneId) || this._firstPane();
    const app = this._tabbedApps.get(pane?.activeId);

    if (!isNativeSidebarTabApplication(app) || typeof app.activate !== "function") {
      this._lastNativeSidebarTab = null;
      return false;
    }

    // A native sidebar tab uses its own activation lifecycle to subscribe to
    // directory updates and refresh its visible data. Tabbed has a separate
    // tab strip, so selecting the child here must also activate the matching
    // Foundry sidebar tab. The public method synchronizes that state without
    // moving focus away from the detached Tabbed window.
    let activeInSidebar;
    try {
      activeInSidebar = app.active;
    } catch (_error) {
      activeInSidebar = undefined;
    }
    if (this._lastNativeSidebarTab === app && activeInSidebar !== false) return false;

    this._lastNativeSidebarTab = app;
    try {
      app.activate();
      return true;
    } catch (error) {
      this._lastNativeSidebarTab = null;
      console.warn(
        "[" + MODULE_ID + "] Não foi possível sincronizar a ativação da aba nativa do Foundry.",
        { application: app.constructor?.name ?? "Unknown", id: app.id, error }
      );
      return false;
    }
  }

  _setupLayoutObservers() {
    const element = this.element;
    const view = element?.ownerDocument?.defaultView;
    const content = element?.querySelector(":scope > .window-content") ?? element?.querySelector(".window-content");
    if (!view || !content) return;

    this.window?.header?.style.setProperty("pointer-events", "auto", "important");
    this.window?.resize?.style.setProperty("pointer-events", "auto", "important");
    content.style.setProperty("pointer-events", "none", "important");

    if (this._observedView !== view) {
      this._removeLayoutObservers();
      this._observedView = view;
      view.addEventListener("resize", this._boundLayout);
    }

    if (!this._resizeObserver && typeof view.ResizeObserver === "function") {
      this._resizeObserver = new view.ResizeObserver(this._boundLayout);
      this._resizeObserver.observe(content);
    }
    // Observe only the host content. Child dimensions are outputs of this
    // layout engine; observing them creates a feedback loop during resize.
  }

  _removeLayoutObservers() {
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;
    this._observedView?.removeEventListener("resize", this._boundLayout);
    this._observedView = null;
    if (this._layoutFrame !== null) {
      this._layoutFrameView?.cancelAnimationFrame?.(this._layoutFrame);
    }
    this._layoutFrame = null;
    this._layoutFrameView = null;
  }

  _scheduleLayout() {
    const view = this.element?.ownerDocument?.defaultView;
    if (!view) {
      this._layoutChildren();
      return;
    }
    if (this._layoutFrame !== null && this._layoutFrameView === view) return;
    if (this._layoutFrame !== null) {
      this._layoutFrameView?.cancelAnimationFrame?.(this._layoutFrame);
      this._layoutFrame = null;
      this._layoutFrameView = null;
    }
    this._layoutFrameView = view;
    this._layoutFrame = view.requestAnimationFrame(() => {
      this._layoutFrame = null;
      this._layoutFrameView = null;
      this._layoutChildren();
    });
  }

  _layoutChildren() {
    const root = this.element;
    if (!root) return;

    // Read every pane's geometry before writing styles to any child. Mixing
    // getBoundingClientRect() calls with style updates across panes can force
    // the browser to synchronously recalculate layout more than once.
    const paneLayouts = [];
    this._forEachPane(this._layoutTree, (pane) => {
      const content = this._paneContentElements.get(pane.id);
      if (!content) return;
      paneLayouts.push({
        pane,
        bounds: content.getBoundingClientRect()
      });
    });

    // Geometry reads are complete; apply the measured bounds in a write phase.
    for (const { pane, bounds } of paneLayouts) {
      for (const appId of pane.tabs) {
        if (this._detachingApps.has(appId)) continue;
        const app = this._tabbedApps.get(appId);
        const child = app?.element;
        if (!child) continue;

        if (!child.classList.contains("tabbed-foundry-child")) {
          child.classList.add("tabbed-foundry-child");
        }

        const hidden = pane.activeId !== appId;
        if (child.hidden !== hidden) child.hidden = hidden;
        const ariaHidden = String(hidden);
        if (child.getAttribute("aria-hidden") !== ariaHidden) {
          child.setAttribute("aria-hidden", ariaHidden);
        }

        // ResizeObserver can schedule layout passes even when the resulting
        // geometry is unchanged. Avoid invalidating styles with identical
        // inline writes, while still checking the live bounds on every pass.
        setImportantStyleIfChanged(child.style, "position", "fixed");
        setImportantStyleIfChanged(child.style, "left", bounds.left + "px");
        setImportantStyleIfChanged(child.style, "top", bounds.top + "px");
        setImportantStyleIfChanged(child.style, "width", bounds.width + "px");
        setImportantStyleIfChanged(child.style, "height", bounds.height + "px");
        setImportantStyleIfChanged(child.style, "z-index", "99999");
      }
    }
  }

  _renderWorkspace({ immediateLayout = false } = {}) {
    this._syncNativeSidebarTabActivation();
    const workspace = this.element?.querySelector?.("[data-tabbed-workspace]");
    if (!workspace) return;

    let recoveredLayout = false;
    if (!this._cloneLayoutNode(this._layoutTree)) {
      const appIds = [...new Set([
        ...this._tabbedApps.keys(),
        ...(this._pendingRestore?.apps ?? [])
          .map(record => record?.id)
          .filter(id => id != null)
          .map(String)
      ])];
      const fallbackPane = this._createPane();
      fallbackPane.tabs = appIds;
      fallbackPane.activeId = appIds.find(id => this._tabbedApps.has(id)) ?? appIds[0] ?? null;
      this._layoutTree = fallbackPane;
      this._activePaneId = fallbackPane.id;
      recoveredLayout = true;
      console.warn(
        "[" + MODULE_ID + "] A árvore de painéis em memória estava inválida. O workspace foi recuperado em um único painel.",
        { applications: appIds }
      );
    } else if (!this._findPane(this._layoutTree, this._activePaneId)) {
      this._activePaneId = this._firstPane()?.id ?? this._layoutTree.id;
    }

    workspace.replaceChildren();
    this._paneContentElements.clear();
    this._renderLayoutNode(this._layoutTree, workspace);
    if (immediateLayout) this._layoutChildren();
    else this._scheduleLayout();
    if (recoveredLayout && !this._restoringLayout) this.persistLayout();
  }

  _renderLayoutNode(node, parentElement) {
    const doc = parentElement.ownerDocument;
    if (
      !node ||
      typeof node !== "object" ||
      (node.type !== "pane" && (node.type !== "split" || !node.first || !node.second))
    ) {
      const fallback = doc.createElement("section");
      fallback.className = "tabbed-foundry-pane";
      fallback.textContent = "Painel indisponível. A organização será recuperada.";
      parentElement.append(fallback);
      console.warn("[" + MODULE_ID + "] Um nó inválido foi ignorado durante a renderização do workspace.", node);
      return;
    }
    if (node.type === "pane") {
      const pane = doc.createElement("section");
      pane.className = "tabbed-foundry-pane";
      pane.dataset.paneId = node.id;
      if (node.id === this._activePaneId) pane.classList.add("active");

      const tabs = doc.createElement("nav");
      tabs.className = "tabbed-foundry-pane-tabs";
      tabs.setAttribute("aria-label", "Abas do painel");
      tabs.addEventListener("dragover", (event) => {
        const draggedId = this._draggedAppId(event);
        if (!this._hasTabbedFoundryDrag(event) ||
            (draggedId && !this._canAcceptDraggedApplication(draggedId, event)) ||
            event.target?.closest?.(".tabbed-foundry-tab")) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        tabs.classList.add("drag-over");
      });
      tabs.addEventListener("dragleave", (event) => {
        if (!tabs.contains(event.relatedTarget)) tabs.classList.remove("drag-over");
      });
      tabs.addEventListener("drop", (event) => {
        const draggedId = this._draggedAppId(event);
        if (!draggedId || !this._canAcceptDraggedApplication(draggedId, event, { fresh: true }) || event.target?.closest?.(".tabbed-foundry-tab")) return;
        event.preventDefault();
        event.stopPropagation();
        tabs.classList.remove("drag-over");
        if (this._tabbedApps.has(draggedId)) {
          this._finishDragSession(true);
          this._dropOnTabStrip(draggedId, node.id);
        } else {
          this._adoptDraggedApplication(draggedId, node.id);
        }
      });
      for (const appId of node.tabs) {
        const app = this._tabbedApps.get(appId);
        if (!app) continue;

        const tab = doc.createElement("div");
        tab.className = "tabbed-foundry-tab" + (node.activeId === appId ? " active" : "");
        tab.draggable = true;
        tab.dataset.appId = appId;

        const activate = doc.createElement("button");
        activate.type = "button";
        activate.className = "tabbed-foundry-tab-label";
        activate.textContent = app.title || app.constructor.name || "Aplicação";
        activate.title = activate.textContent;
        activate.setAttribute("aria-pressed", String(node.activeId === appId));
        activate.addEventListener("click", () => this.activate(appId, node.id));
        activate.addEventListener("contextmenu", (event) => {
          event.preventDefault();
          event.stopPropagation();
          this._showTabContextMenu(event, app);
        });
        tab.addEventListener("dragover", (event) => {
          const draggedId = this._draggedAppId(event);
          if (!this._hasTabbedFoundryDrag(event) ||
              draggedId === appId ||
              (draggedId && !this._canAcceptDraggedApplication(draggedId, event))) return;
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
          const dropZone = this._tabDropZone(event, tab);
          tab.dataset.dropPreview = dropZone;
        });
        tab.addEventListener("dragleave", (event) => {
          if (!tab.contains(event.relatedTarget)) delete tab.dataset.dropPreview;
        });
        tab.addEventListener("drop", (event) => {
          event.preventDefault();
          event.stopPropagation();
          delete tab.dataset.dropPreview;
          const draggedId = this._draggedAppId(event);
          if (!draggedId || draggedId === appId || !this._canAcceptDraggedApplication(draggedId, event, { fresh: true })) return;
          const dropZone = this._tabDropZone(event, tab);
          if (!this._tabbedApps.has(draggedId)) {
            this._adoptDraggedApplication(draggedId, node.id, appId);
            return;
          }
          this._finishDragSession(true);
          if (dropZone === "left" || dropZone === "right") {
            this._splitPaneWithApplication(draggedId, node.id, dropZone);
          } else {
            this._dropOnTab(draggedId, node.id, appId);
          }
        });

        const close = doc.createElement("button");
        close.type = "button";
        close.className = "tabbed-foundry-tab-close";
        close.textContent = "×";
        close.title = "Fechar aplicação";
        close.setAttribute("aria-label", "Fechar " + activate.textContent);
        close.addEventListener("click", event => {
          event.preventDefault();
          event.stopPropagation();
          this._closeTabApplication(app)?.catch(error => {
            console.error("[" + MODULE_ID + "] Erro ao finalizar o fechamento da guia.", error);
          });
        });

        tab.addEventListener("dragstart", (event) => this._startTabDrag(event, app, doc));
        tab.addEventListener("dragend", (event) => this._endTabDrag(event, doc));
        tab.append(activate, close);
        tabs.append(tab);
      }

      const content = doc.createElement("div");
      content.className = "tabbed-foundry-pane-content";
      content.dataset.paneContent = node.id;
      const hasRestoredTab = node.tabs.some(appId => this._tabbedApps.has(appId));
      if (node.tabs.length === 0 || !hasRestoredTab) {
        const empty = doc.createElement("div");
        empty.className = "tabbed-foundry-pane-empty";
        if (node.tabs.length === 0) {
          empty.textContent = "Arraste uma aba para este painel";
        } else {
          const pendingIds = new Set((this._pendingRestore?.apps ?? []).map(record => record.id));
          const pendingCount = node.tabs.filter(appId => pendingIds.has(appId)).length;
          empty.textContent = pendingCount && this._restoringLayout
            ? "Recuperando " + pendingCount + " aplicação(ões) salva(s)..."
            : "As aplicações salvas deste painel não foram recuperadas. Consulte o console.";
        }
        content.append(empty);
      }
      this._paneContentElements.set(node.id, content);

      const dropZones = doc.createElement("div");
      dropZones.className = "tabbed-foundry-dropzones";
      for (const zone of ["left", "right", "top", "bottom", "center"]) {
        const target = doc.createElement("button");
        target.type = "button";
        target.className = "tabbed-foundry-dropzone zone-" + zone;
        target.dataset.dropZone = zone;
        target.textContent = zone === "center" ? "Adicionar como aba" : "";
        target.setAttribute("aria-label", zone === "center" ? "Adicionar como aba neste painel" : "Dividir painel: " + zone);
        target.addEventListener("dragover", (event) => {
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
          target.classList.add("drag-over");
        });
        target.addEventListener("dragleave", () => target.classList.remove("drag-over"));
        target.addEventListener("drop", (event) => {
          event.preventDefault();
          event.stopPropagation();
          target.classList.remove("drag-over");
          const draggedId = this._draggedAppId(event);
          if (!draggedId) return;
          this._finishDragSession(true);
          this._dropOnPane(draggedId, node.id, zone);
        });
        dropZones.append(target);
      }

      pane.append(tabs, content, dropZones);
      parentElement.append(pane);
      return;
    }

    const split = doc.createElement("div");
    split.className = "tabbed-foundry-split split-" + node.direction;
    split.dataset.splitId = node.id;

    const first = doc.createElement("div");
    first.className = "tabbed-foundry-split-child split-first";
    first.style.flex = node.ratio + " 1 0px";
    this._renderLayoutNode(node.first, first);

    const divider = doc.createElement("div");
    divider.className = "tabbed-foundry-divider";
    divider.tabIndex = 0;
    divider.setAttribute("role", "separator");
    divider.setAttribute("aria-orientation", node.direction === "horizontal" ? "vertical" : "horizontal");
    divider.setAttribute("aria-label", "Redimensionar painéis");
    divider.addEventListener("pointerdown", (event) => this._startDividerResize(event, node, split, first, second));
    divider.addEventListener("dblclick", () => {
      node.ratio = 0.5;
      this._applySplitRatio(node, split, first, second);
      this._scheduleLayout();
      this.persistLayout();
    });
    divider.addEventListener("keydown", (event) => {
      const horizontal = node.direction === "horizontal";
      const negative = horizontal ? "ArrowLeft" : "ArrowUp";
      const positive = horizontal ? "ArrowRight" : "ArrowDown";
      if (event.key !== negative && event.key !== positive) return;
      event.preventDefault();
      node.ratio = Math.max(0.18, Math.min(0.82, node.ratio + (event.key === positive ? 0.03 : -0.03)));
      this._applySplitRatio(node, split, first, second);
      this._scheduleLayout();
      this.persistLayout();
    });

    const second = doc.createElement("div");
    second.className = "tabbed-foundry-split-child split-second";
    second.style.flex = (1 - node.ratio) + " 1 0px";
    this._renderLayoutNode(node.second, second);

    split.append(first, divider, second);
    parentElement.append(split);
  }

  _applySplitRatio(node, split, first, second, measuredSize = null) {
    // During pointer-driven resizing, reuse the dimensions captured at pointerdown.
    // This avoids forcing a layout read on every pointermove event.
    const size = Number.isFinite(measuredSize)
      ? measuredSize
      : (() => {
          const bounds = split.getBoundingClientRect();
          return node.direction === "horizontal" ? bounds.width : bounds.height;
        })();
    const minRatio = size > 0 ? Math.min(0.5, 180 / size) : 0.18;
    const ratio = Math.max(minRatio, Math.min(1 - minRatio, node.ratio));
    node.ratio = ratio;
    first.style.flex = ratio + " 1 0px";
    second.style.flex = (1 - ratio) + " 1 0px";
  }

  _startDividerResize(event, node, split, first, second) {
    if (event.button !== 0) return;
    event.preventDefault();
    this._stopDividerResize();

    const view = this.element?.ownerDocument?.defaultView;
    if (!view) return;
    const bounds = split.getBoundingClientRect();
    const horizontal = node.direction === "horizontal";
    const size = horizontal ? bounds.width : bounds.height;
    if (!size) return;

    dividerPointerCapture(event.currentTarget, event.pointerId);

    const onMove = (moveEvent) => {
      const coordinate = horizontal ? moveEvent.clientX - bounds.left : moveEvent.clientY - bounds.top;
      const rawRatio = coordinate / size;
      const minRatio = Math.min(0.5, 180 / size);
      node.ratio = Math.max(minRatio, Math.min(1 - minRatio, rawRatio));
      this._applySplitRatio(node, split, first, second, size);
      this._scheduleLayout();
    };
    const onEnd = () => this._stopDividerResize();

    view.addEventListener("pointermove", onMove);
    view.addEventListener("pointerup", onEnd, { once: true });
    view.addEventListener("pointercancel", onEnd, { once: true });
    this._dividerCleanup = () => {
      view.removeEventListener("pointermove", onMove);
      view.removeEventListener("pointerup", onEnd);
      view.removeEventListener("pointercancel", onEnd);
    };
  }

  _stopDividerResize({ persist = true } = {}) {
    const wasResizing = Boolean(this._dividerCleanup);
    this._dividerCleanup?.();
    this._dividerCleanup = null;
    if (wasResizing && persist) this.persistLayout();
  }

  _startTabDrag(event, app, doc) {
    this._dragSession = { app, accepted: false, cancelled: false };
    this.element?.classList.add("tabbed-foundry-dragging");
    this._dragEscapeHandler = (keyEvent) => {
      if (keyEvent.key === "Escape" && this._dragSession) {
        this._dragSession.cancelled = true;
        this._finishDragSession(false);
      }
    };
    doc.addEventListener("keydown", this._dragEscapeHandler, true);
    event.dataTransfer?.setData("text/plain", app.id);
    event.dataTransfer?.setData("application/x-tabbed-foundry-app", app.id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  }

  _draggedAppId(event) {
    return event.dataTransfer?.getData("application/x-tabbed-foundry-app") ||
      event.dataTransfer?.getData("text/plain") ||
      this._dragSession?.app?.id ||
      null;
  }

  _hasTabbedFoundryDrag(event) {
    if (this._dragSession?.app) return true;
    return Array.from(event.dataTransfer?.types ?? []).includes("application/x-tabbed-foundry-app");
  }

  _canAcceptDraggedApplication(appId, event = null, { fresh = false } = {}) {
    if (this._tabbedApps.has(appId)) return true;

    const transfer = event?.dataTransfer;
    let app = null;
    if (!fresh && transfer && typeof transfer === "object") {
      let cachedApplications = this._dragApplicationCache.get(transfer);
      if (!cachedApplications) {
        cachedApplications = new Map();
        this._dragApplicationCache.set(transfer, cachedApplications);
      }
      if (cachedApplications.has(appId)) {
        app = cachedApplications.get(appId);
      } else {
        app = findApplicationById(appId);
        cachedApplications.set(appId, app ?? null);
      }
    } else {
      app = findApplicationById(appId);
    }

    return app instanceof ApplicationV2 &&
      app !== this &&
      !(app.parent instanceof TabbedFoundryHost) &&
      (!app.parent || app.parent === workspaceAnchor);
  }

  _adoptDraggedApplication(appId, targetPaneId, targetAppId = null) {
    const app = findApplicationById(appId);
    if (!(app instanceof ApplicationV2) || app === this || this._tabbedApps.has(appId)) return;
    if (app.parent instanceof TabbedFoundryHost || (app.parent && app.parent !== workspaceAnchor)) return;

    this._enqueueTransition(async () => {
      await this._adoptApplication(app);
      if (targetAppId) this._dropOnTab(appId, targetPaneId, targetAppId);
      else this._dropOnTabStrip(appId, targetPaneId);
      this.bringToFront();
    }).catch(error => {
      console.error("[" + MODULE_ID + "] Não foi possível incorporar a aplicação destacada ao Tabbed Foundry.", error);
      ui.notifications?.warn("Não foi possível adicionar esta janela ao Tabbed Foundry.");
    });
  }

  _finishDragSession(accepted) {
    if (this._dragSession && accepted) this._dragSession.accepted = true;
    const doc = this.element?.ownerDocument;
    if (this._dragEscapeHandler && doc) {
      doc.removeEventListener("keydown", this._dragEscapeHandler, true);
    }
    this._dragEscapeHandler = null;
    this.element?.classList.remove("tabbed-foundry-dragging");
    if (accepted) this._dragSession = null;
  }

  _endTabDrag(_event, doc) {
    const session = this._dragSession;
    if (this._dragEscapeHandler) doc.removeEventListener("keydown", this._dragEscapeHandler, true);
    this._dragEscapeHandler = null;
    this.element?.classList.remove("tabbed-foundry-dragging");
    this._dragSession = null;
    if (!session || session.cancelled || session.accepted) return;
    this._detachApplicationToNativeWindow(session.app).catch(error => {
      console.error("[" + MODULE_ID + "] Não foi possível destacar a aplicação após arrastar a aba.", error);
      if (this._tabbedApps.has(session.app.id)) this.activate(session.app.id, this._findPaneForApp(session.app.id)?.id);
      ui.notifications?.warn("Não foi possível abrir a aplicação em uma janela própria; ela permaneceu no Tabbed Foundry.");
    });
  }

  _tabDropZone(event, tab) {
    const bounds = tab.getBoundingClientRect();
    if (!bounds.width) return "center";
    const x = (event.clientX - bounds.left) / bounds.width;
    if (x <= 0.22) return "left";
    if (x >= 0.78) return "right";
    return "center";
  }

  _dropOnTabStrip(appId, targetPaneId) {
    const source = this._findPaneForApp(appId);
    const target = this._findPane(this._layoutTree, targetPaneId);
    if (!source || !target) return;

    if (source.id === target.id) {
      source.tabs = source.tabs.filter(id => id !== appId);
      source.tabs.push(appId);
    } else {
      this._removeFromLayout(appId);
      const destination = this._findPane(this._layoutTree, targetPaneId);
      if (!destination) return;
      destination.tabs.push(appId);
    }

    const destination = this._findPane(this._layoutTree, targetPaneId);
    if (destination) destination.activeId = appId;
    this._activePaneId = targetPaneId;
    this._renderWorkspace();
    this.persistLayout();
  }

  _dropOnTab(appId, targetPaneId, targetAppId) {
    const source = this._findPaneForApp(appId);
    const target = this._findPane(this._layoutTree, targetPaneId);
    if (!source || !target) return;

    if (source.id === target.id) {
      const from = source.tabs.indexOf(appId);
      const to = source.tabs.indexOf(targetAppId);
      if (from >= 0 && to >= 0 && from !== to) {
        source.tabs.splice(to, 0, source.tabs.splice(from, 1)[0]);
      }
      source.activeId = appId;
      this._activePaneId = source.id;
    } else {
      this._removeFromLayout(appId);
      const refreshedTarget = this._findPane(this._layoutTree, targetPaneId);
      if (!refreshedTarget) return;
      const insertAt = Math.max(0, refreshedTarget.tabs.indexOf(targetAppId));
      refreshedTarget.tabs.splice(insertAt, 0, appId);
      refreshedTarget.activeId = appId;
      this._activePaneId = refreshedTarget.id;
    }
    this._renderWorkspace();
    this.persistLayout();
  }

  _dropOnPane(appId, targetPaneId, zone) {
    if (!this._tabbedApps.has(appId)) return;
    if (zone === "center") {
      this._moveApplicationToPane(appId, targetPaneId);
      return;
    }
    this._splitPaneWithApplication(appId, targetPaneId, zone);
  }

  _moveApplicationToPane(appId, targetPaneId) {
    const source = this._findPaneForApp(appId);
    const target = this._findPane(this._layoutTree, targetPaneId);
    if (!source || !target) return;
    if (source.id === target.id) {
      source.activeId = appId;
      this._activePaneId = source.id;
      this._renderWorkspace();
    this.persistLayout();
      return;
    }

    this._removeFromLayout(appId);
    const destination = this._findPane(this._layoutTree, targetPaneId);
    if (!destination) return;
    destination.tabs.push(appId);
    destination.activeId = appId;
    this._activePaneId = destination.id;
    this._renderWorkspace();
    this.persistLayout();
  }

  _splitPaneWithApplication(appId, targetPaneId, edge) {
    const source = this._findPaneForApp(appId);
    const target = this._findPane(this._layoutTree, targetPaneId);
    if (!source || !target) return;

    this._removeFromLayout(appId, source.id === target.id ? target.id : null);
    const targetPane = this._findPane(this._layoutTree, targetPaneId);
    if (!targetPane) return;

    const newPane = this._createPane();
    newPane.tabs.push(appId);
    newPane.activeId = appId;

    const horizontal = edge === "left" || edge === "right";
    const newFirst = edge === "left" || edge === "top";
    const splitNode = {
      type: "split",
      id: "tabbed-split-" + (++this._splitSequence),
      direction: horizontal ? "horizontal" : "vertical",
      ratio: 0.5,
      first: newFirst ? newPane : targetPane,
      second: newFirst ? targetPane : newPane
    };

    this._layoutTree = this._replacePane(this._layoutTree, targetPaneId, splitNode);
    this._activePaneId = newPane.id;
    this._renderWorkspace();
    this.persistLayout();
  }

  _updateWorkspaceActivation(pane) {
    const workspace = this.element?.querySelector?.("[data-tabbed-workspace]");
    if (!workspace) return false;

    const paneElements = [...workspace.querySelectorAll(".tabbed-foundry-pane")];
    const paneElement = paneElements.find(element => element.dataset.paneId === pane.id);
    if (!paneElement) return false;

    const tabElements = [...paneElement.querySelectorAll(".tabbed-foundry-tab")];
    const tabControls = tabElements.map(tab => ({
      tab,
      button: tab.querySelector(".tabbed-foundry-tab-label")
    }));
    if (
      (pane.tabs.length === 0 && tabControls.length !== 0) ||
      (pane.tabs.length > 0 && !tabControls.some(({ tab }) => tab.dataset.appId === pane.activeId)) ||
      tabControls.some(({ button }) => !button)
    ) return false;

    // The pane tree and tab order are unchanged here. Update only the state
    // classes and accessibility pressed state, leaving drag/drop listeners,
    // context menus, close handlers and divider elements intact.
    for (const element of paneElements) {
      const active = element.dataset.paneId === this._activePaneId;
      const hasActiveClass = element.classList.contains("active");
      if (active !== hasActiveClass) {
        if (active) element.classList.add("active");
        else element.classList.remove("active");
      }
    }

    for (const { tab, button } of tabControls) {
      const active = tab.dataset.appId === pane.activeId;
      const hasActiveClass = tab.classList.contains("active");
      if (active !== hasActiveClass) {
        if (active) tab.classList.add("active");
        else tab.classList.remove("active");
      }

      const pressed = String(active);
      if (button.getAttribute("aria-pressed") !== pressed) {
        button.setAttribute("aria-pressed", pressed);
      }
    }

    return true;
  }

  activate(appId, paneId) {
    const pane = this._findPane(this._layoutTree, paneId) || this._findPaneForApp(appId);
    if (!pane || !pane.tabs.includes(appId)) return;

    if (pane.activeId === appId && this._activePaneId === pane.id) {
      // The native Foundry sidebar can be changed independently while the
      // detached Tabbed window remains open. Reassert its active child when
      // the user returns to the already-selected Tabbed tab.
      this._syncNativeSidebarTabActivation();
      return;
    }

    pane.activeId = appId;
    this._activePaneId = pane.id;

    if (this._updateWorkspaceActivation(pane)) {
      this._scheduleLayout();
    } else {
      // The workspace may not have rendered yet or may be structurally stale.
      // Retain the full-render path as a safe fallback for those cases.
      this._renderWorkspace();
    }
    this._syncNativeSidebarTabActivation();
    this.persistLayout();
  }

  _onChildClosed(id) {
    this.release(id);
  }

  _closeTabApplication(app) {
    const id = String(app?.id ?? "");
    if (!id || !this._tabbedApps.has(id) || this._closingTabApplications.has(id)) return;

    const previousTree = this._cloneLayoutNode(this._layoutTree);
    const previousActivePaneId = this._activePaneId;
    const previousPosition = this._originalPositions.get(id);

    // Remove the tab and switch the visible pane before invoking an arbitrary
    // third-party close lifecycle. Some ApplicationV2.close() methods await
    // several hooks; that latency must not block the user's click feedback.
    this._closingTabApplications.set(id, Promise.resolve());
    this.release(id, { restorePosition: false, closeWhenEmpty: false });
    // release() restores normal window presentation for detach/return flows.
    // For an actual close, keep the still-closing child hidden until its own
    // asynchronous lifecycle removes it from the host DOM.
    if (app.element) app.element.hidden = true;

    const closeTask = (async () => {
      try {
        await app.close();
      } catch (error) {
        console.error("[" + MODULE_ID + "] Erro ao fechar aplicação pela aba.", error);

        // If close was rejected and the application is still alive, restore
        // its previous tab position instead of leaving an orphaned child.
        if (app.rendered && this.rendered && !this._sessionClosing) {
          this._layoutTree = previousTree;
          this._activePaneId = previousActivePaneId;
          if (previousPosition) this._originalPositions.set(id, previousPosition);
          try {
            await this._adoptApplication(app, {}, { preserveLayout: true });
          } catch (restoreError) {
            console.error("[" + MODULE_ID + "] Não foi possível restaurar a guia após falha no fechamento.", restoreError);
          }
        }
      } finally {
        this._closingTabApplications.delete(id);
        if (!this._sessionClosing && this.rendered && this._tabbedApps.size === 0) {
          try {
            await this.close();
          } catch (hostCloseError) {
            console.error("[" + MODULE_ID + "] Não foi possível fechar a janela Tabbed vazia.", hostCloseError);
          }
        }
      }
    })();

    this._closingTabApplications.set(id, closeTask);
    return closeTask;
  }

  _clearChildPresentation(app) {
    const element = app?.element;
    if (!element) return;
    element.classList.remove("tabbed-foundry-child", "tabbed-foundry-child-active");
    element.hidden = false;
    element.removeAttribute("aria-hidden");
    for (const property of ["position", "left", "top", "width", "height", "z-index"]) {
      element.style.removeProperty(property);
    }
  }

  prepareForNativeDetach(app) {
    if (!this._tabbedApps.has(app.id)) return;
    this._detachingApps.add(app.id);
    this._clearChildPresentation(app);
    const originalPosition = this._originalPositions.get(app.id);
    if (originalPosition && app.rendered) app.setPosition(originalPosition);
  }

  _closeWhenEmpty() {
    const view = this.element?.ownerDocument?.defaultView;
    const schedule = view?.setTimeout?.bind(view) ?? setTimeout;
    const check = async (attempt = 0) => {
      if (!this.rendered || this._tabbedApps.size > 0) return;
      const remainingChildren = [...(this.children?.values?.() ?? [])]
        .some(child => child?.rendered && child.parent === this);
      if (remainingChildren) {
        if (attempt < 4) schedule(() => check(attempt + 1), 50);
        return;
      }
      try {
        await this.close();
      } catch (error) {
        console.error("[" + MODULE_ID + "] Não foi possível fechar a janela Tabbed vazia.", error);
      }
    };
    schedule(() => check(0), 0);
  }

  _removeTabFromRenderedPane(pane, appId) {
    const workspace = this.element?.querySelector?.("[data-tabbed-workspace]");
    if (!workspace) return false;

    const paneElement = [...workspace.querySelectorAll(".tabbed-foundry-pane")]
      .find(element => element.dataset.paneId === pane.id);
    if (!paneElement) return false;

    const tabElement = [...paneElement.querySelectorAll(".tabbed-foundry-tab")]
      .find(element => element.dataset.appId === appId);
    if (!tabElement || typeof tabElement.remove !== "function") return false;

    tabElement.remove();
    if (!this._updateWorkspaceActivation(pane)) return false;

    if (pane.tabs.length === 0) {
      // A single, unsplit root pane stays in place when its last application
      // closes. Reuse its DOM and listeners, adding only the empty-state label.
      const content = paneElement.querySelector(".tabbed-foundry-pane-content");
      if (content && !content.querySelector(".tabbed-foundry-pane-empty")) {
        const empty = content.ownerDocument.createElement("div");
        empty.className = "tabbed-foundry-pane-empty";
        empty.textContent = "Arraste uma aba para este painel";
        content.append(empty);
      }
      return true;
    }

    // The tab strip still occupies the same fixed-height row. Preserve the
    // remaining child elements and synchronize visibility without rebuilding
    // the workspace or moving live ApplicationV2 DOM nodes.
    for (const remainingId of pane.tabs) {
      const remainingApp = this._tabbedApps.get(remainingId);
      if (remainingApp) this._decorateChild(remainingApp);
    }
    return true;
  }

  _collapseRemovedPaneFromRenderedWorkspace(paneId) {
    const workspace = this.element?.querySelector?.("[data-tabbed-workspace]");
    if (!workspace) return false;

    const paneElement = [...workspace.querySelectorAll(".tabbed-foundry-pane")]
      .find(element => element.dataset.paneId === paneId);
    if (!paneElement) return false;

    // A pane is rendered directly inside the split-child wrapper that owns
    // its divider. When that pane disappears, promote the sibling subtree in
    // place of the split rather than rebuilding every pane and listener.
    const removedWrapper = paneElement.parentElement;
    const split = removedWrapper?.parentElement;
    if (
      !removedWrapper?.classList?.contains("tabbed-foundry-split-child") ||
      !split?.classList?.contains("tabbed-foundry-split")
    ) return false;

    const children = [...(split.children ?? [])];
    const firstWrapper = children[0];
    const secondWrapper = children[2];
    const siblingWrapper = firstWrapper === removedWrapper ? secondWrapper : firstWrapper;
    const promotedSubtree = siblingWrapper?.firstElementChild;
    if (!promotedSubtree || typeof split.replaceWith !== "function") return false;

    split.replaceWith(promotedSubtree);
    this._paneContentElements.delete(paneId);

    const activePane = this._findPane(this._layoutTree, this._activePaneId);
    if (activePane) this._updateWorkspaceActivation(activePane);
    this._scheduleLayout();
    return true;
  }

  release(id, { restorePosition = true, closeWhenEmpty = true } = {}) {
    const app = this._tabbedApps.get(id);
    if (!app) return;

    const paneBeforeRemoval = this._findPaneForApp(id);
    const paneId = paneBeforeRemoval?.id ?? null;
    const wasSoleTabInPane = Boolean(paneBeforeRemoval && paneBeforeRemoval.tabs.length === 1);
    const keepEmptyRootPane = Boolean(
      wasSoleTabInPane &&
      this._layoutTree?.type === "pane" &&
      this._layoutTree.id === paneId
    );

    const listeners = this._childListeners.get(id);
    if (listeners) {
      listeners.app.removeEventListener("render", listeners.onRender);
      listeners.app.removeEventListener("position", listeners.onPosition);
      listeners.app.removeEventListener("close", listeners.onClose);
      this._childListeners.delete(id);
    }

    this._detachingApps.delete(id);
    this._clearChildPresentation(app);

    const originalPosition = this._originalPositions.get(id);
    this._originalPositions.delete(id);
    this._tabbedApps.delete(id);
    game[Symbol.for("tabbed-foundry.set-application-owner")]?.(app, null);
    this._removeFromLayout(id, keepEmptyRootPane ? paneId : null);

    if (restorePosition && originalPosition && app.rendered) app.setPosition(originalPosition);

    let updatedInPlace = false;
    if (paneBeforeRemoval) {
      if (wasSoleTabInPane && !keepEmptyRootPane) {
        updatedInPlace = this._collapseRemovedPaneFromRenderedWorkspace(paneId);
      } else {
        updatedInPlace = this._removeTabFromRenderedPane(paneBeforeRemoval, id);
      }
    }

    // Avoid a forced synchronous geometry read during close. If a stale or
    // incomplete DOM tree prevents an incremental update, retain the safe
    // rebuild path but let the next animation frame measure the new layout.
    if (!updatedInPlace) this._renderWorkspace();
    this._syncNativeSidebarTabActivation();

    this.persistLayout();
    if (closeWhenEmpty) this._closeWhenEmpty();
  }

  _applyOptionalIntegrations(app) {
    if (!game.modules.get("monks-enhanced-journal")?.active) return;
    if (app.id !== "MonksEnhancedJournal" && app.constructor?.name !== "EnhancedJournal") return;
    installMejTabCloseCapture(app);
  }

  _renderTabContextMenu(event, app) {
    this._showTabContextMenu(event, app);
  }

  _showTabContextMenu(event, app) {
    this._closeTabContextMenu();
    const doc = this.element?.ownerDocument;
    const view = doc?.defaultView;
    if (!doc || !view || !this._tabbedApps.has(app.id)) return;

    const menu = doc.createElement("div");
    menu.className = "tabbed-foundry-context-menu";
    menu.setAttribute("role", "menu");

    const makeItem = (label, icon, detail, action) => {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "tabbed-foundry-context-menu-item";
      button.setAttribute("role", "menuitem");
      const iconNode = doc.createElement("i");
      iconNode.className = icon;
      iconNode.setAttribute("aria-hidden", "true");
      const textNode = doc.createElement("span");
      textNode.className = "tabbed-foundry-context-menu-text";
      const title = doc.createElement("strong");
      title.textContent = label;
      const hint = doc.createElement("small");
      hint.textContent = detail;
      textNode.append(title, hint);
      button.append(iconNode, textNode);
      button.addEventListener("click", async () => {
        this._closeTabContextMenu();
        try {
          await action();
        } catch (error) {
          console.error("[" + MODULE_ID + "] Ação de aba falhou.", error);
          ui.notifications?.error("Não foi possível mover esta aplicação.");
        }
      });
      return button;
    };

    menu.append(
      makeItem("Destacar em janela própria", "fas fa-window-restore",
        "Abrir em uma janela externa nativa", () => this._detachApplicationToNativeWindow(app))
    );

    doc.body.append(menu);
    const margin = 8;
    const rect = menu.getBoundingClientRect();
    menu.style.left = Math.max(margin, Math.min(event.clientX, view.innerWidth - rect.width - margin)) + "px";
    menu.style.top = Math.max(margin, Math.min(event.clientY, view.innerHeight - rect.height - margin)) + "px";

    const onPointerDown = (pointerEvent) => {
      if (!menu.contains(pointerEvent.target)) this._closeTabContextMenu();
    };
    const onKeyDown = (keyEvent) => {
      if (keyEvent.key === "Escape") this._closeTabContextMenu();
    };
    const onBlur = () => this._closeTabContextMenu();
    view.addEventListener("pointerdown", onPointerDown, true);
    view.addEventListener("keydown", onKeyDown, true);
    view.addEventListener("blur", onBlur);

    this._contextMenuCleanup = () => {
      view.removeEventListener("pointerdown", onPointerDown, true);
      view.removeEventListener("keydown", onKeyDown, true);
      view.removeEventListener("blur", onBlur);
      menu.remove();
      this._contextMenuCleanup = null;
    };
  }

  _closeTabContextMenu() {
    this._contextMenuCleanup?.();
  }

  _returnApplicationToWorkspace(app) {
    return this._enqueueTransition(() => this._returnApplicationToWorkspaceNow(app));
  }

  async _returnApplicationToWorkspaceNow(app) {
    if (!this._tabbedApps.has(app.id)) return app;
    if (app.parent !== this) {
      throw new Error("A aplicação não está mais vinculada à janela Tabbed Foundry.");
    }

    const originalPosition = this._originalPositions.get(app.id);
    let mainSidebar = null;

    try {
      // Move only the selected application. Do not attach the Tabbed host:
      // Foundry would bring all of its children back with it, creating a race
      // where the selected Journal can remain attached to the Tabbed window.
      this._detachingApps.add(app.id);
      this._clearChildPresentation(app);

      mainSidebar = ui.sidebar instanceof ApplicationV2 ? ui.sidebar : workspaceAnchor;
      if (!(mainSidebar instanceof ApplicationV2)) {
        throw new Error("A Sidebar do workspace principal não está disponível como ApplicationV2.");
      }
      if (!mainSidebar.rendered) await mainSidebar.render({ force: true });
      workspaceAnchor = mainSidebar;

      if (originalPosition && app.rendered) app.setPosition(originalPosition);
      await attachApplicationToMainWorkspace(app);

      if (app.parent !== mainSidebar) {
        throw new Error("O Foundry não confirmou a transferência para a Sidebar principal.");
      }

      this.release(app.id, { restorePosition: true, closeWhenEmpty: false });
      if (this._tabbedApps.size === 0 && this.rendered) await this.close();

      mainSidebar.bringToFront();
      app.bringToFront();
      return app;
    } catch (error) {
      this._detachingApps.delete(app.id);
      console.error("[" + MODULE_ID + "] Falha ao devolver aplicação ao workspace principal.", error);

      // If renderChild moved the app successfully, never move it back just
      // because final host cleanup failed. Remove any stale old-parent entry
      // before closing an empty host.
      if (mainSidebar && app.parent === mainSidebar) {
        if (this.children?.get(app.id) === app) this.children.delete(app.id);
        if (this._tabbedApps.has(app.id)) {
          this.release(app.id, { restorePosition: true, closeWhenEmpty: false });
        }
        if (this._tabbedApps.size === 0 && this.rendered) {
          try {
            await this.close();
          } catch (closeError) {
            console.error("[" + MODULE_ID + "] A aplicação voltou ao Foundry, mas o host vazio não pôde ser fechado.", closeError);
          }
        }
        mainSidebar.bringToFront();
        app.bringToFront();
        ui.notifications?.warn("A aplicação voltou ao Foundry, mas ocorreu um erro ao finalizar a janela Tabbed.");
        return app;
      }

      // The transfer did not complete. Restore the application to its original
      // host and preserve the current tab/layout state.
      try {
        if (app.parent !== this) await this.renderChild(app);
        if (!this._tabbedApps.has(app.id)) {
          this._tabbedApps.set(app.id, app);
          this._insertIntoActivePane(app.id);
        }
        this._decorateChild(app);
        this._renderWorkspace();
      } catch (rollbackError) {
        console.error("[" + MODULE_ID + "] Falha ao restaurar a aplicação no Tabbed Foundry.", rollbackError);
      }
      throw error;
    }
  }

  async _detachApplicationToNativeWindow(app) {
    if (!this._tabbedApps.has(app.id)) return;
    await app.detachWindow();
  }
}

function installMejTabCloseCapture(app) {
  const root = app?.element;
  if (!root || patchedMejCloseRoots.has(root)) return false;

  // MEJ 14.02 binds a click handler to each .journal-tab and another handler
  // to the nested .close element. The parent handler can reactivate a tab that
  // has just been removed. Capture the close click first, invoke Monk's own
  // removeTab method, and stop the event before the parent activation handler.
  root.addEventListener("click", async (event) => {
    const closeControl = event.target?.closest?.(".journal-tab .close");
    if (!closeControl || !root.contains(closeControl)) return;

    const tabElement = closeControl.closest(".journal-tab");
    const tabId = tabElement?.dataset?.tabid;
    const tab = app.tabs?.find(candidate => candidate.id == tabId);
    if (!tab || typeof app.removeTab !== "function") return;

    event.preventDefault?.();
    event.stopPropagation?.();
    event.stopImmediatePropagation?.();

    try {
      await app.removeTab(tab, event);
    } catch (error) {
      console.error("[" + MODULE_ID + "] Não foi possível fechar a guia do Monk's Enhanced Journal.", error);
      ui.notifications?.error("Não foi possível fechar esta guia do Monk's Enhanced Journal.");
    }
  }, true);

  patchedMejCloseRoots.add(root);
  return true;
}

async function attachApplicationToMainWorkspace(app, options = {}) {
  const target = ui.sidebar instanceof ApplicationV2 ? ui.sidebar : workspaceAnchor;
  if (!(target instanceof ApplicationV2)) {
    throw new Error("Não foi possível localizar o workspace principal do Foundry.");
  }
  if (!target.rendered) await target.render({ force: true });

  const previousParent = app.parent;
  await target.renderChild(app, options);
  if (app.parent !== target) {
    throw new Error("O Foundry não confirmou a reanexação ao workspace principal.");
  }

  // renderChild should replace the old parent relationship. Remove an orphaned
  // entry defensively so closing the old host cannot close the moved app.
  if (previousParent && previousParent !== target && previousParent.children?.get(app.id) === app) {
    previousParent.children.delete(app.id);
  }

  detachedFromTabbedApps.delete(app);
  game[Symbol.for("tabbed-foundry.set-application-owner")]?.(app, null);
  workspaceAnchor = target;
  target.bringToFront?.();
  app.bringToFront?.();
  return app;
}

function rememberTabbedDetach(app) {
  detachedFromTabbedApps.add(app);
}

function installAttachInterceptor() {
  if (!game.modules.get("lib-wrapper")?.active || typeof libWrapper === "undefined") {
    console.warn("[" + MODULE_ID + "] libWrapper indisponível; a reanexação nativa de aplicações destacadas do Tabbed não será interceptada.");
    return false;
  }

  try {
    libWrapper.register(
      MODULE_ID,
      "foundry.applications.api.ApplicationV2.prototype.attachWindow",
      function (wrapped, options = {}) {
        if (!detachedFromTabbedApps.has(this)) return wrapped(options);
        return attachApplicationToMainWorkspace(this, options);
      },
      "MIXED"
    );
    attachInterceptorInstalled = true;
    console.info("[" + MODULE_ID + "] Reanexação de aplicações destacadas do Tabbed direcionada ao workspace principal.");
    return true;
  } catch (error) {
    console.error("[" + MODULE_ID + "] Não foi possível instalar a interceptação de attachWindow.", error);
    return false;
  }
}

function dividerPointerCapture(element, pointerId) {
  try {
    element?.setPointerCapture?.(pointerId);
  } catch (_error) {
    // Pointer capture is optional; window-level pointer listeners remain active.
  }
}

function recordDetachDecision(app, decision, reason, error = null) {
  const entry = {
    decision,
    reason,
    application: app?.constructor?.name ?? "Unknown",
    id: app?.id == null ? null : String(app.id),
    title: app?.title ?? null,
    parent: app?.parent?.constructor?.name ?? null,
    parentId: app?.parent?.id == null ? null : String(app.parent.id),
    windowId: app?.window?.windowId ?? null,
    error: error ? String(error?.message ?? error) : null
  };
  lastDetachDecision = entry;
  detachDecisionHistory.push(entry);
  if (detachDecisionHistory.length > 30) detachDecisionHistory.shift();
  return entry;
}

function getDetachDiagnostics() {
  return {
    interceptorInstalled: detachInterceptorInstalled,
    attachInterceptorInstalled,
    automaticGroupingEnabled: isAutoGroupingEnabled(),
    hostCount: tabbedHosts.size,
    last: lastDetachDecision ? { ...lastDetachDecision } : null,
    recent: detachDecisionHistory.map(entry => ({ ...entry }))
  };
}

function isAutoGroupingEnabled() {
  try {
    return game.settings.get(MODULE_ID, SETTING_AUTO_GROUP) === true;
  } catch (error) {
    console.warn("[" + MODULE_ID + "] Não foi possível ler a configuração; usando detach nativo.", error);
    return false;
  }
}

async function getOrCreateWorkspaceAnchor() {
  // The Foundry Sidebar is a native ApplicationV2 already attached to the
  // primary workspace. Re-parenting to it avoids creating a second hidden
  // Application host which could conflict with Tabbed Foundry interception.
  const sidebar = ui.sidebar;
  if (!(sidebar instanceof ApplicationV2)) {
    throw new Error("ui.sidebar não está disponível como ApplicationV2.");
  }
  if (!sidebar.rendered) await sidebar.render({ force: true });
  workspaceAnchor = sidebar;
  return sidebar;
}

async function openSessionSnapshot(snapshot, sessionName = "") {
  if (
    !snapshot ||
    snapshot.version !== 1 ||
    !Array.isArray(snapshot.apps) ||
    snapshot.apps.length === 0
  ) {
    throw new TypeError("O macro não contém uma organização válida do Tabbed Foundry.");
  }

  const instance = await getOrCreateHost({ restoreSavedLayout: false });
  await instance.applySessionSnapshot(snapshot);
  ui.notifications?.info(
    "Organização do Tabbed Foundry aplicada: " +
    (String(sessionName || "Sessão").trim() || "Sessão") + "."
  );
  return instance;
}

async function getOrCreateHost({ restoreSavedLayout = true } = {}) {
  // A return-to-workspace operation temporarily attaches the host to the main
  // window. Wait for that transfer before deciding whether it needs detaching.
  if (hostCreation) return hostCreation;
  const existingHost = host;
  if (existingHost?.rendered) {
    await existingHost._transitionQueue;
    // The last tab may have closed the host while this capture was waiting.
    // Never reuse a host that was replaced or closed during the await.
    if (host !== existingHost || !existingHost.rendered) return getOrCreateHost();
    if (!existingHost.window?.windowId) await existingHost.ensureDetachedWindow();
    return existingHost;
  }

  hostCreation = (async () => {
    const candidate = new TabbedFoundryHost();
    host = candidate;
    try {
      await candidate.ensureDetachedWindow();
      if (restoreSavedLayout) await candidate.restorePersistedLayout();
      return candidate;
    } catch (error) {
      if (host === candidate) host = null;
      try {
        await candidate.close();
      } catch (closeError) {
        console.warn("[" + MODULE_ID + "] Não foi possível fechar a janela hospedeira incompleta.", closeError);
      }
      throw error;
    }
  })();

  try {
    return await hostCreation;
  } finally {
    hostCreation = null;
  }
}

async function captureApplication(app, options, nativeDetach) {
  // The root Sidebar and explicitly registered native HUDs/windows stay in
  // Foundry's native workspace, regardless of automatic grouping settings.
  if (app === ui?.sidebar) return nativeDetach("native-root-sidebar");
  if (isKeepNativeApplication(app)) return nativeDetach("application-registered-to-remain-native");

  // Inline views and Journal pages already parented by MEJ are internal
  // render targets, not standalone applications.
  if (isInternalJournalPageApplication(app)) {
    recordDetachDecision(app, "native", "internal-journal-page-kept-with-owner");
    return app;
  }

  if (pendingCaptures.has(app)) return pendingCaptures.get(app);

  let target = null;
  const promise = (async () => {
    try {
      target = await getOrCreateHost();
      // A page with no explicit owner can still be a legacy MEJ subsheet when
      // its element is physically nested in the destination MEJ application.
      // Do not classify every JournalEntryPage as internal merely because an
      // unrelated or parent MEJ tab exists in the same Tabbed workspace.
      if (isInternalJournalPageApplication(app, target)) {
        recordDetachDecision(app, "native", "internal-journal-page-kept-with-owner");
        return app;
      }
      const restored = await target.restorePendingApplication(app);
      if (!restored && !target._tabbedApps.has(app.id)) await target.adopt(app, options);
      recordDetachDecision(app, "tabbed", restored ? "restored-existing-session-tab" : "captured-by-tabbed");
      return app;
    } catch (error) {
      console.error("[" + MODULE_ID + "] Falha ao agrupar aplicação; executando detach nativo.", error);

      // If renderChild already moved the application into the host, let the
      // native detach break that parent link before attempting to close the
      // now-empty host. This avoids closing the application as a host child.
      if (target && app.parent === target) {
        const result = await nativeDetach("capture-failed-after-adoption", error);
        target.release(app.id, { restorePosition: false });
        return result;
      }

      if (target && target._tabbedApps.has(app.id)) {
        target.release(app.id, { restorePosition: false });
      }
      if (target && target._tabbedApps.size === 0 && target.rendered) {
        try {
          await target.close();
        } catch (closeError) {
          console.warn("[" + MODULE_ID + "] Não foi possível fechar a janela hospedeira vazia.", closeError);
        }
        if (host === target) host = null;
      }
      return nativeDetach("capture-failed", error);
    }
  })();

  pendingCaptures.set(app, promise);
  try {
    return await promise;
  } finally {
    pendingCaptures.delete(app);
  }
}

function installDetachInterceptor() {
  if (detachInterceptorInstalled) return true;

  if (!game.modules.get("lib-wrapper")?.active || typeof libWrapper === "undefined") {
    console.error("[" + MODULE_ID + "] libWrapper não está ativo. O destacamento nativo será preservado e o agrupamento permanecerá indisponível.");
    return false;
  }

  try {
    libWrapper.register(
      MODULE_ID,
      "foundry.applications.api.ApplicationV2.prototype.detachWindow",
      function (wrapped, options = {}) {
        const nativeDetach = (reason = "native-fallback", error = null) => {
          recordDetachDecision(this, "native", reason, error);
          return wrapped(options);
        };

        // The host itself must always use Foundry's native detach behaviour.
        if (this instanceof TabbedFoundryHost) return nativeDetach("tabbed-host-itself");

        const parent = this.parent;

        // A child detached from the Tabbed host must be removed from our layout
        // only after Foundry successfully creates its native detached window.
        if (parent instanceof TabbedFoundryHost) {
          return parent._enqueueTransition(async () => {
            if (this.parent !== parent) return nativeDetach("tabbed-parent-changed");
            parent.prepareForNativeDetach(this);
            try {
              const result = await nativeDetach("explicit-detach-from-tabbed-child");

              // Foundry v14 promises to break the parent link when a managed
              // child detaches. Do not release the tab or close its host if
              // that relationship is still present after the native call.
              if (this.parent === parent || parent.children?.get(this.id) === this) {
                throw new Error(
                  "O Foundry concluiu detachWindow sem remover o vínculo com a janela Tabbed."
                );
              }

              // Keep the detached host alive after a child receives its own native
              // window. Closing the host here can race Foundry's window transfer
              // and cascade a close into the just-detached application.
              rememberTabbedDetach(this);
              // Floating popups live in host.children rather than _tabbedApps,
              // so release() intentionally does not own their cleanup. Once
              // Foundry has detached one successfully, remove its Tabbed-only
              // presentation and clear the router's stale ownership context.
              this.element?.classList?.remove?.("tabbed-foundry-popup");
              game[Symbol.for("tabbed-foundry.set-application-owner")]?.(this, null);
              parent.release(this.id, { restorePosition: false, closeWhenEmpty: false });
              // The child is now confirmed outside this host. Close the host if
              // it has no remaining tabs or popup children; _closeWhenEmpty()
              // waits briefly for Foundry's detached-window transfer to settle.
              parent._closeWhenEmpty();
              // Drag support is optional. A DOM mismatch must not turn a
              // successful native detach into a rejected detach operation.
              try {
                installExternalApplicationDrag(this);
              } catch (dragError) {
                console.warn("[" + MODULE_ID + "] Não foi possível preparar o arraste da janela desanexada.", dragError);
              }
              return result;
            } catch (error) {
              parent._detachingApps.delete(this.id);
              // Floating overlays are host children but deliberately absent
              // from _tabbedApps and the pane tree. The tab decorator would
              // mark them hidden because no pane can be found. Restore their
              // own presentation only when Foundry still keeps the parent
              // link; a detach that already succeeded must not be re-adopted.
              const stillParented = this.parent === parent ||
                parent.children?.get(this.id) === this;
              if (stillParented && !parent._tabbedApps.has(this.id)) {
                this.element?.classList?.remove?.("tabbed-foundry-child");
                this.element?.classList?.add?.("tabbed-foundry-popup");
                if (this.element) this.element.hidden = false;
                this.element?.setAttribute?.("aria-hidden", "false");
              } else if (stillParented) {
                parent._decorateChild(this);
              }
              if (stillParented) parent._scheduleLayout();
              throw error;
            }
          });
        }

        // Registered native HUDs/windows must keep their own Foundry window
        // lifecycle and must not be captured as automatic Tabbed applications.
        if (isKeepNativeApplication(this)) return nativeDetach("application-registered-to-remain-native");

        // detachWindow() is the explicit user request to place this application
        // in a separate window. Do not reject it solely because the application
        // is a native Foundry directory or another CONFIG.ui application.
        if (!isAutoGroupingEnabled()) return nativeDetach("automatic-grouping-disabled");
        if (this.window?.windowId) return nativeDetach("application-already-has-window-id");

        // detachWindow() is an explicit request to move this application out
        // of its current parent. Capture it even when that parent is another
        // ApplicationV2; renderChild() will establish the new Tabbed parent.
        // The old parent's children map is cleaned after a successful move.
        return captureApplication(this, options, nativeDetach);
      },
      "MIXED"
    );

    detachInterceptorInstalled = true;
    console.info("[" + MODULE_ID + "] Interceptação de detach registrada via libWrapper.");
    return true;
  } catch (error) {
    console.error("[" + MODULE_ID + "] Não foi possível registrar a interceptação via libWrapper. O detach nativo será preservado.", error);
    return false;
  }
}

function createGMOnlyAPI() {
  const notifyGMOnly = () => {
    ui.notifications?.warn("Tabbed Foundry é exclusivo do GM neste mundo.");
    return null;
  };
  return {
    isGMOnly: true,
    availableForCurrentUser: false,
    enabled: false,
    get host() { return null; },
    get workspaceAnchor() { return null; },
    get instances() { return []; },
    get detachInterceptorInstalled() { return false; },
    get attachInterceptorInstalled() { return false; },
    openHost: async () => notifyGMOnly(),
    openSession: async () => notifyGMOnly(),
    getDetachDiagnostics: () => ({
      available: false,
      reason: "gm-only",
      hostCount: 0,
      interceptorInstalled: false,
      attachInterceptorInstalled: false
    }),
    getCombatTrackerDiagnostics: () => ({ available: false, reason: "gm-only" }),
    closeHost: async () => false
  };
}

Hooks.once("init", () => {
  // Package settings must be registered during init on every client. All
  // runtime behavior and interception are deferred until setup, when game.user
  // is initialized and its GM role can be checked safely.
  game.settings.register(MODULE_ID, SETTING_AUTO_GROUP, {
    name: "Agrupar aplicações destacadas automaticamente",
    hint: "Uso exclusivo do usuário com papel GAMEMASTER. Nos clientes de jogadores e Assistant, o Tabbed não é inicializado. Quando ativado no GM, aplicações ApplicationV2 destacadas do workspace principal são organizadas em abas.",
    scope: "client",
    config: true,
    type: Boolean,
    default: true
  });

  game.settings.register(MODULE_ID, SETTING_LAYOUT_STATE, {
    name: "Organização das guias do Tabbed Foundry",
    scope: "client",
    config: false,
    type: Object,
    default: null
  });
});

Hooks.once("setup", () => {
  if (game.user?.role !== CONST.USER_ROLES.GAMEMASTER) {
    console.info("[" + MODULE_ID + "] Cliente não-GM: funcionalidade exclusiva do GM não foi inicializada.");
    return;
  }

  Hooks.on("libWrapper.ConflictDetected", (packageId, conflictingPackageId, wrapperName) => {
    if (packageId !== MODULE_ID && conflictingPackageId !== MODULE_ID) return;
    console.warn(
      "[" + MODULE_ID + "] Conflito de libWrapper detectado com '" +
      (packageId === MODULE_ID ? conflictingPackageId : packageId) +
      "' no método " + wrapperName + ". O comportamento nativo foi mantido pela cadeia MIXED sempre que possível."
    );
  });

  game[Symbol.for("tabbed-foundry.is-native-foundry-ui-application")] = isNativeFoundryUIApplication;
  game[Symbol.for("tabbed-foundry.is-keep-native-application")] = isKeepNativeApplication;
  game[Symbol.for("tabbed-foundry.register-keep-native-application")] = ApplicationClass => {
    if (typeof ApplicationClass !== "function" || !(ApplicationClass.prototype instanceof ApplicationV2)) {
      return false;
    }
    keepNativeApplicationClasses.add(ApplicationClass);
    return true;
  };
  game[Symbol.for("tabbed-foundry.get-detach-diagnostics")] = getDetachDiagnostics;
  installDetachInterceptor();
  installAttachInterceptor();

  // Core sidebar tabs can stop listening to document updates while another
  // native sidebar tab is selected. A CombatTracker hosted by Tabbed must not
  // depend on the original sidebar being open, so refresh it from the same
  // document lifecycle hooks regardless of its native active state.
  for (const hookName of COMBAT_TRACKER_REFRESH_HOOKS) {
    Hooks.on(hookName, document => refreshTabbedCombatTrackers(hookName, document));
  }

  Hooks.on("renderApplicationV2", (app) => {
    installExternalApplicationDrag(app);
    const activeHost = host;
    if (!activeHost?.rendered) return;

    activeHost.replaceClosingApplication(app).then(replaced => {
      if (replaced) return;
      return activeHost.restorePendingApplication(app);
    }).catch(error => {
      console.warn("[" + MODULE_ID + "] Falha ao substituir ou recuperar uma guia após a renderização.", error);
    });
  });
  Hooks.on("openDetachedWindow", () => installExternalDragSources());
});

Hooks.once("ready", async () => {
  const module = game.modules.get(MODULE_ID);
  if (!module) return;

  if (game.user?.role !== CONST.USER_ROLES.GAMEMASTER) {
    module.api = createGMOnlyAPI();
    console.info("[" + MODULE_ID + "] Disponível somente para o GM. Este cliente permanece no Foundry nativo.");
    return;
  }

  try {
    await getOrCreateWorkspaceAnchor();
  } catch (error) {
    console.error("[" + MODULE_ID + "] Não foi possível preparar o ponto de retorno ao workspace principal.", error);
  }

  module.api = {
    isGMOnly: true,
    availableForCurrentUser: true,
    get host() { return host; },
    get workspaceAnchor() { return workspaceAnchor; },
    get enabled() { return detachInterceptorInstalled && isAutoGroupingEnabled(); },
    get detachInterceptorInstalled() { return detachInterceptorInstalled; },
    get attachInterceptorInstalled() { return attachInterceptorInstalled; },
    get mejCompatibility() {
      return game[Symbol.for("tabbed-foundry.integrations")]?.mejCompatibility ?? null;
    },
    async openHost() {
      const openedHost = await getOrCreateHost();
      openedHost.bringToFront();
      return openedHost;
    },
    async openSession(snapshot, sessionName = "") {
      return openSessionSnapshot(snapshot, sessionName);
    },
    get instances() {
      return [...tabbedHosts];
    },
    getDetachDiagnostics,
    getCombatTrackerDiagnostics,
    async closeHost() {
      if (host) await host.close();
    }
  };

  try {
    const savedLayout = game.settings.get(MODULE_ID, SETTING_LAYOUT_STATE);
    if (savedLayout?.version === 1 && Array.isArray(savedLayout.apps) && savedLayout.apps.length) {
      await getOrCreateHost();
    }
  } catch (error) {
    console.error("[" + MODULE_ID + "] Não foi possível reabrir o Tabbed Foundry salvo.", error);
  }

  console.info(
    "[" + MODULE_ID + "] Carregado. Agrupamento automático: " +
    (isAutoGroupingEnabled() && detachInterceptorInstalled ? "ativado" : "desativado") +
    "; interceptação via libWrapper: " + (detachInterceptorInstalled ? "instalada" : "indisponível") + "."
  );
});
