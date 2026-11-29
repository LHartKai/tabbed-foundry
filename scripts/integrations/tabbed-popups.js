/**
 * Keep newly opened ApplicationV2 pop-ups from Tabbed children inside the
 * detached host. Existing or already-managed applications keep native renders.
 */
const MODULE_ID = "tabbed-foundry";
const POPUP_CLASS = "tabbed-foundry-popup";

const { ApplicationV2, DialogV2 } = foundry.applications.api;
const popupRenderBypass = new WeakSet();
const boundDocuments = new WeakMap();
const documentBindings = new Set();
let activePopupCapture = null;
let popupCaptureInstalled = false;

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

function findHostForApplication(app, doc) {
  if (!app || !doc) return null;

  // Pop-ups rendered through renderChild are managed children too. Walk the
  // complete child tree so a pop-up can open a second pop-up inside Tabbed.
  return getTabbedHosts().find(candidate =>
    candidate.element?.ownerDocument === doc &&
    getManagedApplications(candidate).has(app)
  ) ?? null;
}

function findHostForCombat(combat) {
  const matches = [];
  for (const candidate of getTabbedHosts()) {
    const tracker = [...getManagedApplications(candidate)].find(app =>
      app?.rendered &&
      app?.constructor?.name === "CombatTracker" &&
      app.viewed === combat
    );
    if (tracker) matches.push({ host: candidate, sourceApp: tracker });
  }

  // Prefer the Tabbed document which currently owns focus when multiple hosts
  // display the same encounter.
  return matches.find(match => {
    const doc = match.sourceApp.element?.ownerDocument;
    return typeof doc?.hasFocus !== "function" || doc.hasFocus();
  }) ?? matches[0] ?? null;
}

function releasePopupCapture(capture) {
  if (!capture || capture.released) return;
  capture.released = true;

  // Async capture scopes may finish out of order. Pop all completed scopes
  // once they reach the top instead of leaving a stale context behind.
  while (activePopupCapture?.released) {
    activePopupCapture = activePopupCapture.previous;
  }
}

function consumePopupCapture(capture) {
  if (!capture) return;
  // The native click listener and the asynchronous action wrapper can both
  // describe the same interaction. Consume all matching scopes together.
  for (let current = capture; current; current = current.previous) {
    if (
      current.host === capture.host &&
      current.sourceApp === capture.sourceApp &&
      current.event === capture.event
    ) {
      current.released = true;
    }
  }
  while (activePopupCapture?.released) {
    activePopupCapture = activePopupCapture.previous;
  }
}

function isCaptureStillValid(capture) {
  const sourceApp = capture?.sourceApp;
  if (!sourceApp) return true;

  const sourceElement = sourceApp.element;
  const doc = sourceElement?.ownerDocument;
  if (!sourceElement || !doc) return false;
  if (sourceElement.hidden) return false;
  if (doc !== capture.host?.element?.ownerDocument) return false;
  if (!getManagedApplications(capture.host).has(sourceApp)) return false;

  // Detached Foundry windows have their own Document. If focus moved to the
  // main workspace while an async action was pending, do not steal its next
  // unrelated ApplicationV2 render into this Tabbed host.
  if (typeof doc.hasFocus === "function" && !doc.hasFocus()) return false;
  return true;
}

function withPopupCaptureContext(targetHost, callback, sourceApp = null, event = null) {
  if (!targetHost) return callback();

  // A subclass action can call the base ApplicationV2 handler with the same
  // event. Reuse only that event's scope, not another pending click from the
  // same application.
  for (let current = activePopupCapture; current; current = current.previous) {
    if (
      !current.released &&
      current.persistent &&
      current.host === targetHost &&
      current.sourceApp === sourceApp &&
      current.event === event
    ) {
      return callback();
    }
  }

  const capture = {
    host: targetHost,
    sourceApp,
    event,
    persistent: true,
    previous: activePopupCapture,
    released: false
  };
  activePopupCapture = capture;

  let result;
  try {
    result = callback();
  } catch (error) {
    releasePopupCapture(capture);
    throw error;
  }

  // Directory actions and other Foundry actions often await document creation
  // before rendering the resulting sheet. Keep the origin context until that
  // action settles so its first new ApplicationV2 can still be routed.
  if (result && typeof result.then === "function") {
    return Promise.resolve(result).finally(() => releasePopupCapture(capture));
  }

  releasePopupCapture(capture);
  return result;
}

function unbindDocument(doc) {
  const binding = boundDocuments.get(doc);
  if (!binding) return;
  doc.removeEventListener("click", binding.listener, true);
  boundDocuments.delete(doc);
  for (const entry of documentBindings) {
    if (entry.doc === doc) {
      documentBindings.delete(entry);
      break;
    }
  }
}

function bindHostDocument(targetHost, doc) {
  if (!targetHost || !doc) return;
  for (const entry of [...documentBindings]) {
    if (entry.binding.host === targetHost && entry.doc !== doc) unbindDocument(entry.doc);
  }
  if (boundDocuments.has(doc)) return;

  const listener = (event) => {
    const sourceApp = [...getManagedApplications(targetHost)].find(
      app => app?.rendered && app.element?.ownerDocument === doc && app.element?.contains?.(event.target)
    );
    if (!sourceApp) return;
    const capture = {
      host: targetHost,
      sourceApp,
      event,
      persistent: false,
      previous: activePopupCapture,
      released: false
    };
    activePopupCapture = capture;
    // Keep generic DOM actions scoped to the current task. Foundry methods
    // which return a Promise get a longer, promise-bound scope below.
    const clearCapture = () => releasePopupCapture(capture);
    if (typeof doc.defaultView?.setTimeout === "function") {
      doc.defaultView.setTimeout(clearCapture, 0);
    } else {
      Promise.resolve().then(clearCapture);
    }
  };

  doc.addEventListener("click", listener, true);
  const binding = { host: targetHost, listener };
  boundDocuments.set(doc, binding);
  documentBindings.add({ doc, binding });
}

function unbindDetachedDocument(win) {
  let doc;
  try {
    doc = win?.document;
  } catch (_error) {
    return;
  }
  if (doc) unbindDocument(doc);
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

function renderApplicationInHost(app, targetHost, options, nativeRender) {
  if (!(app instanceof ApplicationV2) || popupRenderBypass.has(app) || !targetHost?.rendered) {
    return nativeRender();
  }

  // An ApplicationV2 already owned by another parent or already rendered is
  // not a new window. Preserve its native refresh/ownership behavior.
  if (app.parent || app.rendered) return nativeRender();

  // Dialogs, pickers, and small configuration windows should overlay the
  // current Tabbed session. A normal document sheet (for example a Journal
  // entry) is a new application and must become a real Tabbed tab.
  if (!isOverlayApplication(app)) {
    // The host's adoption flow calls the same ApplicationV2#render method
    // that is wrapped below. Mark this instance before starting that flow so
    // it cannot be mistaken for another new app while renderChild runs.
    popupRenderBypass.add(app);
    return Promise.resolve(targetHost.adopt(app, options)).finally(() => {
      popupRenderBypass.delete(app);
    });
  }

  return targetHost._enqueueTransition(async () => {
    if (app.parent || app.rendered) return app;
    await targetHost.ensureDetachedWindow();
    if (!targetHost.rendered) return nativeRender();

    popupRenderBypass.add(app);
    try {
      await targetHost.renderChild(app, options);
      app.element?.classList.add(POPUP_CLASS);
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

function installPopupCapture() {
  if (!ApplicationV2 || !DialogV2 || !game.modules.get("lib-wrapper")?.active || typeof libWrapper === "undefined") {
    console.warn("[" + MODULE_ID + "] ApplicationV2, DialogV2 ou libWrapper indisponível; pop-ups manterão o comportamento nativo.");
    return false;
  }

  try {
    libWrapper.register(
      MODULE_ID,
      "foundry.applications.api.ApplicationV2.prototype.render",
      function (wrapped, options = {}, legacyOptions = {}) {
        let capture = activePopupCapture;
        while (capture?.released) capture = capture.previous;
        activePopupCapture = capture;

        if (
          !capture ||
          !capture.host?.rendered ||
          !getTabbedHosts().includes(capture.host) ||
          this === capture.host ||
          this.parent ||
          this.rendered
        ) {
          return wrapped(options, legacyOptions);
        }

        if (!isCaptureStillValid(capture)) {
          // Keep an async action's scope alive until its own Promise settles.
          // It may still create the intended app after the user returns focus
          // to the originating Tabbed window.
          return wrapped(options, legacyOptions);
        }

        // Do not consume context for an existing or already-parented app. Only
        // a genuinely new, standalone ApplicationV2 counts as the pop-up
        // created by this interaction.
        consumePopupCapture(capture);
        const renderOptions = normalizeRenderOptions(options, legacyOptions);
        return renderApplicationInHost(this, capture.host, renderOptions, () => wrapped(options, legacyOptions));
      },
      "MIXED"
    );
    popupCaptureInstalled = true;
  } catch (error) {
    console.error("[" + MODULE_ID + "] Não foi possível instalar a captura de DialogV2; o comportamento nativo foi preservado.", error);
    return false;
  }

  const actionTargets = [
    "foundry.applications.api.ApplicationV2.prototype._onClickAction",
    "foundry.applications.sidebar.tabs.CombatTracker.prototype._onClickAction",
    "foundry.applications.sidebar.DocumentDirectory.prototype._onClickAction"
  ];
  for (const target of actionTargets) {
    try {
      libWrapper.register(
        MODULE_ID,
        target,
        function (wrapped, event, actionTarget, ...args) {
          const doc = this?.element?.ownerDocument ?? event?.target?.ownerDocument;
          const targetHost = findHostForApplication(this, doc);
          return withPopupCaptureContext(
            targetHost,
            () => wrapped(event, actionTarget, ...args),
            this,
            event
          );
        },
        "WRAPPER"
      );
    } catch (error) {
      console.warn("[" + MODULE_ID + "] Não foi possível adicionar captura assíncrona ao método " + target + "; a captura por clique continua ativa.", error);
    }
  }

  const directoryTargets = [
    "foundry.applications.sidebar.DocumentDirectory.prototype._onCreateEntry",
    "foundry.applications.sidebar.DocumentDirectory.prototype._onCreateFolder",
    "foundry.applications.sidebar.DocumentDirectory.prototype._onClickEntry"
  ];
  for (const target of directoryTargets) {
    try {
      libWrapper.register(
        MODULE_ID,
        target,
        function (wrapped, event, button, ...args) {
          const doc = this?.element?.ownerDocument ?? button?.ownerDocument ?? event?.currentTarget?.ownerDocument;
          const targetHost = findHostForApplication(this, doc);
          return withPopupCaptureContext(targetHost, () => wrapped(event, button, ...args), this, event);
        },
        "WRAPPER"
      );
    } catch (error) {
      console.warn("[" + MODULE_ID + "] Não foi possível adicionar contexto ao método " + target + "; a captura por clique continua ativa.", error);
    }
  }

  const Combat = foundry.documents?.Combat;
  if (typeof Combat?.prototype?.endCombat === "function") {
    try {
      libWrapper.register(
        MODULE_ID,
        "foundry.documents.Combat.prototype.endCombat",
        function (wrapped, ...args) {
          const origin = findHostForCombat(this);
          if (!origin) return wrapped(...args);

          // Reuse an already-persistent scope from this same tracker action.
          // Otherwise create a promise-bound scope directly around endCombat,
          // which also covers confirmations opened through context menus.
          for (let current = activePopupCapture; current; current = current.previous) {
            if (
              !current.released &&
              current.persistent &&
              current.host === origin.host &&
              current.sourceApp === origin.sourceApp
            ) {
              return wrapped(...args);
            }
          }

          return withPopupCaptureContext(
            origin.host,
            () => wrapped(...args),
            origin.sourceApp,
            null
          );
        },
        "WRAPPER"
      );
    } catch (error) {
      console.warn("[" + MODULE_ID + "] Não foi possível adicionar captura direta ao método Combat.endCombat().", error);
    }
  }

  console.info("[" + MODULE_ID + "] Captura contextual de pop-ups ApplicationV2 instalada.");
  return true;
}

Hooks.once("init", () => {
  installPopupCapture();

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

  Hooks.on("closeDetachedWindow", (_windowId, win) => unbindDetachedDocument(win));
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
});
