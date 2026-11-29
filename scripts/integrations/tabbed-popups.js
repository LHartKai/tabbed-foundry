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

function findHostForApplication(app, doc) {
  if (!app || !doc) return null;

  // More than one Tabbed host can be open at once. Resolve the exact owner
  // through the child application, not through the legacy singleton host.
  return getTabbedHosts().find(candidate => {
    if (candidate.element?.ownerDocument !== doc) return false;
    return app.parent === candidate ||
      (candidate._tabbedApps instanceof Map && [...candidate._tabbedApps.values()].includes(app));
  }) ?? null;
}

function withPopupCaptureContext(targetHost, callback) {
  if (!targetHost) return callback();
  const previous = activePopupCapture;
  const capture = { host: targetHost, previous };
  activePopupCapture = capture;
  try {
    // Keep the context only for the synchronous call that originated in the
    // Tabbed child. Holding this module-global state until an async operation
    // settles can capture unrelated dialogs opened elsewhere in Foundry.
    return callback();
  } finally {
    if (activePopupCapture === capture) activePopupCapture = previous;
  }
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
    const sourceApp = [...targetHost._tabbedApps.values()].find(
      app => app?.rendered && app.element?.ownerDocument === doc && app.element?.contains?.(event.target)
    );
    if (!sourceApp) return;
    const previous = activePopupCapture;
    const capture = { host: targetHost, previous };
    activePopupCapture = capture;
    // Keep the marker through the current task and its promise microtasks,
    // then clear it before a later unrelated UI interaction can reuse it.
    const clearCapture = () => {
      if (activePopupCapture === capture) activePopupCapture = previous;
    };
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

function renderApplicationInHost(app, targetHost, options, nativeRender) {
  if (!(app instanceof ApplicationV2) || popupRenderBypass.has(app) || !targetHost?.rendered) {
    return nativeRender();
  }

  // DialogV2 is intentionally not re-rendered after its initial display.
  // Other ApplicationV2 instances may be refreshed while already open; keep
  // those native updates instead of attempting to adopt them a second time.
  if (app instanceof DialogV2 && (app.parent || app.rendered)) return app;
  if (app.parent || app.rendered) return nativeRender();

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
        const capture = activePopupCapture;
        if (
          !capture ||
          !capture.host?.rendered ||
          !getTabbedHosts().includes(capture.host) ||
          this === capture.host
        ) {
          return wrapped(options, legacyOptions);
        }
        // Consume the current call context on its first new application.
        // Later applications must not inherit it from this interaction.
        if (activePopupCapture === capture) activePopupCapture = capture.previous;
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

  const directoryTargets = [
    "foundry.applications.sidebar.DocumentDirectory.prototype._onCreateEntry",
    "foundry.applications.sidebar.DocumentDirectory.prototype._onCreateFolder"
  ];
  for (const target of directoryTargets) {
    try {
      libWrapper.register(
        MODULE_ID,
        target,
        function (wrapped, event, button, ...args) {
          const doc = this?.element?.ownerDocument ?? button?.ownerDocument ?? event?.currentTarget?.ownerDocument;
          const targetHost = findHostForApplication(this, doc);
          return withPopupCaptureContext(targetHost, () => wrapped(event, button, ...args));
        },
        "WRAPPER"
      );
    } catch (error) {
      console.warn("[" + MODULE_ID + "] Não foi possível adicionar contexto ao método " + target + "; a captura por clique continua ativa.", error);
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
