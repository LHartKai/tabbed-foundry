/**
 * Ownership-aware routing for interfaces created from Tabbed Foundry apps.
 *
 * A detached Tabbed host owns the Document in which its child applications
 * run. New ApplicationV2 instances are routed to that host even when their
 * creator is an unknown third-party module. Application ancestry and explicit
 * menu ownership are used before document ownership as fallbacks.
 */
const MODULE_ID = "tabbed-foundry";
const POPUP_CLASS = "tabbed-foundry-popup";

function isRegisteredNativeApplication(app) {
  return game[Symbol.for("tabbed-foundry.is-keep-native-application")]?.(app) === true;
}
const ROUTER_BUILD = "2026-12-27-origin-aware-popups-v7";
const MEJ_PENDING_NAVIGATION = Symbol.for("tabbed-foundry.mej-pending-navigation");
const MEJ_STANDALONE_PAGE_EDITOR = Symbol.for("tabbed-foundry.mej-standalone-page-editor");
let lastRoutingDecision = null;

const { ApplicationV2, DialogV2 } = foundry.applications.api;
const ApplicationV1 = foundry.appv1?.api?.Application ?? globalThis.Application;
const ContextMenu = foundry.applications.ux?.ContextMenu;

const applicationOwners = new WeakMap();
const applicationOriginContexts = new WeakMap();
const modalOptionOverrides = new WeakMap();
const localModalShields = new WeakMap();
const legacyApplicationOwners = new WeakMap();
const legacyApplicationsByHost = new WeakMap();
const legacyHostCleanup = new WeakSet();
const pendingRoutes = new WeakMap();
// renderChild() invokes the child's render() method. Mark router-owned child
// renders so the nested ApplicationV2.render wrapper delegates to Foundry
// instead of awaiting the outer route Promise that is currently awaiting
// renderChild() itself.
const hostChildRenderInProgress = new WeakSet();
const contextMenuOwners = new WeakMap();
const contextMenuElementOwners = new WeakMap();
const cleanedHostSessions = new WeakSet();
const documentBindings = new WeakMap();
const documentBindingEntries = new Set();
const documentHosts = new WeakMap();
const hostDocumentRefs = new WeakMap();
const detachedWindowHosts = new Map();
const hostDocumentCleanup = new WeakSet();
const boundHosts = new Set();
const interactionContexts = new WeakMap();
let activeTabbedContext = null;
let lastInteractionWasPrimary = false;
let primaryDocumentBinding = null;

const INTERACTION_EVENTS = [
  "pointerdown", "pointerup", "click", "dblclick", "contextmenu",
  "keydown", "keyup", "focusin", "submit", "change", "dragstart", "drop"
];

let popupCaptureInstalled = false;
let contextMenuCaptureInstalled = false;
let legacyCaptureInstalled = false;
let legacyZIndex = 100010;

function getTabbedHosts() {
  const api = game.modules.get(MODULE_ID)?.api;
  if (!api) return [];
  const candidates = new Set(Array.isArray(api.instances) ? api.instances : []);
  if (api.host) candidates.add(api.host);
  return [...candidates].filter(candidate => candidate?.rendered && !candidate?._sessionClosing);
}

function isTabbedHost(app) {
  return Boolean(app && getTabbedHosts().includes(app));
}

function isNativeFoundryUIApplication(app) {
  if (!app || app === globalThis.ui?.sidebar) return Boolean(app);
  const sharedPredicate = game[Symbol.for("tabbed-foundry.is-native-foundry-ui-application")];
  if (typeof sharedPredicate === "function") {
    try {
      if (sharedPredicate(app)) return true;
    } catch (_error) {
      // Fall through to the native API checks below.
    }
  }

  const sidebarAPI = foundry.applications?.sidebar;
  const tabAPI = sidebarAPI?.tabs;
  const classes = [
    sidebarAPI?.AbstractSidebarTab,
    tabAPI?.PlaceableTab,
    ...Object.values(tabAPI ?? {}),
    ...Object.values(CONFIG.ui ?? {})
  ];
  return classes.some(TabClass => {
    if (typeof TabClass !== "function" || !TabClass.prototype) return false;
    try {
      return app instanceof TabClass;
    } catch (_error) {
      return false;
    }
  });
}

function getManagedApplications(targetHost) {
  const applications = new Set();
  const pending = [
    ...(targetHost?._tabbedApps?.values?.() ?? []),
    ...(targetHost?.children?.values?.() ?? [])
  ];

  while (pending.length) {
    const app = pending.pop();
    if (!app || app === targetHost || applications.has(app)) continue;
    applications.add(app);
    for (const child of app.children?.values?.() ?? []) pending.push(child);
  }
  return applications;
}

function findHostInParentChain(app) {
  const visited = new Set();
  let current = app?.parent ?? null;
  while (current && !visited.has(current)) {
    if (isTabbedHost(current)) return current;
    visited.add(current);
    current = current.parent ?? null;
  }
  return null;
}

function getApplicationDocument(app) {
  return app?.element?.ownerDocument ??
    app?._element?.[0]?.ownerDocument ??
    app?.window?.element?.ownerDocument ??
    null;
}

function getHostForDocument(doc) {
  if (!doc) return null;
  const candidates = documentHosts.get(doc);
  if (!candidates?.size) return null;

  const valid = [...candidates].filter(host =>
    host?.rendered && getTabbedHosts().includes(host)
  );
  if (valid.length === 1) return valid[0];

  const context = interactionContexts.get(doc);
  if (context && valid.includes(context.host)) return context.host;
  return null;
}

function getActiveTabbedContext() {
  const context = activeTabbedContext;
  if (
    !context?.host?.rendered ||
    !getTabbedHosts().includes(context.host)
  ) {
    activeTabbedContext = null;
    return null;
  }
  return context;
}

function getFrontApplicationOwnerContext({ preferRecentInteraction = false } = {}) {
  // ApplicationV2.frontApp can remain pointed at a Tabbed child after the
  // user has moved back to the main Foundry workspace. A primary-workspace
  // interaction invalidates that stale ownership signal.
  if (lastInteractionWasPrimary) return null;

  const frontApp = ApplicationV2.frontApp ?? globalThis.ui?.activeWindow ?? null;
  const frontHost = frontApp
    ? (findHostInParentChain(frontApp) ?? applicationOwners.get(frontApp))
    : null;
  const activeContext = getActiveTabbedContext();

  // Prefer a concrete interaction source over a stale process-wide frontApp.
  if (preferRecentInteraction && activeContext && activeContext.host !== frontHost &&
      hasManagedOriginatingApplication(activeContext)) {
    return {
      host: activeContext.host,
      document: activeContext.document,
      sourceApps: [...getOriginatingApplications(activeContext)]
        .filter(app => app?.rendered && isManagedByHost(app, activeContext.host))
    };
  }

  if (!frontHost?.rendered || !getTabbedHosts().includes(frontHost)) return null;

  // A frontApp is useful only when it is still managed by this exact host.
  // Keep its original action ancestry so asynchronous, multi-step workflows
  // can safely open follow-up windows.
  const sourceApps = new Set();
  if (frontApp?.rendered && isManagedByHost(frontApp, frontHost)) sourceApps.add(frontApp);
  if (activeContext?.host === frontHost) {
    for (const sourceApp of getOriginatingApplications(activeContext)) {
      if (sourceApp?.rendered && isManagedByHost(sourceApp, frontHost)) sourceApps.add(sourceApp);
    }
  }

  const context = {
    host: frontHost,
    document: hostDocumentRefs.get(frontHost) ??
      getApplicationDocument(frontHost) ??
      getApplicationDocument(frontApp),
    sourceApps: [...sourceApps]
  };
  return hasManagedOriginatingApplication(context) ? context : null;
}

function getOwnerContext(app) {
  // Explicit ApplicationV2 parenting is authoritative. This covers child
  // applications created by a Tabbed tab even when they are rendered into a
  // different Document by Foundry or another module.
  const parentHost = findHostInParentChain(app);
  if (parentHost) {
    return {
      host: parentHost,
      document: hostDocumentRefs.get(parentHost) ?? getApplicationDocument(parentHost) ?? getApplicationDocument(app),
      sourceApps: app?.parent === parentHost ? [] : [app?.parent].filter(Boolean),
      explicitlyParented: true
    };
  }

  const explicitOwner = applicationOwners.get(app);
  if (explicitOwner?.rendered) {
    return {
      host: explicitOwner,
      document: hostDocumentRefs.get(explicitOwner) ?? getApplicationDocument(explicitOwner) ?? getApplicationDocument(app),
      sourceApps: [app].filter(source => source?.rendered && isManagedByHost(source, explicitOwner))
    };
  }

  const applicationDocument = getApplicationDocument(app);
  const documentContext = applicationDocument
    ? interactionContexts.get(applicationDocument)
    : null;
  const isValidContext = context =>
    context?.host?.rendered &&
    getTabbedHosts().includes(context.host) &&
    hasManagedOriginatingApplication(context);
  const primaryDocument = primaryDocumentBinding?.document ?? globalThis.document;
  const isPrimaryDocument = applicationDocument
    ? applicationDocument === primaryDocument
    : Boolean(primaryDocument);

  let context = null;

  // A detached Document can carry its own interaction context, but document
  // membership alone is never ownership: it must be tied to a rendered app
  // that belongs to that Tabbed host.
  if (applicationDocument && !isPrimaryDocument) {
    if (isValidContext(documentContext)) {
      context = documentContext;
    } else {
      context = getFrontApplicationOwnerContext();
    }
  } else {
    // A new app can render in Foundry's primary Document even though its action
    // originated in a detached Tabbed window. Resolve the actual source chain,
    // not simply the fact that some Tabbed host happens to be open.
    context = getFrontApplicationOwnerContext({ preferRecentInteraction: true });
    if (!isValidContext(context)) context = null;
    if (!context && isValidContext(getActiveTabbedContext())) context = getActiveTabbedContext();
    if (!context && isValidContext(documentContext)) context = documentContext;
  }

  if (!isValidContext(context)) return null;

  // Foundry's own sidebar tabs remain native unless this exact instance is a
  // pop-out created from a live Tabbed-originated action. Do not capture all
  // sidebar applications just because a Tabbed window exists.
  const presentation = getTabbedPresentation(app);
  if (
    isNativeFoundryUIApplication(app) &&
    app?.isPopout !== true &&
    presentation !== "popup" &&
    presentation !== "tab"
  ) return null;
  return context;
}

function findSourceApplication(targetHost, doc, event) {
  const applications = [...getManagedApplications(targetHost)].filter(app =>
    app?.rendered &&
    app.element?.ownerDocument === doc &&
    !app.element?.hidden
  );
  if (!applications.length) return null;

  const path = typeof event?.composedPath === "function" ? event.composedPath() : [];
  const targets = [...path];
  if (event?.target && !targets.includes(event.target)) targets.push(event.target);
  if ((event?.type === "keydown" || event?.type === "keyup") && doc.activeElement &&
      !targets.includes(doc.activeElement)) {
    targets.push(doc.activeElement);
  }

  // A real DOM composedPath already contains every ancestor up to the
  // Document. Resolve application roots by identity instead of calling
  // Element.contains() on every open sheet for every click. This matters for
  // clicks on Tabbed chrome (including tab close buttons), which are not
  // descendants of any managed application.
  const applicationByElement = new Map(
    applications.filter(app => app.element).map(app => [app.element, app])
  );
  for (const node of targets) {
    const exact = applicationByElement.get(node);
    if (exact) return exact;
  }

  // Synthetic events without a composedPath need the slower containment
  // fallback; native pointer and click events do not.
  if (path.length) return null;

  const target = event?.target;
  const containing = applications.filter(app => app.element.contains?.(target));
  if (containing.length <= 1) return containing[0] ?? null;

  return containing.find(candidate =>
    !containing.some(other =>
      other !== candidate && candidate.element.contains?.(other.element)
    )
  ) ?? containing[0];
}

function getMenuOwnerFromEvent(event, doc) {
  const path = typeof event?.composedPath === "function" ? event.composedPath() : [];
  const targets = [...path];
  if (event?.target) targets.push(event.target);
  for (const node of targets) {
    const owner = contextMenuElementOwners.get(node);
    if (owner?.document === doc) return owner;
  }
  return null;
}

function setInteractionContext(host, sourceApp, doc) {
  if (!host || !doc) return;
  lastInteractionWasPrimary = false;
  const context = {
    host,
    document: doc,
    sourceApps: sourceApp ? [sourceApp] : []
  };
  interactionContexts.set(doc, context);
  activeTabbedContext = context;
}

function restoreInteractionContext(context, doc) {
  if (
    !context ||
    context.document !== doc ||
    !context.host?.rendered ||
    !getTabbedHosts().includes(context.host)
  ) return false;

  const managed = getManagedApplications(context.host);
  const sourceApps = (context.sourceApps ?? []).filter(app =>
    app?.rendered &&
    app.element?.ownerDocument === doc &&
    !app.element?.hidden &&
    managed.has(app)
  );

  if (!sourceApps.length && getHostForDocument(doc) !== context.host) return false;
  const restored = { ...context, sourceApps };
  interactionContexts.set(doc, restored);
  activeTabbedContext = restored;
  lastInteractionWasPrimary = false;
  return true;
}

function rememberContextMenu(menu, context) {
  if (!menu || !context) return;
  contextMenuOwners.set(menu, context);
  if (menu.element) contextMenuElementOwners.set(menu.element, context);
}

function bindHostDocument(targetHost, doc) {
  if (!targetHost || !doc) return;

  boundHosts.add(targetHost);
  bindPrimaryWorkspaceDocument();

  const previousDoc = hostDocumentRefs.get(targetHost);
  if (previousDoc && previousDoc !== doc) unbindHostFromDocument(targetHost, previousDoc);

  let hosts = documentHosts.get(doc);
  if (!hosts) {
    hosts = new Set();
    documentHosts.set(doc, hosts);
  }
  hosts.add(targetHost);
  hostDocumentRefs.set(targetHost, doc);

  const windowId = targetHost.window?.windowId;
  if (windowId) detachedWindowHosts.set(windowId, targetHost);

  if (!hostDocumentCleanup.has(targetHost)) {
    hostDocumentCleanup.add(targetHost);
    targetHost.addEventListener?.("close", () => {
      cleanupHostSession(targetHost).catch(error => {
        console.warn("[" + MODULE_ID + "] Não foi possível finalizar a limpeza de roteamento da sessão.", error);
      });
    }, { once: true });
  }

  let binding = documentBindings.get(doc);
  if (binding) {
    binding.hosts.add(targetHost);
    return;
  }

  const listener = event => {
    const menuOwner = getMenuOwnerFromEvent(event, doc);
    if (menuOwner && restoreInteractionContext(menuOwner, doc)) return;

    // Tab labels and close buttons live in the Tabbed chrome, not inside the
    // child application DOM. Resolve their owner directly from data-app-id
    // rather than scanning every child with Element.contains() on each click.
    const tabElement = event.target?.closest?.(".tabbed-foundry-tab");
    const tabAppId = tabElement?.dataset?.appId;
    if (tabElement) {
      const tabOwner = getTabbedHosts().find(candidate =>
        (
          hostDocumentRefs.get(candidate) === doc ||
          candidate.element?.ownerDocument === doc
        ) &&
        (
          !tabAppId ||
          candidate._tabbedApps?.has(String(tabAppId)) ||
          candidate.children?.has(String(tabAppId))
        )
      );
      if (tabOwner) {
        const previous = interactionContexts.get(doc);
        setInteractionContext(
          tabOwner,
          previous?.host === tabOwner ? previous.sourceApps?.[0] ?? null : null,
          doc
        );
        return;
      }
    }

    let matched = null;
    for (const host of hosts) {
      if (!host?.rendered || !getTabbedHosts().includes(host)) continue;
      const sourceApp = findSourceApplication(host, doc, event);
      if (sourceApp) {
        matched = { host, sourceApp };
        break;
      }
    }

    if (matched) {
      setInteractionContext(matched.host, matched.sourceApp, doc);
      return;
    }

    // Clicks on Tabbed chrome (tab labels, split controls, the host frame) are
    // still interactions inside the same owned window. Preserve the host as
    // the source even when the event target is not inside a child application.
    const containingHost = [...hosts].find(host =>
      host?.rendered && host.element?.ownerDocument === doc &&
      (host.element === event.target || host.element.contains?.(event.target))
    );
    if (containingHost) {
      const previous = interactionContexts.get(doc);
      setInteractionContext(
        containingHost,
        previous?.host === containingHost ? previous.sourceApps?.[0] ?? null : null,
        doc
      );
      return;
    }

    if (hosts.size !== 1) interactionContexts.delete(doc);
  };

  for (const type of INTERACTION_EVENTS) doc.addEventListener(type, listener, true);
  binding = { hosts, listener };
  documentBindings.set(doc, binding);
  documentBindingEntries.add({ doc, binding });
}

function unbindHostFromDocument(targetHost, doc) {
  const binding = documentBindings.get(doc);
  const hosts = documentHosts.get(doc);

  if (hosts) {
    hosts.delete(targetHost);
    if (!hosts.size) documentHosts.delete(doc);
  }
  if (hostDocumentRefs.get(targetHost) === doc) hostDocumentRefs.delete(targetHost);

  if (binding) {
    binding.hosts.delete(targetHost);
    if (!binding.hosts.size) {
      for (const type of INTERACTION_EVENTS) doc.removeEventListener(type, binding.listener, true);
      documentBindings.delete(doc);
      for (const entry of documentBindingEntries) {
        if (entry.doc === doc) documentBindingEntries.delete(entry);
      }
    }
  }

  const context = interactionContexts.get(doc);
  if (context?.host === targetHost) interactionContexts.delete(doc);
  if (activeTabbedContext?.host === targetHost && activeTabbedContext.document === doc) {
    activeTabbedContext = null;
  }
  for (const [id, owner] of detachedWindowHosts) {
    if (owner === targetHost) detachedWindowHosts.delete(id);
  }
}

async function cleanupHostSession(targetHost) {
  if (!targetHost || cleanedHostSessions.has(targetHost)) return;
  cleanedHostSessions.add(targetHost);

  const managed = getManagedApplications(targetHost);
  for (const app of managed) {
    applicationOwners.delete(app);
    applicationOriginContexts.delete(app);
    removeLocalModalShield(app);
    if (modalOptionOverrides.has(app)) restoreDialogModalOption(app);
  }
  const documents = [...documentBindingEntries]
    .filter(({ binding }) => binding.hosts.has(targetHost))
    .map(({ doc }) => doc);
  const knownDocument = hostDocumentRefs.get(targetHost);
  if (knownDocument && !documents.includes(knownDocument)) documents.push(knownDocument);
  for (const doc of documents) unbindHostFromDocument(targetHost, doc);

  for (const [windowId, owner] of detachedWindowHosts) {
    if (owner === targetHost) detachedWindowHosts.delete(windowId);
  }
  hostDocumentRefs.delete(targetHost);
  documentHosts.delete?.(knownDocument);
  boundHosts.delete(targetHost);
  if (activeTabbedContext?.host === targetHost) activeTabbedContext = null;
  if (boundHosts.size === 0) unbindPrimaryWorkspaceDocument();
  lastInteractionWasPrimary = true;

  const legacyApps = legacyApplicationsByHost.get(targetHost);
  if (legacyApps) {
    const closing = [...legacyApps].map(async app => {
      legacyApplicationOwners.delete(app);
      try {
        if (app?.rendered) await app.close();
      } catch (error) {
        console.warn("[" + MODULE_ID + "] Uma janela legada não pôde ser fechada durante a limpeza da sessão.", error);
      }
    });
    await Promise.allSettled(closing);
    legacyApps.clear();
    legacyApplicationsByHost.delete(targetHost);
  }
}

function bindPrimaryWorkspaceDocument() {
  const doc = globalThis.document;
  if (!doc || primaryDocumentBinding?.document === doc) return;

  const listener = event => {
    // The primary workspace listener clears a prior Tabbed owner whenever
    // the user starts a new interaction in the normal Foundry workspace.
    // If a Tabbed host is currently attached to this Document, preserve that
    // host for interactions which occur inside its own frame.
    const host = getTabbedHosts().find(candidate =>
      hostDocumentRefs.get(candidate) === doc &&
      candidate.element?.ownerDocument === doc &&
      (candidate.element === event.target || candidate.element?.contains?.(event.target))
    );

    if (host) {
      const sourceApp = findSourceApplication(host, doc, event);
      setInteractionContext(host, sourceApp, doc);
      return;
    }

    // Clear both the global fallback and the primary Document's stored
    // ownership. Keeping the per-document entry would let a later native
    // ApplicationV2 render inherit a stale Tabbed host after the user has
    // explicitly returned to the primary Foundry workspace.
    interactionContexts.delete(doc);
    activeTabbedContext = null;
    lastInteractionWasPrimary = true;
  };

  for (const type of INTERACTION_EVENTS) doc.addEventListener(type, listener, true);
  primaryDocumentBinding = { document: doc, listener };
}

function unbindPrimaryWorkspaceDocument() {
  const binding = primaryDocumentBinding;
  if (!binding) return;
  for (const type of INTERACTION_EVENTS) {
    binding.document.removeEventListener(type, binding.listener, true);
  }
  const context = interactionContexts.get(binding.document);
  if (context) interactionContexts.delete(binding.document);
  if (activeTabbedContext?.document === binding.document) activeTabbedContext = null;
  primaryDocumentBinding = null;
}

function findHostForWindow(windowId, doc = null) {
  const boundHost = detachedWindowHosts.get(windowId);
  if (boundHost) return boundHost;

  const hosts = getTabbedHosts();
  return hosts.find(candidate => candidate.window?.windowId === windowId) ??
    (doc ? hosts.find(candidate =>
      candidate.element?.ownerDocument === doc ||
      candidate.window?.element?.ownerDocument === doc ||
      candidate.window?.content?.ownerDocument === doc
    ) : null);
}

function isEmbeddedApplicationOfContext(app, context) {
  const element = app?.element;
  if (!element || !context?.document || element.ownerDocument !== context.document) return false;
  // The embedded sheet may be opened after another Tabbed tab was
  // interacted with. Resolve its actual DOM owner from the whole session,
  // rather than relying on whichever source app was clicked most recently.
  return [...getManagedApplications(context.host)].some(source =>
    source && source !== app &&
    source.rendered &&
    source.element?.ownerDocument === context.document &&
    source.element !== element &&
    source.element.contains?.(element)
  );
}

function getDocumentForApplication(app) {
  return app?.document ?? app?.object ?? app?.options?.document ?? null;
}

function getConfiguredApplicationId(app) {
  return app?.options?.id ?? app?.constructor?.DEFAULT_OPTIONS?.id ?? null;
}

function isMonksEnhancedJournalApplication(app) {
  return getConfiguredApplicationId(app) === "MonksEnhancedJournal" ||
    app?.constructor?.name === "EnhancedJournal";
}

function isJournalDocument(document) {
  const documentName = document?.documentName ??
    document?.constructor?.metadata?.name ??
    document?.constructor?.name;
  return documentName === "JournalEntry" || documentName === "JournalEntryPage";
}

function isDescendantDocument(document, ancestor) {
  const visited = new Set();
  let current = document?.parent ?? null;
  while (current && !visited.has(current)) {
    if (current === ancestor) return true;
    if (current?.uuid && ancestor?.uuid && current.uuid === ancestor.uuid) return true;
    visited.add(current);
    current = current.parent ?? null;
  }
  return false;
}

function getOriginatingApplications(context) {
  const sources = new Set(context?.sourceApps ?? []);
  const pending = [...sources];

  while (pending.length) {
    const sourceApp = pending.pop();
    const origin = applicationOriginContexts.get(sourceApp);
    if (!origin || origin.host !== context?.host) continue;
    for (const ancestor of origin.sourceApps ?? []) {
      if (ancestor && !sources.has(ancestor)) {
        sources.add(ancestor);
        pending.push(ancestor);
      }
    }
  }
  return sources;
}

function hasManagedOriginatingApplication(context) {
  const targetHost = context?.host;
  if (!targetHost?.rendered || !getTabbedHosts().includes(targetHost)) return false;
  // Explicit renderChild() parenting is itself an unambiguous ownership signal.
  if (context.explicitlyParented === true) return true;
  return [...getOriginatingApplications(context)].some(source =>
    source &&
    source !== targetHost &&
    source.rendered &&
    isManagedByHost(source, targetHost)
  );
}

function getTabbedPresentation(app) {
  const presentation = app?.options?.tabbedFoundry?.presentation;
  return presentation === "popup" || presentation === "tab" || presentation === "native"
    ? presentation
    : null;
}

function findInternalNavigationOwner(app, context) {
  const targetDocument = getDocumentForApplication(app);
  const managed = getManagedApplications(context?.host);
  const originatingApps = getOriginatingApplications(context);
  const sourceApps = new Set([
    ...managed,
    ...originatingApps
  ]);

  for (const sourceApp of sourceApps) {
    if (!sourceApp?.rendered || sourceApp === app || !managed.has(sourceApp)) continue;
    if (typeof sourceApp.open !== "function") continue;

    const sameClass = sourceApp.constructor === app.constructor;
    const sourceId = getConfiguredApplicationId(sourceApp);
    const targetId = getConfiguredApplicationId(app);

    // Monk's Enhanced Journal owns journal navigation through its open()
    // method. A create-entry flow may cross a DialogV2 prompt between the
    // initial MEJ click and the final sheet render, so follow the retained
    // origin chain instead of requiring the last clicked application itself
    // to be MEJ.
    const isCurrentInteractionSource = originatingApps.has(sourceApp);
    if (
      isCurrentInteractionSource &&
      isMonksEnhancedJournalApplication(sourceApp) &&
      isJournalDocument(targetDocument)
    ) {
      return {
        type: "open",
        sourceApp,
        targetDocument,
        verifyMEJNavigation: true
      };
    }
    if (sameClass && sourceId !== null && sourceId === targetId) {
      return { type: "reuse", sourceApp };
    }

    const sourceDocument = getDocumentForApplication(sourceApp);
    if (
      sourceDocument &&
      targetDocument &&
      targetDocument !== sourceDocument &&
      isDescendantDocument(targetDocument, sourceDocument)
    ) {
      return { type: "open", sourceApp, targetDocument };
    }
  }
  return null;
}

function didMEJNavigateToDocument(sourceApp, targetDocument) {
  const entity = targetDocument?.documentName === "JournalEntryPage"
    ? targetDocument.parent
    : targetDocument;
  const expectedEntityId = entity?.uuid;
  if (!expectedEntityId) return false;

  // MEJ 14.02 defines tabs.active(findone = true). Passing false
  // suppresses its fallback to the first tab when no explicit active flag
  // has been restored yet, which can incorrectly make a successful open()
  // look like a failed navigation. Use the same default contract as MEJ.
  const activeTab = sourceApp?.tabs?.active?.() ??
    sourceApp?.tabs?.find?.(tab => tab?.active) ??
    sourceApp?.tabs?.[0] ??
    null;
  if (!activeTab || activeTab.entityId !== expectedEntityId) return false;

  // MEJ 14.02 updates pageId only when updateTab changes the entityId.
  // When it reuses a tab that already points at this JournalEntry, it can
  // leave the prior pageId untouched even though open() accepted the page.
  // The relevant routing guarantee is that the JournalEntry is now owned by
  // MEJ; requiring pageId equality here incorrectly opens a second sheet tab.
  return true;
}

function getMEJNavigationDiagnostics(sourceApp, targetDocument, app = null, embedded = false) {
  const targetEntity = targetDocument?.documentName === "JournalEntryPage"
    ? targetDocument.parent
    : targetDocument;
  const activeTab = sourceApp?.tabs?.active?.() ??
    sourceApp?.tabs?.find?.(tab => tab?.active) ??
    sourceApp?.tabs?.[0] ??
    null;
  return {
    routerBuild: ROUTER_BUILD,
    targetDocumentName: targetDocument?.documentName ?? null,
    targetDocumentId: targetDocument?.id ?? null,
    targetDocumentUuid: targetDocument?.uuid ?? null,
    targetEntityId: targetEntity?.id ?? null,
    targetEntityUuid: targetEntity?.uuid ?? null,
    activeTabEntityId: activeTab?.entityId ?? null,
    activeTabPageId: activeTab?.pageId ?? null,
    activeTabId: activeTab?.id ?? null,
    tabCount: sourceApp?.tabs?.length ?? null,
    appDocumentUuid: sourceApp?.document?.uuid ?? null,
    subsheetDocumentUuid: sourceApp?.subsheet?.document?.uuid ?? null,
    embeddedInSource: embedded,
    renderedAppId: app?.id ?? null,
    renderedAppParentId: app?.parent?.id ?? null,
    renderedAppDocumentUrl: getApplicationDocument(app)?.URL ?? null,
    sourceDocumentUrl: getApplicationDocument(sourceApp)?.URL ?? null
  };
}

async function routeInternalNavigation(app, navigation) {
  if (!navigation) return null;
  if (navigation.type === "reuse") return navigation.sourceApp;

  const options = { ...(app?.options ?? {}) };
  // MEJ 14.02's static openJournalEntry() fires journal.open() without
  // awaiting it. When that call already owns this document, wait for the
  // existing Promise instead of invoking open() a second time (which can add
  // a second MEJ tab for the same newly-created Journal Entry).
  const pendingNavigation = navigation.verifyMEJNavigation
    ? navigation.sourceApp[MEJ_PENDING_NAVIGATION]?.(navigation.targetDocument)
    : null;

  // A static MEJ helper may also have completed its fire-and-forget open()
  // before this render reaches the router. Skip only when no open is pending
  // and the intended JournalEntry is already the active MEJ destination.
  if (
    !pendingNavigation &&
    navigation.verifyMEJNavigation &&
    didMEJNavigateToDocument(navigation.sourceApp, navigation.targetDocument)
  ) return navigation.sourceApp;

  const result = pendingNavigation
    ? await pendingNavigation
    : await navigation.sourceApp.open(navigation.targetDocument, options.newtab, options);
  if (result === false) return null;

  // MEJ's open() can resolve without changing the visible tab when an
  // embedded subsheet refuses to close. Do not swallow the newly-created
  // Journal sheet in that case; let the normal Tabbed adoption path handle it.
  if (
    navigation.verifyMEJNavigation &&
    !didMEJNavigateToDocument(navigation.sourceApp, navigation.targetDocument)
  ) {
    return null;
  }

  return navigation.sourceApp;
}

const OVERLAY_APPLICATIONS = new Set([
  "FilePicker",
  "ImagePopout",
  "FormulaEditor",
  "DocumentSheetConfig",
  "PermissionConfig",
  "DocumentOwnershipConfig",
  "ShapeConfig",
  "FolderConfig",
  "CombatTrackerConfig",
  "CompendiumArtConfig",
  "RollResolver"
]);

const OVERLAY_APPLICATION_NAME_PATTERN =
  /(?:Dialog|Popup|Popout|Prompt|Picker|Resolver|Selector|Modal|Configuration|Config)$/i;
const OVERLAY_APPLICATION_CLASS_TOKENS = new Set([
  "dialog", "popup", "popout", "prompt", "picker", "resolver",
  "selector", "modal", "configuration", "config"
]);

function isStandaloneJournalPageEditor(app) {
  // JournalEntryPage sheets also appear during MEJ's create-and-open flow.
  // Only the MEJ edit actions set this marker, so generic page sheets retain
  // their normal navigation and ownership lifecycle.
  return app?.[MEJ_STANDALONE_PAGE_EDITOR] === true;
}

function isSemanticUtilityOverlay(app) {
  const descriptors = [
    app?.constructor?.name,
    getConfiguredApplicationId(app),
    ...(Array.isArray(app?.options?.classes) ? app.options.classes : []),
    ...(Array.isArray(app?.constructor?.DEFAULT_OPTIONS?.classes)
      ? app.constructor.DEFAULT_OPTIONS.classes
      : []),
    ...(Array.isArray(app?.options?.window?.classes) ? app.options.window.classes : [])
  ].filter(value => typeof value === "string" && value.trim());

  return descriptors.some(value => {
    const normalized = value.trim();
    if (OVERLAY_APPLICATION_NAME_PATTERN.test(normalized)) return true;
    const tokens = normalized.split(/[\\s_-]+/).map(token => token.toLowerCase());
    return tokens.some(token => OVERLAY_APPLICATION_CLASS_TOKENS.has(token));
  });
}

function isOverlayApplication(app, targetHost = null, originContext = null) {
  // Inline views belong inside their composite owner, never in the floating layer.
  if (isInlineApplicationView(app)) return false;

  // Third-party modules can explicitly declare the intended Tabbed presentation
  // without requiring a system-specific compatibility patch.
  const presentation = getTabbedPresentation(app);
  if (presentation === "popup") return true;
  if (presentation === "tab" || presentation === "native") return false;

  // A Foundry sidebar pop-out is an explicit, documented floating-window signal.
  // Dialogs, modal windows and known utility applications retain their native
  // popup semantics as well.
  if (
    app?.[MEJ_STANDALONE_PAGE_EDITOR] === true ||
    isStandaloneJournalPageEditor(app, targetHost) ||
    app?.isPopout === true ||
    app instanceof DialogV2 ||
    app?.options?.modal === true ||
    app?.options?.window?.modal === true ||
    OVERLAY_APPLICATIONS.has(app?.constructor?.name) ||
    isSemanticUtilityOverlay(app)
  ) return true;

  // For an application with no backing Document, a proven action origin inside
  // a Tabbed app is the generic signal that this is an auxiliary tool/window.
  // Document-backed sheets remain regular tabs unless they explicitly declare
  // popup semantics above.
  return hasManagedOriginatingApplication(originContext) &&
    !isNativeFoundryUIApplication(app) &&
    !getDocumentForApplication(app);
}

function isInlineApplicationView(app) {
  const options = app?.options;
  const windowOptions = options?.window;
  const document = app?.document ?? app?.object;
  const embeddedOwner = app?.enhancedjournal;
  const isMEJEmbeddedPage =
    document?.documentName === "JournalEntryPage" &&
    embeddedOwner &&
    typeof embeddedOwner.open === "function" &&
    typeof embeddedOwner.renderSubSheet === "function";

  // Foundry's JournalEntrySheet creates page-view applications with this
  // explicit configuration. MEJ can also supply a JournalEntryPage sheet
  // whose options are not the core inline-view defaults, but whose
  // enhancedjournal reference identifies the owning Journal application.
  // Both are render targets inside a parent sheet, not independent tabs.
  return isMEJEmbeddedPage || (
    options?.tag === "div" &&
    options?.mode === "view" &&
    windowOptions?.frame === false &&
    windowOptions?.positioned === false
  );
}

function isInternalJournalPageView(app, targetHost) {
  if (isInlineApplicationView(app)) return true;
  const document = getDocumentForApplication(app);
  if (document?.documentName !== "JournalEntryPage") return false;

  const embeddedOwner = app?.enhancedjournal;
  if (
    isMonksEnhancedJournalApplication(app?.parent) ||
    (
      embeddedOwner &&
      typeof embeddedOwner.open === "function" &&
      typeof embeddedOwner.renderSubSheet === "function"
    )
  ) return true;

  // Legacy MEJ sheets may lack both owner metadata and a parent link. Their
  // DOM relationship is still authoritative: only a page physically rendered
  // inside the managed MEJ element is an internal view. A separate Edit sheet
  // in the same detached Document must be routed as its own Tabbed application.
  const element = app?.element;
  if (!element || !targetHost) return false;
  return [...getManagedApplications(targetHost)].some(owner =>
    owner &&
    owner !== app &&
    isMonksEnhancedJournalApplication(owner) &&
    owner.rendered &&
    owner.element &&
    owner.element !== element &&
    owner.element.ownerDocument === element.ownerDocument &&
    owner.element.contains?.(element)
  );
}

function disableGlobalModalForTabbedDialog(app) {
  if (!(app instanceof DialogV2) || app?.options?.modal !== true) return true;
  const originalDescriptor = Object.getOwnPropertyDescriptor(app, "options");
  const originalOptions = app.options;

  try {
    Object.defineProperty(app, "options", {
      configurable: true,
      enumerable: originalDescriptor?.enumerable ?? true,
      writable: true,
      value: { ...originalOptions, modal: false }
    });
    modalOptionOverrides.set(app, { originalDescriptor, originalOptions });
    return true;
  } catch (error) {
    console.warn(
      "[" + MODULE_ID + "] Não foi possível converter um DialogV2 modal em modal local; mantendo a renderização nativa para não bloquear o documento principal.",
      error
    );
    return false;
  }
}

function restoreDialogModalOption(app) {
  const override = modalOptionOverrides.get(app);
  if (!override) return;
  try {
    if (override.originalDescriptor) {
      Object.defineProperty(app, "options", override.originalDescriptor);
    } else {
      delete app.options;
    }
  } catch (error) {
    console.warn("[" + MODULE_ID + "] Não foi possível restaurar as opções originais do DialogV2.", error);
  }
  modalOptionOverrides.delete(app);
}

function addLocalModalShield(app, targetHost) {
  if (!modalOptionOverrides.has(app)) return;
  const container = targetHost?.window?.content ??
    targetHost?.element?.querySelector?.(":scope > .window-content") ??
    targetHost?.element?.querySelector?.(".window-content");
  const doc = container?.ownerDocument ?? targetHost?.element?.ownerDocument;
  if (!container || !doc) return;

  let record = localModalShields.get(targetHost);
  if (!record) {
    const shield = doc.createElement("div");
    shield.className = "tabbed-foundry-modal-shield";
    shield.setAttribute("aria-hidden", "true");
    container.appendChild(shield);
    record = { shield, dialogs: new Set() };
    localModalShields.set(targetHost, record);
  }

  record.dialogs.add(app);
  const cleanup = () => {
    record.dialogs.delete(app);
    if (record.dialogs.size) return;
    removeLocalModalShieldRecord(targetHost, record);
  };
  app.addEventListener?.("close", cleanup, { once: true });
}

function removeLocalModalShieldRecord(targetHost, record) {
  if (!record) return;
  record.shield?.remove();
  // A late close event from an older dialog must not delete a newer shield
  // record created for the same host in the meantime.
  if (localModalShields.get(targetHost) === record) {
    localModalShields.delete(targetHost);
  }
}

function removeLocalModalShield(app) {
  for (const host of getTabbedHosts()) {
    const record = localModalShields.get(host);
    if (!record?.dialogs.has(app)) continue;
    record.dialogs.delete(app);
    if (!record.dialogs.size) removeLocalModalShieldRecord(host, record);
    break;
  }
}

function releaseModalShieldsForOrigin(targetHost, originContext) {
  const record = localModalShields.get(targetHost);
  if (!record?.dialogs.size) return;

  // A successful MEJ navigation completes the create-entry action that
  // originated in its intermediate dialog. Release only shields belonging to
  // that exact interaction chain; unrelated dialogs remain modal.
  const originatingApps = getOriginatingApplications(originContext);
  let changed = false;
  for (const dialog of [...record.dialogs]) {
    if (!originatingApps.has(dialog)) continue;
    record.dialogs.delete(dialog);
    changed = true;
  }

  if (changed && !record.dialogs.size) {
    removeLocalModalShieldRecord(targetHost, record);
  }
}

function rememberOwnedApplication(app, targetHost, originContext = null) {
  if (!app || !targetHost) return;
  applicationOwners.set(app, targetHost);
  if (originContext?.host === targetHost && originContext.sourceApps?.length) {
    // Persist the complete originating chain instead of only the immediately
    // preceding app. This is especially important when a create flow passes
    // through multiple dialogs and the final sheet is rendered in another
    // Document with no direct interaction listener.
    const sourceApps = [...getOriginatingApplications(originContext)];
    if (sourceApps.length) {
      applicationOriginContexts.set(app, {
        host: targetHost,
        sourceApps
      });
    }
  }
}

function isManagedByHost(app, targetHost) {
  if (!app || !targetHost) return false;
  if (findHostInParentChain(app) === targetHost) return true;
  if (applicationOwners.get(app) === targetHost) return true;
  return getManagedApplications(targetHost).has(app);
}

async function routeApplication(app, targetHost, options, originContext, nativeRender) {
  if (
    !(app instanceof ApplicationV2) ||
    !targetHost?.rendered ||
    app === targetHost ||
    isRegisteredNativeApplication(app)
  ) {
    return nativeRender();
  }

  // Inline page views must keep Foundry's native render lifecycle. In
  // particular, MEJ's JournalEntrySheet.getPageSheet() creates these with
  // tag="div", mode="view", and a frameless/unpositioned window. Routing one
  // through Tabbed treats it as a standalone document navigation; the native
  // JournalEntrySheet._renderPageView() then finds sheet.element undefined.
  if (isInlineApplicationView(app)) {
    lastRoutingDecision = {
      build: ROUTER_BUILD,
      type: "native",
      application: app?.constructor?.name ?? "Unknown",
      activeHost: targetHost.id,
      reason: "inline-application-view"
    };
    return nativeRender();
  }

  const overlayApplication = isOverlayApplication(app, targetHost, originContext);
  const embedded = isEmbeddedApplicationOfContext(app, originContext);
  const alreadyManaged = isManagedByHost(app, targetHost);
  if (
    isNativeFoundryUIApplication(app) &&
    !alreadyManaged &&
    !embedded &&
    !(
      (app?.isPopout === true || getTabbedPresentation(app) === "popup" ||
        getTabbedPresentation(app) === "tab") &&
      hasManagedOriginatingApplication(originContext)
    )
  ) {
    return nativeRender();
  }
  // A popup created with renderChild() by a Tabbed application is technically
  // already managed through its parent. It still needs to escape that parent's
  // stacking context and clipping region, so route overlays to the host layer.
  if (alreadyManaged && !embedded && !overlayApplication) return nativeRender();

  // Resolve the internal navigation owner before the "already rendered"
  // native-window shortcut. A Journal sheet can already be rendered without
  // being embedded in MEJ's DOM; MEJ must still get the opportunity to switch
  // its own active entry instead of letting that sheet escape to Foundry.
  const isStandaloneMEJPageEditor =
    app?.[MEJ_STANDALONE_PAGE_EDITOR] === true ||
    isStandaloneJournalPageEditor(app, targetHost);
  const internalNavigation = isStandaloneMEJPageEditor
    ? null
    : findInternalNavigationOwner(app, originContext);

  // Existing overlay singletons (especially Foundry's FilePicker) are often
  // already rendered in the primary workspace when an action inside Tabbed
  // opens them again. Reparent those utility windows into the originating
  // host rather than treating their previous native render as an ownership
  // decision. Ordinary already-open document sheets remain native unless an
  // explicit composite owner such as MEJ claims the navigation.
  if (
    app.rendered &&
    !isStandaloneMEJPageEditor &&
    !embedded &&
    !app.parent &&
    !overlayApplication &&
    !internalNavigation?.verifyMEJNavigation
  ) return nativeRender();

  // MEJ can render a newly-created Journal sheet inside its own DOM. That
  // makes the sheet look "embedded" to the generic ownership test, but the
  // journal is still meant to be navigated through EnhancedJournal.open().
  // Its navigation contract takes priority over ordinary sheet adoption.
  if (internalNavigation?.verifyMEJNavigation) {
    try {
      const navigationResult = await routeInternalNavigation(app, internalNavigation);
      if (navigationResult) {
        releaseModalShieldsForOrigin(targetHost, originContext);
        return navigationResult;
      }
      console.warn(
        "[" + MODULE_ID + "] O Monk's Enhanced Journal não confirmou a navegação para o Journal criado; a ficha seguirá pelo roteamento normal do Tabbed Foundry.",
        getMEJNavigationDiagnostics(
          internalNavigation.sourceApp,
          internalNavigation.targetDocument,
          app,
          embedded
        )
      );
    } catch (error) {
      console.error(
        "[" + MODULE_ID + "] A navegação interna do Journal falhou; usando a abertura normal no Tabbed Foundry.",
        error
      );
    }
  }

  if (
    app.parent &&
    isManagedByHost(app.parent, targetHost) &&
    !overlayApplication
  ) {
    rememberOwnedApplication(app, targetHost, originContext);
    return nativeRender();
  }

  if (!embedded && internalNavigation && !internalNavigation.verifyMEJNavigation) {
    try {
      const navigationResult = await routeInternalNavigation(app, internalNavigation);
      if (navigationResult) return navigationResult;
    } catch (error) {
      console.error(
        "[" + MODULE_ID + "] A navegação interna da aplicação falhou; usando a abertura normal no Tabbed Foundry.",
        error
      );
    }
  }

  if (!disableGlobalModalForTabbedDialog(app)) return nativeRender();

  if (pendingRoutes.has(app)) return pendingRoutes.get(app);

  const route = (async () => {
    try {
      if (overlayApplication) {
        await targetHost._enqueueTransition(async () => {
          if (app.parent === targetHost) {
            app.element?.classList.add(POPUP_CLASS);
            app.bringToFront?.();
            targetHost.bringToFront();
            return app;
          }

          // Detach a nested popup from its source application before attaching
          // it directly to the host. Otherwise the source tab's stacking
          // context (and overflow clipping) keeps the popup behind the pane tabs.
          const previousParent = app.parent;
          await targetHost.ensureDetachedWindow();
          hostChildRenderInProgress.add(app);
          try {
            await targetHost.renderChild(app, options);
          } finally {
            hostChildRenderInProgress.delete(app);
          }
          if (
            previousParent &&
            previousParent !== targetHost &&
            previousParent.children?.get(app.id) === app
          ) previousParent.children.delete(app.id);

          app.element?.classList.add(POPUP_CLASS);
          rememberOwnedApplication(app, targetHost, originContext);
          addLocalModalShield(app, targetHost);
          app.bringToFront?.();
          targetHost.bringToFront();
          return app;
        });
      } else {
        // Normal Document-backed tabs also enter ApplicationV2.render() again
        // through the host's renderChild() call inside adopt(). Keep the same
        // re-entry guard used for overlays, or the nested render can await the
        // outer pendingRoutes Promise that is waiting for adopt() to finish.
        hostChildRenderInProgress.add(app);
        try {
          await targetHost.adopt(app, options);
        } finally {
          hostChildRenderInProgress.delete(app);
        }
        rememberOwnedApplication(app, targetHost, originContext);
      }
      return app;
    } catch (error) {
      app.element?.classList.remove(POPUP_CLASS);
      removeLocalModalShield(app);
      restoreDialogModalOption(app);
      console.error("[" + MODULE_ID + "] Falha ao encaminhar uma aplicação para o Tabbed Foundry.", error);
      if (isManagedByHost(app, targetHost)) {
        targetHost.release(app.id, { restorePosition: false });
      }
      return nativeRender();
    }
  })();

  pendingRoutes.set(app, route);
  try {
    return await route;
  } finally {
    pendingRoutes.delete(app);
  }
}

function installApplicationCapture() {
  if (!ApplicationV2 || !game.modules.get("lib-wrapper")?.active || typeof libWrapper === "undefined") {
    console.warn("[" + MODULE_ID + "] ApplicationV2 ou libWrapper indisponível; roteamento automático não instalado.");
    return false;
  }

  try {
    libWrapper.register(
      MODULE_ID,
      "foundry.applications.api.ApplicationV2.prototype.render",
      function (wrapped, options = {}, legacyOptions = {}) {
        // ApplicationV2.renderChild() re-enters this wrapper for the child.
        // That inner render is the operation the outer routing promise is
        // waiting for, so it must reach Foundry's renderer directly.
        if (hostChildRenderInProgress.has(this) && findHostInParentChain(this)) {
          return wrapped(options, legacyOptions);
        }
        if (isTabbedHost(this)) return wrapped(options, legacyOptions);
        if (isRegisteredNativeApplication(this) || getTabbedPresentation(this) === "native") {
          lastRoutingDecision = {
            build: ROUTER_BUILD,
            type: "native",
            application: this?.constructor?.name ?? "Unknown",
            activeHost: activeTabbedContext?.host?.id ?? null,
            reason: isRegisteredNativeApplication(this)
              ? "application-registered-to-remain-native"
              : "application-explicitly-kept-native"
          };
          return wrapped(options, legacyOptions);
        }
        // Monk's Enhanced Journal 14.02 calls removeDuplicateTabs before it
        // initializes tabs.active. Apply the compatibility shim inside this
        // existing central wrapper instead of registering another wrapper
        // for ApplicationV2.prototype.render under the same module ID.
        if (this?.id === "MonksEnhancedJournal" || this?.constructor?.name === "EnhancedJournal") {
          const compatibility = game[Symbol.for("tabbed-foundry.integrations")]?.mejCompatibility;
          compatibility?.applyDuplicateTabsOrder?.(this);
          compatibility?.applyNavigationPromise?.(this);
          compatibility?.applySubsheetRenderLifecycle?.(this);
        }

        const context = getOwnerContext(this);
        const alreadyManagedChild = Boolean(
          context?.host &&
          this.parent &&
          isManagedByHost(this, context.host)
        );
        const shouldRouteManagedChildAsOverlay = alreadyManagedChild &&
          isOverlayApplication(this, context.host, context);
        if (
          !context?.host ||
          (alreadyManagedChild && !shouldRouteManagedChildAsOverlay)
        ) {
          lastRoutingDecision = {
            build: ROUTER_BUILD,
            type: "native",
            application: this?.constructor?.name ?? "Unknown",
            applicationDocument: getApplicationDocument(this)?.URL ?? null,
            activeHost: activeTabbedContext?.host?.id ?? null,
            reason: context?.host
              ? "already-parented-outside-managed-host"
              : "no-tabbed-owner-context"
          };
          return wrapped(options, legacyOptions);
        }

        lastRoutingDecision = {
          build: ROUTER_BUILD,
          type: "tabbed",
          application: this?.constructor?.name ?? "Unknown",
          host: context.host.id,
          sourceDocumentMatches: getApplicationDocument(this) === context.document
        };

        const renderOptions = typeof options === "boolean"
          ? { ...(legacyOptions ?? {}), force: options }
          : { ...(options ?? {}), ...(legacyOptions ?? {}) };

        return routeApplication(
          this,
          context.host,
          renderOptions,
          context,
          () => wrapped(options, legacyOptions)
        );
      },
      "MIXED"
    );
    popupCaptureInstalled = true;
    game[Symbol.for("tabbed-foundry.applicationv2-router-installed")] = true;
  } catch (error) {
    console.error("[" + MODULE_ID + "] Não foi possível instalar o roteador ApplicationV2.", error);
    return false;
  }
  return true;
}

function getLegacyApplicationElement(app) {
  const candidate = app?.element ?? app?._element;
  if (!candidate) return null;
  if (candidate.nodeType === 1) return candidate;
  return candidate[0]?.nodeType === 1 ? candidate[0] : null;
}

function getLegacyOverlayContainer(targetHost) {
  const hostElement = targetHost?.element;
  const content = hostElement?.querySelector?.(":scope > .window-content") ??
    hostElement?.querySelector?.(".window-content");
  if (!content) return null;

  let overlay = content.querySelector?.(":scope > .tabbed-foundry-legacy-overlays");
  if (!overlay) {
    overlay = content.ownerDocument.createElement("div");
    overlay.className = "tabbed-foundry-legacy-overlays";
    overlay.setAttribute("aria-label", "Janelas legadas do Tabbed Foundry");
    content.appendChild(overlay);
  }
  return overlay;
}

function registerLegacyHostCleanup(targetHost) {
  if (!targetHost || legacyHostCleanup.has(targetHost)) return;
  legacyHostCleanup.add(targetHost);
  targetHost.addEventListener?.("close", () => {
    const apps = legacyApplicationsByHost.get(targetHost);
    if (!apps) return;
    for (const app of [...apps]) {
      try {
        if (app?.rendered) app.close?.();
      } catch (error) {
        console.warn("[" + MODULE_ID + "] Não foi possível fechar uma aplicação V1 pertencente ao host.", error);
      }
      legacyApplicationOwners.delete(app);
    }
    apps.clear();
    legacyApplicationsByHost.delete(targetHost);
  }, { once: true });
}

function moveLegacyApplicationToHost(app, targetHost) {
  if (!app || !targetHost?.rendered) return false;
  const root = getLegacyApplicationElement(app);
  const overlay = getLegacyOverlayContainer(targetHost);
  if (!root || !overlay) return false;

  if (root.parentElement !== overlay) overlay.appendChild(root);

  const rect = overlay.getBoundingClientRect();
  const width = Number(app.position?.width) || root.offsetWidth || 480;
  const height = Number(app.position?.height) || root.offsetHeight || 360;
  const left = Math.max(8, Math.round((rect.width - width) / 2));
  const top = Math.max(48, Math.round((rect.height - height) / 2));

  root.classList.add("tabbed-foundry-legacy-child");
  root.style.setProperty("position", "absolute", "important");
  root.style.setProperty("left", left + "px", "important");
  root.style.setProperty("top", top + "px", "important");
  root.style.setProperty("z-index", String(legacyZIndex++), "important");
  root.style.setProperty("pointer-events", "auto", "important");
  root.style.setProperty("margin", "0", "important");

  legacyApplicationOwners.set(app, targetHost);
  let apps = legacyApplicationsByHost.get(targetHost);
  if (!apps) {
    apps = new Set();
    legacyApplicationsByHost.set(targetHost, apps);
  }
  apps.add(app);
  registerLegacyHostCleanup(targetHost);
  targetHost.bringToFront?.();
  return true;
}

function installLegacyApplicationCapture() {
  if (
    !ApplicationV1?.prototype ||
    typeof ApplicationV1.prototype.render !== "function" ||
    !game.modules.get("lib-wrapper")?.active ||
    typeof libWrapper === "undefined"
  ) {
    console.warn("[" + MODULE_ID + "] ApplicationV1 ou libWrapper indisponível; janelas legadas manterão o comportamento nativo.");
    return false;
  }

  try {
    libWrapper.register(
      MODULE_ID,
      "foundry.appv1.api.Application.prototype.render",
      function (wrapped, force = false, options = {}) {
        const existingOwner = legacyApplicationOwners.get(this);
        const context = existingOwner?.rendered
          ? { host: existingOwner, sourceApps: [this], explicitlyOwned: true }
          : getOwnerContext(this);
        const wasRendered = Boolean(this.rendered);
        const shouldCapture = existingOwner?.rendered === true ||
          hasManagedOriginatingApplication(context);
        const result = wrapped(force, options);

        lastRoutingDecision = {
          build: ROUTER_BUILD,
          type: shouldCapture && context?.host?.rendered &&
            (!wasRendered || existingOwner === context.host) ? "tabbed-v1" : "native-v1",
          application: this?.constructor?.name ?? "Unknown",
          host: context?.host?.id ?? existingOwner?.id ?? null,
          originVerified: shouldCapture,
          elementFound: Boolean(getLegacyApplicationElement(this))
        };

        // Capture first-time legacy windows only when the action has a live,
        // managed Tabbed origin. Existing V1 windows remain with their explicit
        // owner, and a previously-open native V1 app is never stolen.
        if (shouldCapture && context?.host?.rendered &&
            (!wasRendered || existingOwner === context.host)) {
          if (!moveLegacyApplicationToHost(this, context.host)) {
            console.warn(
              "[" + MODULE_ID + "] Aplicação V1 criada a partir do Tabbed, mas seu elemento não pôde ser movido.",
              { application: this, host: context.host }
            );
          }
        }
        return result;
      },
      "MIXED"
    );

    Hooks.on("closeApplicationV1", app => {
      const owner = legacyApplicationOwners.get(app);
      legacyApplicationOwners.delete(app);
      if (owner) legacyApplicationsByHost.get(owner)?.delete(app);
    });

    legacyCaptureInstalled = true;
  } catch (error) {
    console.error("[" + MODULE_ID + "] Não foi possível instalar o roteador ApplicationV1.", error);
    return false;
  }
  return true;
}

function getOwnerContextFromTarget(doc, target) {
  if (!doc || !target) return null;
  for (const host of getTabbedHosts()) {
    const sourceApp = findSourceApplication(host, doc, {
      type: "contextmenu",
      target,
      composedPath: () => [target]
    });
    if (sourceApp) return { host, document: doc, sourceApps: [sourceApp] };
  }
  const current = interactionContexts.get(doc);
  if (current?.host?.rendered) return current;
  const host = getHostForDocument(doc);
  return host ? { host, document: doc, sourceApps: [] } : null;
}

function installContextMenuCapture() {
  if (!ContextMenu?.prototype || typeof ContextMenu.prototype.render !== "function") {
    console.warn("[" + MODULE_ID + "] ContextMenu indisponível; os menus manterão o comportamento nativo.");
    return false;
  }

  try {
    libWrapper.register(
      MODULE_ID,
      "foundry.applications.ux.ContextMenu.prototype.render",
      function (wrapped, target, options = {}) {
        const doc = target?.ownerDocument ?? this.element?.ownerDocument;
        const context = getOwnerContextFromTarget(doc, target);
        if (context) contextMenuOwners.set(this, context);
        else contextMenuOwners.delete(this);

        const result = wrapped(target, options);
        const remember = () => {
          const owner = contextMenuOwners.get(this);
          if (owner && this.element) contextMenuElementOwners.set(this.element, owner);
          else if (this.element) contextMenuElementOwners.delete(this.element);
        };

        if (result && typeof result.then === "function") {
          return result.then(value => {
            remember();
            return value;
          });
        }
        remember();
        return result;
      },
      "MIXED"
    );

    // This is the documented v14 activation lifecycle method. The older
    // _onClickItem name does not exist on the v14 ContextMenu class.
    if (typeof ContextMenu.prototype._onActivate === "function") {
      libWrapper.register(
        MODULE_ID,
        "foundry.applications.ux.ContextMenu.prototype._onActivate",
        function (wrapped, event, ...args) {
          const context = contextMenuOwners.get(this);
          const doc = event?.target?.ownerDocument ?? context?.document;
          if (context) restoreInteractionContext(context, doc);
          return wrapped(event, ...args);
        },
        "MIXED"
      );
    }

    contextMenuCaptureInstalled = true;
  } catch (error) {
    console.error("[" + MODULE_ID + "] Não foi possível instalar a captura de ContextMenu; o comportamento nativo foi preservado.", error);
    return false;
  }
  return true;
}

function bindHostDocumentIfReady(targetHost, doc) {
  if (!targetHost?.rendered || !doc) return;
  // renderApplicationV2 may run before Foundry assigns windowId. The owner
  // document itself is already authoritative once it differs from the main
  // workspace document; avoid binding the host's initial primary render.
  if (!targetHost.window?.windowId && doc === globalThis.document) return;
  bindHostDocument(targetHost, doc);
}

function installLifecycleHooks() {
  Hooks.on("renderApplicationV2", (app, element) => {
    if (isRegisteredNativeApplication(app) || getTabbedPresentation(app) === "native") return;
    const doc = element?.ownerDocument ?? getApplicationDocument(app);
    if (isTabbedHost(app)) {
      bindHostDocumentIfReady(app, doc);
      return;
    }

    // Recovery is deliberately provenance-gated. Sharing a Document with a
    // Tabbed host is not sufficient: the render must still be attributable to
    // a live application inside that host.
    if (!(app instanceof ApplicationV2) || app?.parent) return;
    const context = getOwnerContext(app);
    const host = context?.host;
    if (
      !host ||
      !hasManagedOriginatingApplication(context) ||
      (isNativeFoundryUIApplication(app) && app?.isPopout !== true) ||
      isInternalJournalPageView(app, host) ||
      isManagedByHost(app, host)
    ) return;

    Promise.resolve().then(async () => {
      if (!app.rendered || app.parent || isManagedByHost(app, host)) return;
      try {
        if (isOverlayApplication(app, host, context)) {
          await host.renderChild(app, {});
          app.element?.classList.add(POPUP_CLASS);
        } else {
          await host.adopt(app, {});
        }
        rememberOwnedApplication(app, host, context);
        host.bringToFront();
      } catch (error) {
        console.warn("[" + MODULE_ID + "] Não foi possível recuperar uma aplicação renderizada fora do encaminhamento.", error);
      }
    });
  });

  Hooks.on("openDetachedWindow", (windowId, win) => {
    const host = findHostForWindow(windowId, win?.document);
    if (host) bindHostDocumentIfReady(host, win?.document);
  });

  Hooks.on("closeDetachedWindow", (windowId, win) => {
    const host = findHostForWindow(windowId, win?.document);
    if (host && win?.document) unbindHostFromDocument(host, win.document);
  });

  Hooks.on("closeApplicationV2", app => {
    applicationOwners.delete(app);
    applicationOriginContexts.delete(app);
    removeLocalModalShield(app);
    if (modalOptionOverrides.has(app)) restoreDialogModalOption(app);
  });
}

Hooks.once("setup", () => {
  // The popup router changes application rendering and ContextMenu behavior.
  // Install it only after Foundry has initialized the connected user's role.
  if (game.user?.role !== CONST.USER_ROLES.GAMEMASTER) return;

  game[Symbol.for("tabbed-foundry.close-host-session")] = cleanupHostSession;
  game[Symbol.for("tabbed-foundry.set-application-owner")] = (app, targetHost) => {
    if (!app) return false;
    if (targetHost?.rendered) {
      applicationOwners.set(app, targetHost);
      const origin = applicationOriginContexts.get(app);
      if (origin) applicationOriginContexts.set(app, { ...origin, host: targetHost });
    } else {
      applicationOwners.delete(app);
      applicationOriginContexts.delete(app);
      // Detaching a floating DialogV2 removes it from its former host. Release
      // its local modal shield and restore the original modal option so the
      // detached window no longer leaves the old Tabbed workspace blocked.
      removeLocalModalShield(app);
      if (modalOptionOverrides.has(app)) restoreDialogModalOption(app);
    }
    return true;
  };
  game[Symbol.for("tabbed-foundry.bind-host-document")] = (targetHost, doc) => {
    if (!targetHost?.rendered || !doc) return false;
    bindHostDocument(targetHost, doc);
    return true;
  };

  installApplicationCapture();
  installLegacyApplicationCapture();
  installContextMenuCapture();
  installLifecycleHooks();
});

Hooks.once("ready", () => {
  if (game.user?.role !== CONST.USER_ROLES.GAMEMASTER) return;
  const module = game.modules.get(MODULE_ID);
  if (!module) return;
  module.api = module.api ?? {};
  Object.defineProperty(module.api, "popupCaptureInstalled", {
    configurable: true,
    enumerable: true,
    get: () => popupCaptureInstalled
  });
  Object.defineProperty(module.api, "contextMenuCaptureInstalled", {
    configurable: true,
    enumerable: true,
    get: () => contextMenuCaptureInstalled
  });
  Object.defineProperty(module.api, "legacyCaptureInstalled", {
    configurable: true,
    enumerable: true,
    get: () => legacyCaptureInstalled
  });
  Object.defineProperty(module.api, "ownershipRouting", {
    configurable: true,
    enumerable: true,
    value: Object.freeze({
      build: ROUTER_BUILD,
      strategy: "cross-document-interaction-ownership",
      crossDocumentOwnership: true,
      applicationV2: popupCaptureInstalled,
      applicationV1: legacyCaptureInstalled,
      contextMenu: contextMenuCaptureInstalled
    })
  });
  module.api.getRoutingDiagnostics = () => ({
    build: ROUTER_BUILD,
    activeHost: getActiveTabbedContext()?.host?.id ?? null,
    activeDocumentUrl: getActiveTabbedContext()?.document?.URL ?? null,
    popupCaptureInstalled,
    legacyCaptureInstalled,
    contextMenuCaptureInstalled,
    boundDocuments: [...documentBindingEntries].map(({ doc, binding }) => ({
      url: doc?.URL ?? null,
      hostIds: [...binding.hosts].map(boundHost => boundHost?.id ?? null),
      listenerCount: INTERACTION_EVENTS.length,
      listenerInstalled: Boolean(binding.listener)
    })),
    detachedWindowHostIds: [...detachedWindowHosts.entries()].map(([windowId, owner]) => ({
      windowId,
      hostId: owner?.id ?? null
    })),
    lastInteractionWasPrimary,
    lastDecision: lastRoutingDecision ? { ...lastRoutingDecision } : null
  });
  console.info("[" + MODULE_ID + "] Interface ownership router loaded.", {
    build: ROUTER_BUILD,
    applicationV2: popupCaptureInstalled,
    applicationV1: legacyCaptureInstalled,
    contextMenu: contextMenuCaptureInstalled
  });
});
