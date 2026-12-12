const MODULE_ID = "tabbed-foundry";
const SETTING_AUTO_GROUP = "autoGrouping";
const SETTING_LAYOUT_STATE = "layoutState";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;
const HandlebarsApplication = HandlebarsApplicationMixin(ApplicationV2);
const applicationLifecycle = globalThis[Symbol.for("tabbed-foundry.application-lifecycle")] ?? null;
const macroApplicationSources = new WeakMap();

let host = null;
let workspaceAnchor = null;
let hostCreation = null;
let detachInterceptorInstalled = false;
const tabbedHosts = new Set();
const reservedSessionMacroNames = new Set();
const pendingCaptures = new WeakMap();
const applicationHostOwners = new WeakMap();
const sessionApplicationFactories = new Map();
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

let crossRealmElementPatches = [];

/**
 * ApplicationV2 children can be adopted into Tabbed's detached BrowserWindow.
 * Their event handlers still execute in the module's original JS realm, so
 * instanceof checks against either Element or HTMLElement otherwise reject
 * genuine elements owned by the detached document.
 *
 * Patch both constructors while a Tabbed host exists, and restore their
 * original instanceof behaviour after the final host closes.
 */
function installCrossRealmElementCompatibility(additionalView = null) {
  const realms = [...new Set([globalThis, additionalView].filter(Boolean))];
  const constructorNames = [
    "Node", "Element", "HTMLElement", "SVGElement",
    "HTMLButtonElement", "HTMLInputElement", "HTMLSelectElement",
    "HTMLTextAreaElement", "HTMLFormElement", "HTMLAnchorElement",
    "HTMLImageElement", "HTMLLabelElement", "HTMLDivElement",
    "HTMLSpanElement", "HTMLLIElement", "HTMLUListElement",
    "HTMLParagraphElement", "HTMLTableElement", "HTMLCanvasElement",
    "HTMLVideoElement", "HTMLAudioElement",
    "Event", "CustomEvent", "MouseEvent", "PointerEvent",
    "DragEvent", "KeyboardEvent", "InputEvent", "FocusEvent", "SubmitEvent"
  ];
  let installed = false;

  for (const realm of realms) {
    for (const constructorName of constructorNames) {
      const Constructor = realm?.[constructorName];
      if (typeof Constructor !== "function" ||
          crossRealmElementPatches.some(patch => patch.constructor === Constructor)) {
        if (typeof Constructor === "function") installed = true;
        continue;
      }

      const originalDescriptor = Object.getOwnPropertyDescriptor(Constructor, Symbol.hasInstance);
      const originalHasInstance = Constructor[Symbol.hasInstance];
      if (typeof originalHasInstance !== "function") continue;

      const compatibleHasInstance = function (value) {
        if (Reflect.apply(originalHasInstance, this, [value])) return true;
        if (this !== Constructor || !value || typeof value !== "object") return false;

        const isNodeConstructor = constructorName === "Node";
        const isEventConstructor = [
          "Event", "CustomEvent", "MouseEvent", "PointerEvent",
          "DragEvent", "KeyboardEvent", "InputEvent", "FocusEvent", "SubmitEvent"
        ].includes(constructorName);
        if (isNodeConstructor && !Number.isInteger(value.nodeType)) return false;
        if (!isNodeConstructor && !isEventConstructor && value.nodeType !== 1) return false;
        if (isEventConstructor && !("target" in value)) return false;

        const ownerView = value.ownerDocument?.defaultView ??
          value.target?.ownerDocument?.defaultView ??
          value.view ??
          null;
        const ownerConstructor = ownerView?.[constructorName];
        return typeof ownerConstructor === "function" &&
          ownerConstructor.prototype?.isPrototypeOf(value) === true;
      };

      try {
        Object.defineProperty(Constructor, Symbol.hasInstance, {
          configurable: true,
          value: compatibleHasInstance
        });
        crossRealmElementPatches.push({
          realm,
          constructorName,
          constructor: Constructor,
          originalDescriptor,
          compatibleHasInstance
        });
        installed = true;
      } catch (error) {
        console.warn(
          "[" + MODULE_ID + "] Não foi possível habilitar verificações entre janelas para " +
          constructorName + ".",
          error
        );
      }
    }
  }
  return installed;
}

function uninstallCrossRealmElementCompatibility() {
  for (const patch of crossRealmElementPatches.splice(0).reverse()) {
    if (
      patch.realm?.[patch.constructorName] === patch.constructor &&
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
          "[" + MODULE_ID + "] Não foi possível restaurar a verificação nativa de " +
          patch.constructor.name + ".",
          error
        );
      }
    }
  }
}

function getOpenApplications() {
  // Use the generic lifecycle registry as the first discovery source, then
  // retain Foundry's public registries as defensive fallbacks.
  const apps = new Set(applicationLifecycle?.refresh?.("tabbed-discovery") ?? []);
  for (const app of Object.values(ui?.windows ?? {}).filter(Boolean)) apps.add(app);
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

function findOwningTabbedHost(app) {
  const visited = new Set();
  let current = app;
  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    if (
      current instanceof TabbedFoundryHost &&
      current.rendered &&
      !current._sessionClosing
    ) return current;

    const owner = applicationHostOwners.get(current) ??
      applicationLifecycle?.getOwner?.(current) ??
      null;
    if (owner instanceof TabbedFoundryHost && owner.rendered && !owner._sessionClosing) {
      return owner;
    }
    current = current.parent ?? null;
  }
  return null;
}

async function adoptAuxiliaryApplication(app, ownerApplication) {
  if (!(app instanceof ApplicationV2)) {
    throw new TypeError("A aplicação auxiliar precisa ser uma instância ApplicationV2.");
  }
  const ownerHost = findOwningTabbedHost(ownerApplication);
  if (!ownerHost) {
    throw new Error("A aplicação de origem não pertence a uma sessão do Tabbed Foundry.");
  }
  if (ownerHost._sessionClosing || !ownerHost.rendered) {
    throw new Error("A sessão do Tabbed Foundry que deveria receber a aplicação auxiliar está sendo encerrada.");
  }

  await ownerHost._enqueueTransition(() =>
    ownerHost._adoptApplication(app, {}, {
      macroAuxiliary: Boolean(ownerHost._sessionId)
    })
  );
  return app;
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

function getSessionApplicationFingerprint(record) {
  const recreation = record?.recreation ?? {};
  const className = String(record?.className ?? "");
  const uniqueId = recreation.uniqueId ??
    recreation.options?.uniqueId ??
    record?.identity?.uniqueId ??
    null;
  const documentUuid = recreation.documentUuid ??
    record?.documentUuid ??
    record?.identity?.documentUuid ??
    null;

  if (
    recreation.type === "monks-enhanced-journal" ||
    className === "EnhancedJournal" ||
    String(record?.id ?? "") === "MonksEnhancedJournal"
  ) return "singleton:monks-enhanced-journal:" + className;

  if (recreation.type === "op2-panel") {
    return "singleton:op2:" + String(recreation.opener ?? className);
  }

  const tabName = recreation.tabName ?? record?.tabName ?? null;
  if (tabName && (recreation.type === "sidebar-tab" || uniqueId != null)) {
    return "sidebar:" + String(tabName) +
      ":" + String(uniqueId ?? tabName) +
      ":" + className;
  }

  if (documentUuid) {
    return "document:" + documentUuid + ":" + className + ":" + String(uniqueId ?? "");
  }

  if (recreation.type === "module-factory") {
    let data;
    try { data = JSON.stringify(recreation.data ?? null); }
    catch (_error) { data = "[unserializable]"; }
    return "factory:" + String(recreation.factoryId ?? "") + ":" +
      className + ":" + String(uniqueId ?? "") + ":" + data;
  }

  const identity = record?.identity;
  if (identity?.key && !String(identity.key).startsWith("runtime:")) {
    return "identity:" + String(identity.key);
  }

  const configId = record?.configId ?? identity?.configuredId ?? recreation.options?.id;
  if (configId != null) {
    return "application:" + className + ":" + String(configId) + ":" + String(uniqueId ?? "");
  }
  return "runtime:" + String(record?.id ?? "");
}

function removeSessionApplicationFromTree(node, appId) {
  if (!node) return null;
  if (node.type === "pane") {
    node.tabs = (node.tabs ?? []).filter(id => String(id) !== String(appId));
    if (String(node.activeId ?? "") === String(appId)) {
      node.activeId = node.tabs[0] ?? null;
    }
    return node;
  }
  if (node.type !== "split") return node;
  node.first = removeSessionApplicationFromTree(node.first, appId);
  node.second = removeSessionApplicationFromTree(node.second, appId);
  if (!node.first) return node.second;
  if (!node.second) return node.first;
  return node;
}

function findSessionTreePane(node, paneId) {
  if (!node) return null;
  if (node.type === "pane") return String(node.id) === String(paneId) ? node : null;
  if (node.type !== "split") return null;
  return findSessionTreePane(node.first, paneId) ?? findSessionTreePane(node.second, paneId);
}

function findFirstSessionTreePane(node) {
  if (!node) return null;
  if (node.type === "pane") return node;
  if (node.type !== "split") return null;
  return findFirstSessionTreePane(node.first) ?? findFirstSessionTreePane(node.second);
}

function sessionTreeHasTabs(node) {
  if (!node) return false;
  if (node.type === "pane") return Array.isArray(node.tabs) && node.tabs.length > 0;
  if (node.type !== "split") return false;
  return sessionTreeHasTabs(node.first) || sessionTreeHasTabs(node.second);
}

function normalizeSessionTree(tree, records, preferredPaneId = null) {
  const validIds = new Set(records.map(record => String(record.id)));
  const seenIds = new Set();
  const duplicateTreeIds = [];
  const staleTreeIds = [];

  const visit = node => {
    if (!node) return null;
    if (node.type === "pane") {
      const tabs = [];
      for (const value of node.tabs ?? []) {
        const id = String(value);
        if (!validIds.has(id)) {
          staleTreeIds.push(id);
          continue;
        }
        if (seenIds.has(id)) {
          duplicateTreeIds.push(id);
          continue;
        }
        seenIds.add(id);
        tabs.push(id);
      }
      const previousActiveId = node.activeId == null ? null : String(node.activeId);
      return {
        type: "pane",
        id: String(node.id),
        tabs,
        activeId: previousActiveId && tabs.includes(previousActiveId)
          ? previousActiveId
          : tabs[0] ?? null
      };
    }
    if (node.type !== "split" || !["horizontal", "vertical"].includes(node.direction)) return null;

    const first = visit(node.first);
    const second = visit(node.second);
    if (!first) return second;
    if (!second) return first;

    // Empty split branches are remnants of removed/missing application IDs.
    // Collapse them instead of restoring an inaccessible blank panel.
    const firstHasTabs = sessionTreeHasTabs(first);
    const secondHasTabs = sessionTreeHasTabs(second);
    const firstLostAllTabs = !firstHasTabs && sessionTreeHasTabs(node.first);
    const secondLostAllTabs = !secondHasTabs && sessionTreeHasTabs(node.second);
    if (firstLostAllTabs && secondHasTabs) return second;
    if (firstHasTabs && secondLostAllTabs) return first;
    if (firstLostAllTabs && secondLostAllTabs) return first;

    return {
      type: "split",
      id: String(node.id),
      direction: node.direction,
      ratio: Math.max(0.18, Math.min(0.82, Number(node.ratio) || 0.5)),
      first,
      second
    };
  };

  let normalizedTree = visit(tree);
  const missingRecordIds = records
    .map(record => String(record.id))
    .filter(id => !seenIds.has(id));

  if (missingRecordIds.length) {
    let targetPane = findSessionTreePane(normalizedTree, preferredPaneId) ??
      findFirstSessionTreePane(normalizedTree);
    if (!targetPane) {
      normalizedTree = {
        type: "pane",
        id: "tabbed-pane-recovered",
        tabs: [],
        activeId: null
      };
      targetPane = normalizedTree;
    }
    targetPane.tabs.push(...missingRecordIds);
    if (!targetPane.activeId) targetPane.activeId = missingRecordIds[0] ?? null;
  }

  return {
    tree: normalizedTree,
    duplicateTreeIds,
    staleTreeIds,
    missingRecordIds
  };
}

function resolveSessionActivePaneId(tree, preferredPaneId) {
  return findSessionTreePane(tree, preferredPaneId)?.id ??
    findFirstSessionTreePane(tree)?.id ??
    tree?.id ??
    null;
}

function deduplicateSessionApplications(tree, records, preferredPaneId = null) {
  const unique = [];
  const fingerprints = new Map();
  const duplicateIds = [];
  const seenRecordIds = new Set();
  for (const record of records ?? []) {
    if (!record || record.id == null) continue;
    const id = String(record.id);
    if (seenRecordIds.has(id)) {
      duplicateIds.push(id);
      continue;
    }
    const fingerprint = getSessionApplicationFingerprint(record);
    const existing = fingerprints.get(fingerprint);
    if (existing) {
      if (String(existing.id) !== id) duplicateIds.push(id);
      continue;
    }
    seenRecordIds.add(id);
    fingerprints.set(fingerprint, record);
    unique.push(record);
  }

  let deduplicatedTree = tree;
  for (const id of duplicateIds) deduplicatedTree = removeSessionApplicationFromTree(deduplicatedTree, id);
  const normalized = normalizeSessionTree(deduplicatedTree, unique, preferredPaneId);
  return {
    tree: normalized.tree,
    records: unique,
    duplicateIds,
    duplicateTreeIds: normalized.duplicateTreeIds,
    staleTreeIds: normalized.staleTreeIds,
    missingRecordIds: normalized.missingRecordIds
  };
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

function getApplicationWindowOptions(app) {
  let defaultWindow = {};
  try {
    defaultWindow = app?.constructor?.DEFAULT_OPTIONS?.window ?? {};
  } catch (_error) {
    // Some modules compute DEFAULT_OPTIONS from settings which may not yet exist.
  }
  const configuredWindow = app?.options?.window ?? {};
  return { ...defaultWindow, ...configuredWindow };
}

// Some ApplicationV2 classes are intentionally windowless overlays/widgets.
// They mount their DOM into another part of the Foundry UI instead of owning
// a positioned application window. They must not be auto-grouped or restored
// as ordinary Tabbed tabs, otherwise their host-specific DOM placement breaks.
function isNonWindowedApplication(app) {
  // AbstractSidebarTab subclasses often declare positioned:false for their
  // in-sidebar instance, but their popped-out instances are real applications
  // and must be preserved by session macros.
  if (app?.isPopout === true) return false;
  return getApplicationWindowOptions(app).positioned === false;
}

function isNonWindowedApplicationRecord(record) {
  // Explicit pop-out metadata overrides inherited sidebar-tab defaults.
  if (record?.isPopout === true || record?.hasDetachedWindow === true) return false;
  return record?.windowPositioned === false ||
    record?.options?.window?.positioned === false;
}

function getSerializableApplicationOptions(app) {
  const options = cloneSerializableValue(app?.options ?? {}) ?? {};
  delete options.id;
  return options;
}

function registerSessionApplicationFactory(factoryId, factory) {
  const id = String(factoryId ?? "").trim();
  if (!id || id.length > 128) {
    throw new TypeError("A fábrica de aplicações do Tabbed precisa de um identificador válido.");
  }
  if (
    typeof factory?.matches !== "function" ||
    typeof factory?.serialize !== "function" ||
    typeof factory?.recreate !== "function"
  ) {
    throw new TypeError(
      "A fábrica de aplicações precisa implementar matches(app), serialize(app) e recreate(data, context)."
    );
  }

  const previous = sessionApplicationFactories.get(id);
  sessionApplicationFactories.set(id, factory);
  return () => {
    if (sessionApplicationFactories.get(id) !== factory) return false;
    if (previous) sessionApplicationFactories.set(id, previous);
    else sessionApplicationFactories.delete(id);
    return true;
  };
}

function getSessionApplicationRecreation(app) {
  const className = app?.constructor?.name ?? "";
  const identity = getApplicationIdentity(app);
  const options = getSerializableApplicationOptions(app);

  // Third-party modules can register an explicit serializer/recreator for
  // applications which are not represented by a Foundry CONFIG.ui class or
  // a world-document sheet. The function implementations stay in the module;
  // only their JSON-safe descriptor is stored in the Macro document.
  for (const [factoryId, factory] of sessionApplicationFactories) {
    try {
      if (!factory.matches(app)) continue;
      const data = cloneSerializableValue(factory.serialize(app));
      if (data === undefined) {
        throw new TypeError("serialize(app) precisa retornar dados serializáveis.");
      }
      return {
        type: "module-factory",
        factoryId,
        className,
        options,
        data
      };
    } catch (error) {
      console.warn(
        "[" + MODULE_ID + "] A fábrica '" + factoryId +
        "' não conseguiu serializar " + className + "; usando a compatibilidade padrão.",
        error
      );
    }
  }

  if (isMonksEnhancedJournalRecord({
    id: app?.id,
    className,
    identity
  })) {
    return {
      type: "monks-enhanced-journal",
      className,
      options
    };
  }

  const op2Openers = {
    PainelInvestigacao: "painelInvestigacao",
    PainelAcaoApp: "painelAcao"
  };
  if (op2Openers[className]) {
    return {
      type: "op2-panel",
      opener: op2Openers[className],
      className,
      options
    };
  }

  // Capture the actual Foundry sidebar registry key now. Do not try to infer
  // it later from a live pop-out which may have been closed in the meantime.
  const tabName = getSidebarTabName({ className, identity });
  const TabClass = tabName ? CONFIG.ui?.[tabName] : null;
  if (typeof TabClass === "function" && TabClass.name === className) {
    return {
      type: "sidebar-tab",
      tabName,
      uniqueId: identity.uniqueId ?? app?.tabName ?? tabName,
      className,
      options
    };
  }

  const documentUuid = getApplicationDocumentUuid(app);
  if (documentUuid) {
    return {
      type: "document-sheet",
      documentUuid,
      className,
      options
    };
  }

  // Generic third-party ApplicationV2 classes are not serializable. Keep the
  // source-based fallback for backwards compatibility, but make that
  // dependency explicit in the macro payload instead of pretending it is a
  // self-contained factory.
  return {
    type: "live-class",
    className,
    options
  };
}

function findSessionApplicationSource(record) {
  const recreation = record?.recreation ?? {};
  const apps = getOpenApplications().filter(app =>
    app instanceof ApplicationV2 && app.constructor?.name === record.className
  );

  if (record.documentUuid) {
    const documentMatches = apps.filter(app => getApplicationDocumentUuid(app) === record.documentUuid);
    if (documentMatches.length) return documentMatches.find(app => app.parent instanceof TabbedFoundryHost) ?? documentMatches[0];
  }

  // A macro can be created from an already-cloned sidebar tab. Its uniqueId
  // then contains the previous Tabbed session ID, not the canonical sidebar
  // key (for example "combat"). Resolve the real Foundry singleton by the
  // captured sidebar registry key before relying on per-instance identity.
  if (recreation.type === "sidebar-tab" && typeof recreation.tabName === "string") {
    const sidebarTab = ui?.[recreation.tabName] ??
      ui?.sidebar?.tabs?.[recreation.tabName] ??
      null;
    if (
      sidebarTab instanceof ApplicationV2 &&
      sidebarTab.constructor?.name === record.className
    ) return sidebarTab;
  }

  const identityMatches = apps.filter(app => applicationMatchesIdentity(app, getRecordIdentity(record)));
  if (identityMatches.length) return identityMatches.find(app => app.parent instanceof TabbedFoundryHost) ?? identityMatches[0];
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

function createSessionApplicationId(sessionId, record) {
  const base = String(record.className || "application").toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  return "tabbed-session-" + sessionId + "-" + base + "-" + foundry.utils.randomID();
}

function isMonksEnhancedJournalRecord(record) {
  return record?.className === "EnhancedJournal" ||
    String(record?.id ?? "") === "MonksEnhancedJournal" ||
    record?.identity?.moduleId === "monks-enhanced-journal";
}

function preserveMejSingletonOnSessionClone(app) {
  const mej = game.MonksEnhancedJournal;
  if (!mej || typeof app?.close !== "function") return;

  const originalClose = app.close;
  app.close = async function (...args) {
    const existingSingleton = mej.journal;
    try {
      return await originalClose.apply(this, args);
    } finally {
      // EnhancedJournal.close() always clears the module-wide singleton. A
      // macro clone is not that singleton, so keep an already-open native MEJ
      // instance registered when the clone is closed, even if close rejects.
      if (
        existingSingleton &&
        existingSingleton !== this &&
        (!mej.journal || mej.journal === this)
      ) {
        mej.journal = existingSingleton;
      }
    }
  };
}

async function resolveKnownSessionApplicationClass(record) {
  if (isMonksEnhancedJournalRecord(record)) {
    const mej = game.MonksEnhancedJournal;
    if (typeof mej?.openJournalEntry !== "function") return null;

    let referenceApp = mej.journal;
    let openedForResolution = false;
    try {
      // MEJ exposes its EnhancedJournal constructor through its singleton.
      // Do not infer this class from record.documentUuid: that UUID belongs
      // to the internal JournalEntrySheet, not to the outer MEJ application.
      if (!(referenceApp instanceof ApplicationV2)) {
        const opened = await mej.openJournalEntry();
        if (!opened) return null;
        referenceApp = mej.journal;
        openedForResolution = true;
      }
      if (!(referenceApp instanceof ApplicationV2)) return null;
      return referenceApp.constructor;
    } catch (error) {
      console.warn(
        "[" + MODULE_ID + "] Não foi possível resolver a classe do Monk's Enhanced Journal pela API do módulo.",
        error
      );
      return null;
    } finally {
      // If the singleton had to be opened only to discover its constructor,
      // close that temporary source again. Never close an instance that was
      // already open before this resolution attempt.
      if (
        openedForResolution &&
        referenceApp instanceof ApplicationV2 &&
        referenceApp.rendered &&
        !referenceApp.parent
      ) {
        try {
          const result = await referenceApp.close();
          if (result === false) {
            console.warn("[" + MODULE_ID + "] A instância temporária do Monk's Enhanced Journal recusou o fechamento.");
          }
        } catch (error) {
          console.warn("[" + MODULE_ID + "] Não foi possível fechar a instância temporária do Monk's Enhanced Journal.", error);
        }
      }
    }
  }

  // Ordem Paranormal 2 keeps these ApplicationV2 classes module-scoped and
  // exposes only singleton openers through game.op2. Ask the public API for
  // an instance when no live source exists, then use its constructor to make
  // the independent copy required by a session macro.
  const op2Openers = {
    PainelInvestigacao: game.op2?.painelInvestigacao,
    PainelAcaoApp: game.op2?.painelAcao
  };
  const opener = op2Openers[record?.className];
  if (typeof opener !== "function") return null;

  let referenceApp = null;
  try {
    referenceApp = await opener.call(game.op2);
    if (!(referenceApp instanceof ApplicationV2)) return null;

    // The public opener starts rendering without awaiting it. Await a render
    // request here before closing this temporary source instance.
    await referenceApp.render({ force: true });
    return referenceApp.constructor;
  } catch (error) {
    console.warn(
      "[" + MODULE_ID + "] Não foi possível resolver a classe da aplicação " +
      record.title + " pela API do Ordem Paranormal 2.",
      error
    );
    return null;
  } finally {
    // Never close an instance that the system (or another Tabbed host) has
    // already attached to a parent. A temporary standalone source can close.
    if (referenceApp instanceof ApplicationV2 && referenceApp.rendered && !referenceApp.parent) {
      try {
        await referenceApp.close();
      } catch (error) {
        console.warn(
          "[" + MODULE_ID + "] Não foi possível fechar a instância temporária usada para resolver " +
          record.title + ".",
          error
        );
      }
    }
  }
}

async function reopenSessionApplication(record, sessionId) {
  if (!record || !record.className || isNonWindowedApplicationRecord(record)) return null;
  const recreation = record.recreation ?? null;
  const isMejRecord = isMonksEnhancedJournalRecord(record) ||
    recreation?.type === "monks-enhanced-journal";
  // Resolve a live source for every recreation strategy, not only live-class.
  // Modules often keep the original ApplicationV2 in a public singleton such
  // as ui.combat; the macro clone must receive refreshes initiated through it.
  const source = findSessionApplicationSource(record);
  const liveClassSource = recreation?.type === "live-class" || !recreation
    ? source
    : null;
  // EnhancedJournal is the outer application; its saved document UUID points
  // to its internal JournalEntrySheet and must never be used to clone the tab.
  const documentUuid = isMejRecord
    ? null
    : recreation?.documentUuid ??
      record.documentUuid ??
      record.identity?.documentUuid ??
      null;
  let document = null;
  if (documentUuid && typeof fromUuid === "function") {
    try {
      document = await fromUuid(documentUuid);
    } catch (error) {
      console.warn("[" + MODULE_ID + "] Não foi possível localizar o documento da macro " + record.title + ".", error);
    }
  }

  const capturedOptions = recreation?.options ?? record.options ?? {};
  let ApplicationClass = null;
  let registeredFactory = null;
  let options = {
    ...capturedOptions,
    id: createSessionApplicationId(sessionId, record)
  };

  if (recreation?.type === "module-factory") {
    registeredFactory = sessionApplicationFactories.get(recreation.factoryId) ?? null;
    if (typeof registeredFactory?.recreate !== "function") {
      console.warn(
        "[" + MODULE_ID + "] A fábrica '" + String(recreation.factoryId) +
        "' necessária para recriar " + record.title + " não está registrada."
      );
      return null;
    }
  }

  // These descriptors are stored inside the Macro itself. Recreating one of
  // these applications does not depend on its former instance, its parent,
  // Tabbed's persisted layout, or a source window remaining open.
  if (registeredFactory) {
    // The registered module factory below constructs its own ApplicationV2.
  } else if (recreation?.type === "sidebar-tab") {
    const tabName = recreation.tabName;
    const TabClass = tabName ? CONFIG.ui?.[tabName] : null;
    if (typeof TabClass === "function" && TabClass.name === recreation.className) {
      ApplicationClass = TabClass;
      options.uniqueId = recreation.uniqueId ?? tabName;
      // The macro reconstructs a detached copy of this sidebar tab. In v14,
      // native sidebar defaults may keep positioned:false for the in-sidebar
      // instance; make the recreated pop-out a real Application window.
      options.window = { ...(options.window ?? {}), positioned: true };
    } else {
      console.warn(
        "[" + MODULE_ID + "] A classe registrada da aba nativa '" + String(tabName) +
        "' não está disponível para recriar " + record.title + "."
      );
      return null;
    }
  } else if (recreation?.type === "document-sheet") {
    if (document?.sheet instanceof ApplicationV2) {
      ApplicationClass = document.sheet.constructor;
      options.document = document;
    }
  } else if (
    recreation?.type === "op2-panel" ||
    recreation?.type === "monks-enhanced-journal"
  ) {
    ApplicationClass = await resolveKnownSessionApplicationClass(record);
  } else {
    // Compatibility path for older macros and third-party classes which do
    // not expose a serializable factory through a Foundry/module registry.
    ApplicationClass = liveClassSource?.constructor ?? null;
    if (recreation?.type === "live-class" && !liveClassSource) {
      console.warn(
        "[" + MODULE_ID + "] A guia " + record.title +
        " não possui uma fábrica pública; o macro precisa que a aplicação original ainda esteja aberta."
      );
    }
    if (!ApplicationClass && document?.sheet instanceof ApplicationV2) {
      ApplicationClass = document.sheet.constructor;
      options.document = document;
    }
    if (!ApplicationClass) ApplicationClass = await resolveKnownSessionApplicationClass(record);

    // Compatibility with macros created before recreation descriptors existed.
    const tabName = record.tabName || getSidebarTabName(record);
    const TabClass = tabName ? CONFIG.ui?.[tabName] : null;
    if (
      !ApplicationClass &&
      typeof TabClass === "function" &&
      TabClass.name === record.className
    ) {
      ApplicationClass = TabClass;
      options.uniqueId = record.identity?.uniqueId ?? tabName;
    }
  }

  if (!registeredFactory && typeof ApplicationClass !== "function") {
    console.warn("[" + MODULE_ID + "] Não há uma classe disponível para recriar a guia " + record.title + ".");
    return null;
  }

  try {
    const app = registeredFactory
      ? await registeredFactory.recreate(cloneSerializableValue(recreation.data), {
          id: options.id,
          options: { ...options },
          record: cloneSerializableValue(record),
          sessionId
        })
      : new ApplicationClass(options);
    if (!(app instanceof ApplicationV2) || app === source) return null;
    if (app.rendered || app.parent) {
      console.warn(
        "[" + MODULE_ID + "] A aplicação " + record.title +
        " retornou uma instância já aberta; ela não será movida da sessão original."
      );
      return null;
    }
    const duplicateId = getOpenApplications().find(candidate =>
      candidate !== app && String(candidate.id) === String(app.id)
    );
    if (duplicateId) {
      console.warn(
        "[" + MODULE_ID + "] A aplicação " + record.title +
        " não aceitou um identificador independente; a sessão original foi preservada."
      );
      return null;
    }
    if (source && source !== app) macroApplicationSources.set(app, source);
    if (isMejRecord) preserveMejSingletonOnSessionClone(app);
    if (record.tabGroups && typeof record.tabGroups === "object") {
      app._tabbedRestoredTabGroups = { ...record.tabGroups };
    }
    return app;
  } catch (error) {
    console.warn("[" + MODULE_ID + "] Não foi possível instanciar uma cópia independente de " + record.title + ".", error);
    return null;
  }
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

  constructor(options = {}, { persistLayout = true, sessionId = null } = {}) {
    super(options);
    this._persistLayoutToSettings = persistLayout;
    this._sessionId = sessionId;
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
    this._macroRestoredRecordIds = new Set();
    this._macroAuxiliaryApplicationIds = new Set();
    this._macroExpectedRecordCount = null;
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

      for (const app of childApplications) {
        this._clearChildPresentation(app);
        applicationHostOwners.delete(app);
      }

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
      this._macroRestoredRecordIds.clear();
      this._macroAuxiliaryApplicationIds.clear();
      this._macroExpectedRecordCount = null;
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
    installCrossRealmElementCompatibility(doc?.defaultView ?? null);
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

  async _adoptApplication(app, options = {}, { preserveLayout = false, macroAuxiliary = false } = {}) {
    if (!(app instanceof ApplicationV2) || app === this) {
      throw new TypeError("Tabbed Foundry só pode agrupar instâncias ApplicationV2.");
    }
    // The main Sidebar is Foundry's structural workspace, not a detachable tab.
    // Other native UI applications may be adopted after the user explicitly
    // invokes detachWindow(); their class alone must not veto that request.
    if (app === ui?.sidebar) {
      throw new Error("A Sidebar principal do Foundry não pode ser agrupada pelo Tabbed Foundry.");
    }

    if (this._tabbedApps.has(app.id)) {
      const pane = this._findPaneForApp(app.id);
      if (pane) this.activate(app.id, pane.id);
      return app;
    }

    await this.ensureDetachedWindow();
    if (!this._originalPositions.has(app.id) && app.position) {
      this._originalPositions.set(app.id, { ...app.position });
    }

    this._tabbedApps.set(app.id, app);
    applicationHostOwners.set(app, this);
    applicationLifecycle?.track?.(app, "tabbed-adopt");
    applicationLifecycle?.setOwner?.(app, this);
    if (macroAuxiliary && this._sessionId) {
      this._macroAuxiliaryApplicationIds.add(String(app.id));
    }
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

  _cloneLayoutNode(node) {
    if (!node) return null;
    if (node.type === "pane") {
      return {
        type: "pane",
        id: String(node.id),
        tabs: Array.isArray(node.tabs) ? node.tabs.map(String) : [],
        activeId: node.activeId == null ? null : String(node.activeId)
      };
    }
    if (node.type !== "split" || !["horizontal", "vertical"].includes(node.direction)) return null;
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
    if (!node) return ids;
    if (node.type === "pane") ids.push(...node.tabs);
    else {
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
    let tree = this._cloneLayoutNode(this._layoutTree);
    if (!tree) return null;
    const records = new Map();
    const excludedIds = new Set();
    for (const app of this._tabbedApps.values()) {
      if (isNonWindowedApplication(app)) {
        excludedIds.add(String(app.id));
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
        isPopout: app.isPopout === true,
        hasDetachedWindow: Boolean(app.window?.windowId),
        windowPositioned: !isNonWindowedApplication(app),
        recreation: getSessionApplicationRecreation(app),
        tabGroups: cloneSerializableValue(app.tabGroups) ?? null
      });
    }
    for (const record of this._pendingRestore?.apps ?? []) {
      if (isNonWindowedApplicationRecord(record)) {
        excludedIds.add(String(record.id));
        continue;
      }
      if (!records.has(record.id)) records.set(record.id, record);
    }
    for (const id of excludedIds) tree = removeSessionApplicationFromTree(tree, id);

    const normalized = deduplicateSessionApplications(tree, [...records.values()]);
    if (normalized.duplicateIds.length) {
      console.warn(
        "[" + MODULE_ID + "][MACRO] Instâncias duplicadas da mesma aplicação foram consolidadas no snapshot.",
        normalized.duplicateIds
      );
    }
    return {
      version: 1,
      tree: normalized.tree,
      activePaneId: resolveSessionActivePaneId(normalized.tree, this._activePaneId),
      apps: normalized.records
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

  async restorePersistedLayout(snapshot = undefined, { cloneApplications = false } = {}) {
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
    if (!snapshot || snapshot.version !== 1 || !snapshot.tree || !Array.isArray(snapshot.apps)) return;

    const tree = this._cloneLayoutNode(snapshot.tree);
    if (!tree) return;
    const restoredRecords = snapshot.apps.filter(record => record && record.id).map(record => ({
      id: String(record.id),
      className: String(record.className ?? ""),
      configId: record.configId == null ? null : String(record.configId),
      title: String(record.title ?? ""),
      documentUuid: record.documentUuid == null ? null : String(record.documentUuid),
      identity: getRecordIdentity(record),
      options: cloneSerializableValue(record.options ?? {}) ?? {},
      tabName: record.tabName == null ? null : String(record.tabName),
      isPopout: record.isPopout === true,
      hasDetachedWindow: record.hasDetachedWindow === true,
      windowPositioned: record.windowPositioned ?? null,
      recreation: cloneSerializableValue(record.recreation) ?? null,
      tabGroups: cloneSerializableValue(record.tabGroups) ?? null
    }));
    let normalizedTree = tree;
    const windowlessRecordIds = restoredRecords
      .filter(isNonWindowedApplicationRecord)
      .map(record => record.id);
    const windowedRecords = restoredRecords.filter(record => !isNonWindowedApplicationRecord(record));
    for (const id of windowlessRecordIds) {
      normalizedTree = removeSessionApplicationFromTree(normalizedTree, id);
    }
    const normalized = deduplicateSessionApplications(
      normalizedTree,
      windowedRecords,
      snapshot.activePaneId
    );
    if (normalized.duplicateIds.length) {
      console.warn(
        "[" + MODULE_ID + "] A restauração removeu registros duplicados da mesma aplicação.",
        normalized.duplicateIds
      );
    }
    this._restoringLayout = true;
    this._layoutTree = normalized.tree;
    this._activePaneId = resolveSessionActivePaneId(this._layoutTree, snapshot.activePaneId);
    this._paneSequence = Math.max(this._paneSequence, ...this._collectLayoutIds(this._layoutTree, "tabbed-pane-"));
    this._splitSequence = Math.max(this._splitSequence, ...this._collectLayoutIds(this._layoutTree, "tabbed-split-"));
    this._pendingRestore = { apps: normalized.records };
    if (cloneApplications) this._macroExpectedRecordCount = normalized.records.length;
    this._renderWorkspace();
    for (const record of [...(this._pendingRestore?.apps ?? [])]) {
      // A corrupted older layout may contain the native Foundry UI itself.
      // Discard that stale record instead of restoring the workspace into Tabbed.
      if (isNativeFoundryUIRecord(record)) {
        this._removeLayoutAppId(record.id);
        this._pendingRestore.apps = this._pendingRestore.apps.filter(item => item !== record);
        continue;
      }

      // Older macro payloads predate the explicit windowPositioned marker.
      // Resolve their live source before cloning so non-windowed overlays can
      // still be recognized from the source class's public ApplicationV2 options.
      const liveSource = cloneApplications ? findSessionApplicationSource(record) : null;
      if (liveSource && isNonWindowedApplication(liveSource)) {
        this._removeLayoutAppId(record.id);
        this._pendingRestore.apps = this._pendingRestore.apps.filter(item => item !== record);
        if (cloneApplications) {
          this._macroExpectedRecordCount = Math.max(0, (this._macroExpectedRecordCount ?? 1) - 1);
        }
        continue;
      }

      let app = cloneApplications
        ? await reopenSessionApplication(record, this._sessionId)
        : this._findRestorableApplication(record);
      if (!cloneApplications && !app) app = await reopenKnownApplication(record);
      if (!cloneApplications && !app) app = await reopenDocumentSheet(record);

      if (app && isNonWindowedApplication(app)) {
        this._removeLayoutAppId(record.id);
        this._pendingRestore.apps = this._pendingRestore.apps.filter(item => item !== record);
        if (cloneApplications) {
          this._macroExpectedRecordCount = Math.max(0, (this._macroExpectedRecordCount ?? 1) - 1);
        }
        continue;
      }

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

      if (cloneApplications) {
        // Macro sessions have their own recreation recipe. Adopt the fresh
        // instance directly into the captured pane instead of routing it
        // through the live-layout pending matcher, whose cleanup lifecycle is
        // intentionally independent from macro documents.
        try {
          await this._adoptMacroApplication(app, record);
        } catch (error) {
          console.warn(
            "[" + MODULE_ID + "] A aplicação " + record.title +
            " foi recriada, mas não pôde ser anexada à sessão do macro.",
            {
              savedId: record.id,
              restoredId: app.id,
              savedClass: record.className,
              restoredClass: app.constructor?.name,
              parentId: app.parent?.id ?? null,
              workspaceId: workspaceAnchor?.id ?? null,
              recreation: record.recreation?.type ?? "legacy",
              error
            }
          );
        }
      } else if (!this._tabbedApps.has(app.id)) {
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
    if (cloneApplications && this._pendingRestore?.apps.length) {
      const missing = this._pendingRestore.apps.map(record => record.title || record.className);
      throw new Error("Não foi possível recriar todas as guias desta sessão: " + missing.join(", "));
    }
    if (!this._pendingRestore || this._pendingRestore.apps.length === 0) {
      this._pendingRestore = null;
      await this.persistLayout();
    }
    this._renderWorkspace();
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

  async _adoptMacroApplication(app, record) {
    if (!(app instanceof ApplicationV2) || app === this || !record) {
      throw new TypeError("A aplicação recriada para o macro é inválida.");
    }
    if (app.parent && app.parent !== workspaceAnchor) {
      throw new Error("A aplicação recriada já pertence a outra janela.");
    }

    const previousId = String(record.id);
    const nextId = String(app.id);
    if (this._tabbedApps.has(nextId)) {
      throw new Error("A instância recriada já está registrada nesta sessão.");
    }

    this._replaceLayoutAppId(previousId, nextId);
    try {
      await this._adoptApplication(app, {}, { preserveLayout: true });

      const source = macroApplicationSources.get(app);
      if (source) applicationLifecycle?.registerReplica?.(source, app);

      const savedTabGroups = record.tabGroups ?? {};
      for (const [group, tab] of Object.entries(savedTabGroups)) {
        if (typeof tab !== "string" || !tab || typeof app.changeTab !== "function") continue;
        if (app.tabGroups?.[group] === tab) continue;
        try {
          await app.changeTab(tab, group, { force: true });
        } catch (error) {
          console.warn(
            "[" + MODULE_ID + "] Não foi possível restaurar a guia interna '" + tab +
            "' do grupo '" + group + "' em " + record.title + ".",
            error
          );
        }
      }

      this._pendingRestore.apps = this._pendingRestore.apps.filter(item => item !== record);
      this._macroRestoredRecordIds.add(String(record.id));
      delete app._tabbedRestoredTabGroups;
      this._renderWorkspace();
      return true;
    } catch (error) {
      applicationLifecycle?.unregisterReplica?.(app);
      macroApplicationSources.delete(app);
      this._replaceLayoutAppId(nextId, previousId);
      if (app.parent === this) {
        this.release(nextId, { restorePosition: false, closeWhenEmpty: false });
      }
      throw error;
    }
  }

  async restorePendingApplication(app, recordHint = null) {
    const existingRestore = this._pendingApplicationRestores.get(app);
    if (existingRestore) return existingRestore;

    const task = this._restorePendingApplication(app, recordHint);
    this._pendingApplicationRestores.set(app, task);
    try {
      return await task;
    } finally {
      this._pendingApplicationRestores.delete(app);
    }
  }

  async _restorePendingApplication(app, recordHint = null) {
    const pending = this._pendingRestore;
    const currentOwner = findOwningTabbedHost(app);
    if (
      !pending ||
      !(app instanceof ApplicationV2) ||
      app === this ||
      isNonWindowedApplication(app) ||
      (currentOwner && currentOwner !== this) ||
      (
        isNativeFoundryUIApplication(app) &&
        app.isPopout !== true &&
        !(
          recordHint &&
          pending.apps.includes(recordHint) &&
          this._sessionId &&
          String(app.id).startsWith("tabbed-session-" + this._sessionId + "-")
        )
      )
    ) return false;
    let record = recordHint && pending.apps.includes(recordHint) ? recordHint : null;
    if (record && app.constructor?.name !== record.className) return false;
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
        if (app.tabGroups?.[group] === tab) continue;
        try {
          await app.changeTab(tab, group, { force: true });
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
    const workspace = this.element?.querySelector?.("[data-tabbed-workspace]");
    if (!workspace) return;
    workspace.replaceChildren();
    this._paneContentElements.clear();
    this._renderLayoutNode(this._layoutTree, workspace);
    if (immediateLayout) this._layoutChildren();
    else this._scheduleLayout();
  }

  _renderLayoutNode(node, parentElement) {
    const doc = parentElement.ownerDocument;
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

    if (pane.activeId === appId && this._activePaneId === pane.id) return;

    pane.activeId = appId;
    this._activePaneId = pane.id;

    if (this._updateWorkspaceActivation(pane)) {
      this._scheduleLayout();
    } else {
      // The workspace may not have rendered yet or may be structurally stale.
      // Retain the full-render path as a safe fallback for those cases.
      this._renderWorkspace();
    }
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
    applicationHostOwners.delete(app);
    applicationLifecycle?.clearOwner?.(app, this);
    applicationLifecycle?.track?.(app, "tabbed-release");
    this._macroAuxiliaryApplicationIds.delete(String(id));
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
    recent: detachDecisionHistory.map(entry => ({ ...entry })),
    applicationLifecycle: applicationLifecycle?.getDiagnostics?.() ?? null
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
    !snapshot.tree ||
    !Array.isArray(snapshot.apps) ||
    snapshot.apps.length === 0
  ) {
    throw new TypeError("O macro não contém uma sessão válida do Tabbed Foundry.");
  }

  const sessionId = foundry.utils.randomID();
  const safeName = String(sessionName || "Sessão").trim() || "Sessão";
  const instance = new TabbedFoundryHost(
    {
      id: "tabbed-foundry-session-" + sessionId,
      window: { title: "Tabbed Foundry — " + safeName }
    },
    { persistLayout: false, sessionId }
  );

  try {
    await instance.ensureDetachedWindow();
    await instance.restorePersistedLayout(snapshot, { cloneApplications: true });
    const restoredRecords = instance._macroRestoredRecordIds.size;
    const expectedRecords = instance._macroExpectedRecordCount ?? snapshot.apps.length;
    if (restoredRecords !== expectedRecords) {
      throw new Error(
        "A sessão recriou " + restoredRecords +
        " de " + expectedRecords + " guias únicas salvas. A criação foi cancelada para não abrir uma sessão incompleta."
      );
    }
    // Additional applications intentionally detached by a module from one of
    // these restored tabs are tracked separately and remain in this host.
    instance.bringToFront();
    return instance;
  } catch (error) {
    try {
      await instance.close();
    } catch (closeError) {
      console.warn("[" + MODULE_ID + "] Não foi possível limpar a janela incompleta da sessão.", closeError);
    }
    tabbedHosts.delete(instance);
    if (tabbedHosts.size === 0) uninstallCrossRealmElementCompatibility();
    throw error;
  }
}

async function getOrCreateHost() {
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
      await candidate.restorePersistedLayout();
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

async function captureApplication(app, options, nativeDetach, preferredHost = null) {
  // Only the root Sidebar is structural workspace UI. Native directories and
  // other core applications are eligible when the user explicitly detaches them.
  if (app === ui?.sidebar) return nativeDetach("native-root-sidebar");
  if (pendingCaptures.has(app)) return pendingCaptures.get(app);

  let target = null;
  const promise = (async () => {
    try {
      target = preferredHost?.rendered && !preferredHost._sessionClosing
        ? preferredHost
        : await getOrCreateHost();
      const isMacroAuxiliary = target === preferredHost && Boolean(target._sessionId);
      const restored = isMacroAuxiliary ? false : await target.restorePendingApplication(app);
      if (!restored && !target._tabbedApps.has(app.id)) {
        if (isMacroAuxiliary) {
          await target._enqueueTransition(() =>
            target._adoptApplication(app, options, { macroAuxiliary: true })
          );
        } else {
          await target.adopt(app, options);
        }
      }
      recordDetachDecision(
        app,
        "tabbed",
        isMacroAuxiliary
          ? "captured-as-macro-session-auxiliary"
          : restored ? "restored-existing-session-tab" : "captured-by-tabbed"
      );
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

        // A module may create a detachable child from inside an application
        // already owned by a Tabbed session. Keep that new window with its
        // owning session instead of sending it to the unrelated global host.
        // The direct-host case below remains a deliberate "detach out" action.
        if (!(parent instanceof TabbedFoundryHost)) {
          const owningHost = findOwningTabbedHost(parent);
          if (owningHost) {
            return captureApplication(this, options, nativeDetach, owningHost);
          }
        }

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
              parent.release(this.id, { restorePosition: false, closeWhenEmpty: false });
              installExternalApplicationDrag(this);
              return result;
            } catch (error) {
              parent._detachingApps.delete(this.id);
              parent._decorateChild(this);
              parent._scheduleLayout();
              throw error;
            }
          });
        }

        // Windowless ApplicationV2 overlays/widgets mount their DOM into a
        // host UI container rather than owning a standalone positioned window.
        // Preserve their native lifecycle instead of moving them into a Tabbed pane.
        if (isNonWindowedApplication(this)) return nativeDetach("non-windowed-application");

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

Hooks.once("init", () => {
  Hooks.on("libWrapper.ConflictDetected", (packageId, conflictingPackageId, wrapperName) => {
    if (packageId !== MODULE_ID && conflictingPackageId !== MODULE_ID) return;
    console.warn(
      "[" + MODULE_ID + "] Conflito de libWrapper detectado com '" +
      (packageId === MODULE_ID ? conflictingPackageId : packageId) +
      "' no método " + wrapperName + ". O comportamento nativo foi mantido pela cadeia MIXED sempre que possível."
    );
  });

  game.settings.register(MODULE_ID, SETTING_AUTO_GROUP, {
    name: "Agrupar aplicações destacadas automaticamente",
    hint: "Quando ativado, aplicações ApplicationV2 destacadas do workspace principal são organizadas em abas na janela do Tabbed Foundry. Desative para manter o destacamento nativo do Foundry.",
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

  game[Symbol.for("tabbed-foundry.is-native-foundry-ui-application")] = isNativeFoundryUIApplication;
  game[Symbol.for("tabbed-foundry.get-detach-diagnostics")] = getDetachDiagnostics;
  installDetachInterceptor();
  installAttachInterceptor();
  Hooks.on("renderApplicationV2", (app) => {
    installExternalApplicationDrag(app);
    if (isNonWindowedApplication(app) || findOwningTabbedHost(app)) return;
    host?.restorePendingApplication(app).catch(error => {
      console.warn("[" + MODULE_ID + "] Falha ao recuperar uma guia após o recarregamento.", error);
    });
  });
  Hooks.on("openDetachedWindow", () => installExternalDragSources());
});

Hooks.once("ready", async () => {
  try {
    await getOrCreateWorkspaceAnchor();
  } catch (error) {
    console.error("[" + MODULE_ID + "] Não foi possível preparar o ponto de retorno ao workspace principal.", error);
  }

  game.modules.get(MODULE_ID).api = {
    get host() { return host; },
    get workspaceAnchor() { return workspaceAnchor; },
    get applicationLifecycle() { return applicationLifecycle; },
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
    registerSessionApplicationFactory(factoryId, factory) {
      return registerSessionApplicationFactory(factoryId, factory);
    },
    adoptAuxiliaryApplication(app, ownerApplication) {
      return adoptAuxiliaryApplication(app, ownerApplication);
    },
    get instances() {
      return [...tabbedHosts];
    },
    getDetachDiagnostics,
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
