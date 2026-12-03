/**
 * Route new ApplicationV2 instances opened from any Tabbed child into the
 * owning detached host. The origin is tracked globally from user interaction
 * in each host document, not from module-specific action handlers.
 */
const MODULE_ID = "tabbed-foundry";
const POPUP_CLASS = "tabbed-foundry-popup";

const { ApplicationV2, DialogV2 } = foundry.applications.api;
const ContextMenu = foundry.applications.ux?.ContextMenu;
const popupRenderBypass = new WeakSet();
const contextMenuOrigins = new WeakMap();
const contextMenuElementOrigins = new WeakMap();
const boundDocuments = new WeakMap();
const documentBindings = new Set();
const INTERACTION_EVENTS = ["pointerdown", "pointerup", "click", "dblclick", "contextmenu", "keydown", "keyup", "focusin", "submit", "change", "dragstart", "drop"];

let activeInteractionContext = null;
let popupCaptureInstalled = false;
let contextMenuCaptureInstalled = false;

function getTabbedHosts() {
  const api = game.modules.get(MODULE_ID)?.api;
  if (!api) return [];
  const registered = Array.isArray(api.instances) ? api.instances : [];
  const candidates = new Set(registered);
  if (api.host) candidates.add(api.host);
  return [...candidates].filter(candidate => candidate?.rendered);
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

function findSourceApplication(targetHost, doc, event) {
  const applications = [...getManagedApplications(targetHost)].filter(app => {
    const element = app?.element;
    return app?.rendered &&
      element &&
      element.ownerDocument === doc &&
      !element.hidden;
  });
  if (applications.length === 0) return null;

  const path = typeof event?.composedPath === "function" ? event.composedPath() : [];
  const targets = [...path];
  if (event?.target) targets.push(event.target);
  if (event?.type === "keydown" && doc.activeElement) targets.push(doc.activeElement);

  for (const node of targets) {
    const match = applications.find(app => app.element === node);
    if (match) return match;
  }

  const target = event?.target;
  const containing = applications.filter(app => app.element.contains?.(target));
  if (containing.length <= 1) return containing[0] ?? null;

  // If nested applications share a DOM subtree, choose the most specific one
  // containing the event target rather than the outer application.
  return containing.find(candidate =>
    !containing.some(other =>
      other !== candidate && candidate.element.contains?.(other.element)
    )
  ) ?? containing[0];
}

function setInteractionContext(targetHost, sourceApp, doc) {
  if (!targetHost || !sourceApp || !doc) return;
  activeInteractionContext = {
    host: targetHost,
    document: doc,
    sourceApps: [sourceApp]
  };
}

function findInteractionContextForTarget(doc, target, event = null) {
  if (!doc || !target) return null;

  for (const targetHost of getTabbedHosts()) {
    if (targetHost.element?.ownerDocument !== doc) continue;
    const sourceApp = findSourceApplication(targetHost, doc, {
      type: event?.type ?? "contextmenu",
      target,
      composedPath: () => event?.composedPath?.() ?? [target]
    });
    if (sourceApp) {
      return {
        host: targetHost,
        document: doc,
        sourceApps: [sourceApp]
      };
    }
  }

  const current = getActiveInteractionContext();
  return current?.document === doc ? current : null;
}

function findContextMenuOrigin(event, doc) {
  const path = typeof event?.composedPath === "function" ? event.composedPath() : [];
  const targets = [...path];
  if (event?.target) targets.push(event.target);

  for (const node of targets) {
    const origin = contextMenuElementOrigins.get(node);
    if (origin?.document === doc) return origin;
  }
  return null;
}

function rememberContextMenuElement(menu, origin) {
  if (!menu || !origin) return;
  contextMenuOrigins.set(menu, origin);
  const element = menu.element;
  if (element) contextMenuElementOrigins.set(element, origin);
}

function restoreInteractionContext(context, doc) {
  if (
    context?.document !== doc ||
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
  if (sourceApps.length === 0) return false;

  activeInteractionContext = { ...context, sourceApps };
  return true;
}


function clearInteractionContext(doc = null) {
  if (!doc || activeInteractionContext?.document === doc) {
    activeInteractionContext = null;
  }
}

function getActiveInteractionContext() {
  const context = activeInteractionContext;
  if (!context) return null;

  const { host, document: doc } = context;
  if (!host?.rendered || !getTabbedHosts().includes(host)) {
    clearInteractionContext(doc);
    return null;
  }
  if (!doc || host.element?.ownerDocument !== doc) {
    clearInteractionContext(doc);
    return null;
  }
  if (typeof doc.hasFocus === "function" && !doc.hasFocus()) {
    clearInteractionContext(doc);
    return null;
  }

  const managed = getManagedApplications(host);
  context.sourceApps = (context.sourceApps ?? []).filter(app =>
    app?.rendered &&
    app.element?.ownerDocument === doc &&
    !app.element?.hidden &&
    managed.has(app)
  );
  if (context.sourceApps.length === 0) {
    clearInteractionContext(doc);
    return null;
  }
  return context;
}

function rememberRoutedApplication(targetHost, app, originContext) {
  // An application may finish rendering after the user has already interacted
  // with a different app/window. Only extend the exact interaction context
  // that initiated this render; never attach it to a newer unrelated context.
  const context = activeInteractionContext;
  if (
    !originContext ||
    context !== originContext ||
    context.host !== targetHost ||
    context.document !== app?.element?.ownerDocument
  ) return;

  context.sourceApps = [
    app,
    ...(context.sourceApps ?? []).filter(source => source !== app)
  ];
}

function isEmbeddedApplicationOfContext(app, originContext) {
  const element = app?.element;
  const doc = originContext?.document;
  if (!element || !doc || element.ownerDocument !== doc) return false;

  return (originContext.sourceApps ?? []).some(sourceApp =>
    sourceApp &&
    sourceApp !== app &&
    sourceApp?.rendered &&
    sourceApp.element?.ownerDocument === doc &&
    sourceApp.element !== element &&
    sourceApp.element.contains?.(element)
  );
}

function getApplicationDocument(app) {
  return app?.document ?? app?.object ?? app?.options?.document ?? null;
}

function getConfiguredApplicationId(app) {
  return app?.options?.id ?? app?.constructor?.DEFAULT_OPTIONS?.id ?? null;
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

function findInternalNavigationOwner(app, originContext) {
  const sourceApps = originContext?.sourceApps ?? [];
  const targetDocument = getApplicationDocument(app);
  const managedApplications = getManagedApplications(originContext?.host);

  for (const sourceApp of sourceApps) {
    if (!sourceApp?.rendered || sourceApp === app) continue;
    if (!managedApplications.has(sourceApp)) continue;
    if (typeof sourceApp.open !== "function") continue;

    // Composite applications often use a factory-like flow: create another
    // instance, await render(), then call open(document). Reuse the visible
    // instance instead of creating another Tabbed tab.
    const sameClass = sourceApp.constructor === app.constructor;
    const sourceId = getConfiguredApplicationId(sourceApp);
    const targetId = getConfiguredApplicationId(app);
    const sameConfiguredIdentity = sourceId === targetId;
    if (sameClass && sameConfiguredIdentity) {
      return { type: "reuse", sourceApp };
    }

    // Some applications represent an embedded document (such as a page inside
    // a JournalEntry) as another ApplicationV2. Let the owning app navigate to
    // that child document instead of adopting it as an independent tab.
    const sourceDocument = getApplicationDocument(sourceApp);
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

async function routeInternalNavigation(app, navigation) {
  if (!navigation) return null;
  if (navigation.type === "reuse") return navigation.sourceApp;

  const sourceApp = navigation.sourceApp;
  const applicationOptions = { ...(app?.options ?? {}) };
  if (typeof sourceApp.open === "function") {
    await sourceApp.open(
      navigation.targetDocument,
      applicationOptions.newtab,
      applicationOptions
    );
    return sourceApp;
  }
  return null;
}

function unbindHostFromDocument(targetHost, doc) {
  const binding = boundDocuments.get(doc);
  if (!binding || !binding.hosts.has(targetHost)) return;

  binding.hosts.delete(targetHost);
  if (activeInteractionContext?.host === targetHost && activeInteractionContext.document === doc) {
    clearInteractionContext(doc);
  }
  if (binding.hosts.size > 0) return;

  for (const type of INTERACTION_EVENTS) {
    doc.removeEventListener(type, binding.listener, true);
  }
  binding.view?.removeEventListener?.("blur", binding.onBlur);
  boundDocuments.delete(doc);
  for (const entry of documentBindings) {
    if (entry.doc === doc) {
      documentBindings.delete(entry);
      break;
    }
  }
}

function unbindDocument(doc) {
  const binding = boundDocuments.get(doc);
  if (!binding) return;
  for (const targetHost of [...binding.hosts]) {
    unbindHostFromDocument(targetHost, doc);
  }
}

function bindHostDocument(targetHost, doc) {
  if (!targetHost || !doc) return;

  // A detached host moves from the main workspace Document to its own
  // Electron Document. Remove only this host from its former document; another
  // Tabbed session may still be using that same document.
  for (const entry of [...documentBindings]) {
    if (entry.binding.hosts.has(targetHost) && entry.doc !== doc) {
      unbindHostFromDocument(targetHost, entry.doc);
    }
  }

  let binding = boundDocuments.get(doc);
  if (binding) {
    binding.hosts.add(targetHost);
    return;
  }

  const hosts = new Set([targetHost]);
  const listener = (event) => {
    // Foundry context menus can be rendered in a portal outside the source
    // application's element (especially when fixed=true). Restore the owner
    // recorded when the ContextMenu was rendered instead of losing the origin
    // when the user clicks a menu item.
    const menuOrigin = findContextMenuOrigin(event, doc);
    if (menuOrigin && restoreInteractionContext(menuOrigin, doc)) return;

    let origin = null;
    for (const candidate of hosts) {
      if (!candidate?.rendered || candidate.element?.ownerDocument !== doc) continue;
      const sourceApp = findSourceApplication(candidate, doc, event);
      if (sourceApp) {
        origin = { host: candidate, sourceApp };
        break;
      }
    }

    if (origin) {
      setInteractionContext(origin.host, origin.sourceApp, doc);
    } else {
      // A click on Tabbed chrome or on another native Foundry application
      // intentionally changes the origin. Context-menu portal clicks are the
      // exception handled above.
      clearInteractionContext(doc);
    }
  };

  const view = doc.defaultView;
  const onBlur = () => clearInteractionContext(doc);
  for (const type of INTERACTION_EVENTS) {
    doc.addEventListener(type, listener, true);
  }
  view?.addEventListener?.("blur", onBlur);

  binding = { hosts, listener, view, onBlur };
  boundDocuments.set(doc, binding);
  documentBindings.add({ doc, binding });
}

function unbindDetachedHost(windowId, win) {
  let doc;
  try {
    doc = win?.document;
  } catch (_error) {
    return;
  }
  if (!doc) return;

  const targetHost = getTabbedHosts().find(candidate =>
    candidate.window?.windowId === windowId
  );
  if (targetHost) unbindHostFromDocument(targetHost, doc);
}

function normalizeRenderOptions(options, legacyOptions) {
  if (typeof options === "boolean") return { ...(legacyOptions ?? {}), force: options };
  return { ...(options ?? {}), ...(legacyOptions ?? {}) };
}

const OVERLAY_APPLICATIONS = new Set([
  "FilePicker",
  "ImagePopout",
  "FormulaEditor",
  "DocumentSheetConfig",
  "PermissionConfig",
  "ShapeConfig",
  "CombatTrackerConfig",
  "CompendiumArtConfig",
  "RollResolver"
]);

function isOverlayApplication(app) {
  return app instanceof DialogV2 || OVERLAY_APPLICATIONS.has(app?.constructor?.name);
}

function renderApplicationInHost(app, targetHost, options, nativeRender, originContext) {
  if (!(app instanceof ApplicationV2) || popupRenderBypass.has(app) || !targetHost?.rendered) {
    return nativeRender();
  }

  // An ApplicationV2 may be rendered as an embedded sheet inside another
  // application's DOM without being registered as a renderChild. When that
  // embedded sheet is explicitly opened again (for example, Monk's "Edit
  // Page"), move it into the Tabbed workspace instead of letting ApplicationV2
  // detach it into Foundry's main document.
  const embeddedInOrigin = isEmbeddedApplicationOfContext(app, originContext);

  // Already-open applications and applications owned by another parent are
  // refreshes/transfers, not new windows originating from this interaction.
  if (app.parent || (app.rendered && !embeddedInOrigin)) return nativeRender();

  // A rendered application physically embedded in another app's DOM is an
  // explicit request to open that sheet/window again. Promote it to Tabbed
  // before applying the composite-navigation rule; otherwise a parent app's
  // generic open(document) method could swallow an Edit action.
  if (!embeddedInOrigin) {
    const internalNavigation = findInternalNavigationOwner(app, originContext);
    if (internalNavigation) {
      return routeInternalNavigation(app, internalNavigation);
    }
  }

  // Document sheets and other ordinary applications become first-class tabs.
  // Dialogs and known transient utility windows remain overlays in the same
  // host, above the currently active tab.
  if (!isOverlayApplication(app)) {
    popupRenderBypass.add(app);
    return Promise.resolve(targetHost.adopt(app, options))
      .then(result => {
        rememberRoutedApplication(targetHost, app, originContext);
        return result;
      })
      .finally(() => popupRenderBypass.delete(app));
  }

  return targetHost._enqueueTransition(async () => {
    if (app.parent || app.rendered) return app;
    await targetHost.ensureDetachedWindow();
    if (!targetHost.rendered) return nativeRender();

    popupRenderBypass.add(app);
    try {
      await targetHost.renderChild(app, options);
      app.element?.classList.add(POPUP_CLASS);
      rememberRoutedApplication(targetHost, app, originContext);
      targetHost.bringToFront();
      return app;
    } catch (error) {
      app.element?.classList.remove(POPUP_CLASS);
      throw error;
    } finally {
      popupRenderBypass.delete(app);
    }
  });
}

function installContextMenuCapture() {
  if (!ContextMenu?.prototype || typeof ContextMenu.prototype.render !== "function") {
    console.warn("[" + MODULE_ID + "] ContextMenu indisponível; menus de contexto continuam com o comportamento nativo.");
    return false;
  }

  try {
    libWrapper.register(
      MODULE_ID,
      "foundry.applications.ux.ContextMenu.prototype.render",
      function (wrapped, target, options = {}) {
        const doc = target?.ownerDocument ?? this.element?.ownerDocument;
        const origin = findInteractionContextForTarget(doc, target);
        if (origin) contextMenuOrigins.set(this, origin);
        else contextMenuOrigins.delete(this);

        const result = wrapped(target, options);
        const remember = () => {
          const context = contextMenuOrigins.get(this);
          if (context) rememberContextMenuElement(this, context);
          else if (this.element) contextMenuElementOrigins.delete(this.element);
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

    // ContextMenu.render may be called by custom implementations which do not
    // expose the target on the render call. Preserve the mapped origin for the
    // duration of each menu-item callback as a second, direct safeguard.
    if (typeof ContextMenu.prototype._onClickItem === "function") {
      libWrapper.register(
        MODULE_ID,
        "foundry.applications.ux.ContextMenu.prototype._onClickItem",
        function (wrapped, event, ...args) {
          const origin = contextMenuOrigins.get(this);
          if (origin) restoreInteractionContext(origin, event?.target?.ownerDocument ?? origin.document);
          return wrapped(event, ...args);
        },
        "MIXED"
      );
    }

    contextMenuCaptureInstalled = true;
  } catch (error) {
    console.error("[" + MODULE_ID + "] Não foi possível instalar a captura de menus de contexto; o comportamento nativo foi preservado.", error);
    return false;
  }

  console.info("[" + MODULE_ID + "] Captura de origem para menus de contexto instalada.");
  return true;
}

function installPopupCapture() {
  if (!ApplicationV2 || !DialogV2 || !game.modules.get("lib-wrapper")?.active || typeof libWrapper === "undefined") {
    console.warn("[" + MODULE_ID + "] ApplicationV2, DialogV2 ou libWrapper indisponível; pop-ups manterão o comportamento nativo.");
    return false;
  }

  try {
    // This is the single global routing point. The origin comes from document
    // input/focus events, so it survives arbitrary Promise chains and does not
    // depend on whether the source is CombatTracker, a directory, a system UI,
    // or a third-party ApplicationV2.
    libWrapper.register(
      MODULE_ID,
      "foundry.applications.api.ApplicationV2.prototype.render",
      function (wrapped, options = {}, legacyOptions = {}) {
        const origin = getActiveInteractionContext();
        const embeddedInOrigin = origin && isEmbeddedApplicationOfContext(this, origin);
        if (
          !origin ||
          this === origin.host ||
          this.parent ||
          (this.rendered && !embeddedInOrigin) ||
          popupRenderBypass.has(this)
        ) {
          return wrapped(options, legacyOptions);
        }

        const renderOptions = normalizeRenderOptions(options, legacyOptions);
        return renderApplicationInHost(
          this,
          origin.host,
          renderOptions,
          () => wrapped(options, legacyOptions),
          origin
        );
      },
      "MIXED"
    );
    popupCaptureInstalled = true;
  } catch (error) {
    console.error("[" + MODULE_ID + "] Não foi possível instalar a captura global de ApplicationV2; o comportamento nativo foi preservado.", error);
    return false;
  }

  console.info("[" + MODULE_ID + "] Captura global de novas aplicações ApplicationV2 instalada.");
  return true;
}

Hooks.once("init", () => {
  installPopupCapture();
  installContextMenuCapture();

  Hooks.on("renderApplicationV2", (app, element) => {
    if (!getTabbedHosts().includes(app)) return;
    bindHostDocument(app, element?.ownerDocument);
  });

  Hooks.on("openDetachedWindow", (windowId, win) => {
    const targetHost = getTabbedHosts().find(candidate =>
      candidate.window?.windowId === windowId
    );
    if (targetHost) bindHostDocument(targetHost, win?.document);
  });

  Hooks.on("closeDetachedWindow", (windowId, win) => unbindDetachedHost(windowId, win));
});

Hooks.once("ready", () => {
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
});
