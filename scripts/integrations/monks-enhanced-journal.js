const MODULE_ID = "tabbed-foundry";
const MEJ_ID = "monks-enhanced-journal";
const STANDALONE_COMPAT_ID = "mej-14-02-compat";
const TARGET_MEJ_VERSION = "14.02";
const PATCH_MARKER = Symbol.for("tabbed-foundry.mej-14-02-compat.v1");
const MEJ_PENDING_NAVIGATION = Symbol.for("tabbed-foundry.mej-pending-navigation");
const MEJ_SUBSHEET_RENDER_LIFECYCLE = Symbol.for("tabbed-foundry.mej-subsheet-render-lifecycle");
const MEJ_STANDALONE_PAGE_EDITOR = Symbol.for("tabbed-foundry.mej-standalone-page-editor");
const INTEGRATION_STATE = Symbol.for("tabbed-foundry.integrations");

const integrationStatus = {
  module: MEJ_ID,
  targetVersion: TARGET_MEJ_VERSION,
  detectedVersion: null,
  active: false,
  skippedReason: null,
  applied: {
    fixType: false,
    pageRenderPromise: false,
    pageOnRenderPromise: false,
    duplicateTabsOrder: false,
    navigationPromise: false,
    subsheetRenderLifecycle: false,
    pageStyles: false
  }
};

function getMEJVersion(module) {
  return String(module?.version ?? module?.data?.version ?? "");
}

function patchFixType(mej) {
  if (mej.fixType?.[PATCH_MARKER]) return true;
  if (typeof mej.fixType !== "function") return false;

  const originalFixType = mej.fixType;
  const patchedFixType = function (object, settype) {
    // MEJ 14.02 can call fixType(undefined) during a compendium import.
    if (!object) return;

    // MEJ page types (text/person/quest...) must not replace JournalEntry.type.
    // Core JournalEntry sheets only register the "base" document type.
    if (object.documentName !== "JournalEntryPage") {
      const type = settype ??
        foundry.utils.getProperty(object, "flags.monks-enhanced-journal.type") ??
        foundry.utils.getProperty(object, "flags.monks-enhanced-journal.pagetype");

      if (type === "blank" || type === "folder") object.type = type;
      return;
    }

    // Preserve the original subtype normalization for JournalEntryPage.
    return originalFixType.call(this, object, settype);
  };

  Object.defineProperty(patchedFixType, PATCH_MARKER, { value: true });
  Object.defineProperty(patchedFixType, "original", { value: originalFixType });
  mej.fixType = patchedFixType;
  return true;
}

function findEnhancedJournalSheetPrototype(mej) {
  let types;
  try {
    types = mej.getDocumentTypes?.();
  } catch (error) {
    console.warn(`[${MODULE_ID}] Não foi possível consultar os tipos de páginas do Monk's Journal.`, error);
    return null;
  }

  for (const SheetClass of Object.values(types ?? {})) {
    if (typeof SheetClass !== "function" || !SheetClass.prototype) continue;

    let prototype = SheetClass.prototype;
    while (prototype && prototype !== Object.prototype) {
      if (prototype.constructor?.name === "EnhancedJournalSheet") return prototype;
      prototype = Object.getPrototypeOf(prototype);
    }
  }

  return null;
}

function patchEnhancedJournalSheetRender(mej) {
  const prototype = findEnhancedJournalSheetPrototype(mej);
  if (!prototype || typeof prototype.render !== "function") return false;
  if (prototype.render[PATCH_MARKER]) return true;

  const parentRender = Object.getPrototypeOf(prototype)?.render;
  if (typeof parentRender !== "function") return false;

  // MEJ 14.02 must return the inner EnhancedJournal render Promise.
  // The ownership behavior below mirrors the original MEJ method.
  const patchedRender = function (options) {
    const { force = this.tempOwnership } = options || {};
    if (force && (
      !this.document.testUserPermission(game.user, "OBSERVER") ||
      (this.document.parent && !this.document.parent.testUserPermission(game.user, "OBSERVER"))
    )) {
      this.document.ownership[game.user.id] = CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER;
      if (this.document.parent) {
        this.document.parent.ownership[game.user.id] = CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER;
      }
      this.tempOwnership = true;
    }

    if (this.enhancedjournal) return this.enhancedjournal.render(options);
    return parentRender.call(this, options);
  };

  Object.defineProperty(patchedRender, PATCH_MARKER, { value: true });
  Object.defineProperty(patchedRender, "original", { value: prototype.render });
  prototype.render = patchedRender;
  return true;
}

function patchEnhancedJournalSheetOnRender(mej) {
  const prototype = findEnhancedJournalSheetPrototype(mej);
  if (!prototype || typeof prototype._onRender !== "function") return false;
  if (prototype._onRender[PATCH_MARKER]) return true;

  const parentOnRender = Object.getPrototypeOf(prototype)?._onRender;
  if (typeof parentOnRender !== "function") return false;

  // MEJ 14.02's EnhancedJournalSheet._onRender calls super._onRender()
  // without awaiting it, then immediately activates page listeners and runs
  // subRender(). JournalEntrySheet._renderPageViews awaits this page lifecycle;
  // the missing await can therefore let a page view finish before Foundry has
  // completed its own render hooks. Reproduce MEJ's method with the same
  // behavior, but await the inherited ApplicationV2/DocumentSheet lifecycle.
  const patchedOnRender = async function (context, options) {
    await parentOnRender.call(this, context, options);

    if (!this.enhancedjournal) {
      $(this.trueElement)
        .attr("entity-type", this.document.type)
        .attr("entity-id", this.document.id)
        .attr("entity-uuid", this.document.uuid)
        .removeClass("dnd5e2 dnd5e2-journal");

      if (setting("background-image") !== "none") {
        $(this.trueElement).attr("background-image", setting("background-image"));
      } else {
        $(this.trueElement).removeAttr("background-image");
      }

      if (setting("sidebar-image") !== "none") {
        $(this.trueElement).attr("sidebar-image", setting("sidebar-image"));
      } else {
        $(this.trueElement).removeAttr("sidebar-image");
      }

      if (!this._backgroundsound?.playing) {
        const sound = this.document.getFlag("monks-enhanced-journal", "sound");
        if (sound?.audiofile && sound?.autoplay) {
          this._playSound(sound).then(soundfile => {
            this._backgroundsound = soundfile;
          });
        }

        this._soundHook = Hooks.on(
          game.modules.get("monks-sound-enhancements")?.active
            ? "globalSoundEffectVolumeChanged"
            : "globalInterfaceVolumeChanged",
          volume => {
            this._backgroundsound.volume = volume * getVolume();
          }
        );
      }

      this.constructor.updateStyle.call(this);
    }

    await this.activateListeners(this.trueElement);
    await this.subRender(context, options);
  };

  Object.defineProperty(patchedOnRender, PATCH_MARKER, { value: true });
  Object.defineProperty(patchedOnRender, "original", { value: prototype._onRender });
  prototype._onRender = patchedOnRender;
  return prototype._onRender === patchedOnRender;
}

function patchRemoveDuplicateTabsForInstance(instance) {
  const original = instance?.removeDuplicateTabs;
  if (typeof original !== "function") return false;
  if (original[PATCH_MARKER]) return true;

  const patched = function () {
    const originalTabs = Array.isArray(this.tabs) ? this.tabs : [];
    if (originalTabs.length < 2) return;

    const uniqueTabs = originalTabs.filter((tab, index, self) =>
      index === self.findIndex(candidate => candidate.entityId === tab.entityId)
    );
    if (uniqueTabs.length === originalTabs.length) return;

    // MEJ 14.02 invokes removeDuplicateTabs before it creates this.tabs.active.
    // Keep the active duplicate on the surviving tab without calling that helper.
    const previouslyActive = originalTabs.find(tab => tab.active);
    if (previouslyActive?.entityId) {
      const replacement = uniqueTabs.find(tab => tab.entityId === previouslyActive.entityId);
      if (replacement) replacement.active = true;
    }

    this.tabs = uniqueTabs;
  };

  Object.defineProperty(patched, PATCH_MARKER, { value: true });
  Object.defineProperty(patched, "original", { value: original });
  instance.removeDuplicateTabs = patched;
  return instance.removeDuplicateTabs === patched;
}

function getMEJDocumentType(document) {
  return document?.documentName ??
    document?.constructor?.metadata?.name ??
    document?.constructor?.name ??
    "Document";
}

function getMEJNavigationKeys(document) {
  const keys = new Set();
  const documentType = getMEJDocumentType(document);
  const parentIdentity = document?.parent?.uuid ??
    document?.parent?.id ??
    "root";

  // Exact keys identify one destination. The parent is part of the ID
  // namespace only; sibling JournalEntryPages must never share a key.
  if (document?.uuid) keys.add(documentType + ":uuid:" + String(document.uuid));
  if (document?.id) {
    keys.add(documentType + ":id:" + String(parentIdentity) + ":" + String(document.id));
  }
  return [...keys];
}

function getMEJParentNavigationKeys(document) {
  if (getMEJDocumentType(document) !== "JournalEntryPage") return [];
  const parent = document?.parent;
  if (!parent) return [];

  // Preserve the old hand-off behavior where a JournalEntryPage render can
  // await an in-flight open() of its parent JournalEntry. These are lookup-only
  // aliases: they are never stored for a page request, so sibling pages remain
  // distinct and cannot accidentally coalesce with one another.
  const keys = new Set();
  if (parent.uuid) keys.add("JournalEntry:uuid:" + String(parent.uuid));
  if (parent.id) keys.add("JournalEntry:id:root:" + String(parent.id));
  return [...keys];
}

function patchEnhancedJournalOpen(instance) {
  const original = instance?.open;
  if (typeof original !== "function") return false;
  if (original[PATCH_MARKER]) return true;

  // MEJ 14.02's static openJournalEntry() starts this async method but does
  // not await it. Serialize distinct destinations, and coalesce a second
  // request for the same JournalEntry while its first navigation is in flight.
  let navigationQueue = Promise.resolve();
  const pendingByDocument = new Map();
  const getPendingNavigation = document => {
    const keys = [
      ...getMEJNavigationKeys(document),
      ...getMEJParentNavigationKeys(document)
    ];
    for (const key of keys) {
      const pending = pendingByDocument.get(key);
      if (pending) return pending;
    }
    return null;
  };

  const patchedOpen = function (document, ...args) {
    const keys = getMEJNavigationKeys(document);
    const existing = getPendingNavigation(document);
    if (existing) return existing;

    const invoke = () => Reflect.apply(original, this, [document, ...args]);
    const navigation = navigationQueue.then(invoke, invoke);
    for (const key of keys) pendingByDocument.set(key, navigation);

    navigationQueue = navigation.then(
      () => undefined,
      () => undefined
    );

    const cleanup = () => {
      for (const key of keys) {
        if (pendingByDocument.get(key) === navigation) pendingByDocument.delete(key);
      }
    };
    navigation.then(cleanup, cleanup);
    return navigation;
  };

  Object.defineProperty(patchedOpen, PATCH_MARKER, { value: true });
  Object.defineProperty(patchedOpen, "original", { value: original });
  instance.open = patchedOpen;
  Object.defineProperty(instance, MEJ_PENDING_NAVIGATION, {
    configurable: true,
    value: getPendingNavigation
  });
  return instance.open === patchedOpen;
}

function patchMEJJournalEntryPageEditActions(subsheet) {
  const SheetClass = subsheet?.constructor;
  if (SheetClass?.name !== "JournalEntrySheet") return false;

  const actions = SheetClass.DEFAULT_OPTIONS?.actions;
  if (!actions) return false;

  const createStandaloneEditorAction = (original, resolvePage) => {
    if (typeof original !== "function" || original[PATCH_MARKER]) return original;

    const patched = async function (event, target) {
      const page = resolvePage.call(this, event, target);
      if (!page || page.documentName !== "JournalEntryPage") {
        return Reflect.apply(original, this, [event, target]);
      }

      // MEJ's own edit actions already resolve the correct registered sheet
      // through page.sheet. Mark that instance before its original action
      // calls render(true), so Tabbed can adopt it instead of sending the
      // request back to EnhancedJournal.open().
      const pageEditor = page.sheet;
      if (
        pageEditor &&
        typeof pageEditor.render === "function" &&
        !pageEditor.enhancedjournal
      ) {
        try {
          if (pageEditor[MEJ_STANDALONE_PAGE_EDITOR] !== true) {
            Object.defineProperty(pageEditor, MEJ_STANDALONE_PAGE_EDITOR, {
              configurable: false,
              enumerable: false,
              value: true
            });
          }
          return Reflect.apply(original, this, [event, target]);
        } catch (error) {
          console.warn(
            "[" + MODULE_ID + "] Não foi possível marcar a ficha de edição da página do Journal.",
            { page: page.uuid ?? page.id, error }
          );
        }
      }

      // If the cached sheet is itself an MEJ-owned subsheet, create a clean
      // instance without the enhancedjournal reference so it has its own
      // Foundry window and normal Tabbed ownership.
      const PageSheet = page._getSheetClass?.() ?? pageEditor?.constructor;
      if (typeof PageSheet !== "function") {
        return Reflect.apply(original, this, [event, target]);
      }

      try {
        const editor = PageSheet.isV2 || PageSheet.DEFAULT_OPTIONS
          ? new PageSheet({ document: page, editable: page.isOwner })
          : new PageSheet(page, { editable: page.isOwner });
        Object.defineProperty(editor, MEJ_STANDALONE_PAGE_EDITOR, {
          configurable: false,
          enumerable: false,
          value: true
        });
        return editor.render({ force: true });
      } catch (error) {
        console.warn(
          "[" + MODULE_ID + "] Não foi possível abrir uma ficha independente para editar a página do Journal.",
          { page: page.uuid ?? page.id, error }
        );
        return Reflect.apply(original, this, [event, target]);
      }
    };

    Object.defineProperty(patched, PATCH_MARKER, { value: true });
    Object.defineProperty(patched, "original", { value: original });
    return patched;
  };

  const originalEditPage = actions.editPage;
  const originalEditObservedPage = actions.editObservedPage;
  const editPage = createStandaloneEditorAction(
    originalEditPage,
    function (_event, target) {
      const pageId = target?.closest?.("[data-page-id]")?.dataset?.pageId;
      return pageId ? this.entry?.pages?.get(pageId) : null;
    }
  );
  const editObservedPage = createStandaloneEditorAction(
    originalEditObservedPage,
    function () {
      const pageId = this.pageId ?? this.options?.pageId;
      return pageId ? this.entry?.pages?.get(pageId) : null;
    }
  );

  if (typeof editPage === "function") actions.editPage = editPage;
  if (typeof editObservedPage === "function") actions.editObservedPage = editObservedPage;

  return (
    (typeof originalEditPage === "function" && actions.editPage !== originalEditPage) ||
    (typeof originalEditObservedPage === "function" && actions.editObservedPage !== originalEditObservedPage)
  );
}

function patchEnhancedJournalSubsheetRenderLifecycle(instance) {
  const originalRenderSubSheet = instance?.renderSubSheet;
  const originalOnRender = instance?._onRender;
  if (typeof originalRenderSubSheet !== "function" || typeof originalOnRender !== "function") {
    return false;
  }

  const existing = instance[MEJ_SUBSHEET_RENDER_LIFECYCLE];
  if (existing) return true;

  // MEJ 14.02 starts renderSubSheet() from _onRender() but does not await it.
  // Serialize these operations and make _onRender wait for the active page
  // render, so ApplicationV2.render() cannot resolve while the Journal body
  // is still being replaced. Without this, switching between internal Journal
  // tabs can race two subsheet renders against the same .content > section.
  const lifecycle = {
    queue: Promise.resolve(),
    pending: null,
    originalRenderSubSheet,
    originalOnRender
  };

  const patchedRenderSubSheet = function (...args) {
    const run = async () => {
      const result = await Reflect.apply(lifecycle.originalRenderSubSheet, this, args);
      patchMEJJournalEntryPageEditActions(this.subsheet);
      return result;
    };
    const task = lifecycle.queue.then(run, run);
    lifecycle.queue = task.catch(() => undefined);
    lifecycle.pending = task;
    return task;
  };
  Object.defineProperty(patchedRenderSubSheet, PATCH_MARKER, { value: true });
  Object.defineProperty(patchedRenderSubSheet, "original", { value: originalRenderSubSheet });

  const patchedOnRender = async function (...args) {
    const result = await Reflect.apply(lifecycle.originalOnRender, this, args);
    const pending = lifecycle.pending;
    if (pending) await pending;
    return result;
  };
  Object.defineProperty(patchedOnRender, PATCH_MARKER, { value: true });
  Object.defineProperty(patchedOnRender, "original", { value: originalOnRender });

  try {
    instance.renderSubSheet = patchedRenderSubSheet;
    instance._onRender = patchedOnRender;
    Object.defineProperty(instance, MEJ_SUBSHEET_RENDER_LIFECYCLE, {
      configurable: false,
      enumerable: false,
      value: lifecycle
    });
  } catch (error) {
    try {
      instance.renderSubSheet = originalRenderSubSheet;
      instance._onRender = originalOnRender;
    } catch (_restoreError) {
      // Preserve the original rendering methods if the instance is immutable.
    }
    console.warn(
      "[" + MODULE_ID + "] Não foi possível sincronizar a renderização interna das páginas do Monk's Enhanced Journal.",
      error
    );
    return false;
  }

  return instance.renderSubSheet === patchedRenderSubSheet &&
    instance._onRender === patchedOnRender;
}

function installDuplicateTabsOrderPatch() {
  // ApplicationV2.prototype.render is already wrapped by Tabbed's central
  // popup/ownership router. Registering a second libWrapper with the same
  // package ID and target is rejected as a duplicate. The central wrapper
  // applies this instance-local patch before delegating to Foundry.
  const ApplicationV2 = foundry.applications?.api?.ApplicationV2;
  const routerReady = game[Symbol.for("tabbed-foundry.applicationv2-router-installed")] === true;
  return typeof ApplicationV2?.prototype?.render === "function" && routerReady;
}

function installNavigationPromisePatch() {
  // The same central render wrapper applies the instance patch before the
  // EnhancedJournal is used by a create-entry or document-link workflow.
  const ApplicationV2 = foundry.applications?.api?.ApplicationV2;
  const routerReady = game[Symbol.for("tabbed-foundry.applicationv2-router-installed")] === true;
  return typeof ApplicationV2?.prototype?.render === "function" && routerReady;
}

function installPageStyleHook() {
  const gameMarker = Symbol.for("tabbed-foundry.mej-14-02.page-style-hook");
  if (game[gameMarker]) return true;

  Hooks.on("renderJournalPageSheet", (sheet, html) => {
    if (!sheet?.enhancedjournal) return;
    if (["blank", "folder"].includes(sheet.document?.type)) return;

    const updateStyle = sheet.constructor?.updateStyle;
    if (typeof updateStyle !== "function") return;

    try {
      updateStyle.call(sheet, null, html);
    } catch (error) {
      console.error(`[${MODULE_ID}] Não foi possível reaplicar o estilo da página do Journal.`, error);
    }
  });

  Object.defineProperty(game, gameMarker, { value: true });
  return true;
}

function publishIntegrationStatus() {
  game[INTEGRATION_STATE] ??= {};
  game[INTEGRATION_STATE].mejCompatibility = integrationStatus;
}

Hooks.once("setup", () => {
  if (game.user?.role !== CONST.USER_ROLES.GAMEMASTER) {
    integrationStatus.skippedReason = "Tabbed Foundry é exclusivo do GM; integração do Monk's Enhanced Journal não aplicada neste cliente.";
    publishIntegrationStatus();
    return;
  }

  const module = game.modules.get(MEJ_ID);
  if (!module?.active) {
    integrationStatus.skippedReason = "Monk's Enhanced Journal não está ativo.";
    console.info(`[${MODULE_ID}] ${integrationStatus.skippedReason} Integração não aplicada.`);
    publishIntegrationStatus();
    return;
  }

  const version = getMEJVersion(module);
  integrationStatus.detectedVersion = version || null;
  if (version !== TARGET_MEJ_VERSION) {
    integrationStatus.skippedReason =
      `Patch destinado exclusivamente ao MEJ ${TARGET_MEJ_VERSION}; versão detectada: ${version || "desconhecida"}.`;
    console.warn(`[${MODULE_ID}] ${integrationStatus.skippedReason} Nenhuma alteração foi aplicada.`);
    publishIntegrationStatus();
    return;
  }

  // Prevent two modules from wrapping the same MEJ methods. Keep the old
  // standalone patch active during migration, then disable it after Tabbed's
  // bundled integration is installed and verified.
  if (game.modules.get(STANDALONE_COMPAT_ID)?.active) {
    integrationStatus.skippedReason =
      "O módulo separado MEJ 14.02 Compatibility Patch ainda está ativo; integração embutida ignorada para evitar patches duplicados.";
    console.warn(`[${MODULE_ID}] ${integrationStatus.skippedReason}`);
    publishIntegrationStatus();
    return;
  }

  const mej = game.MonksEnhancedJournal;
  if (!mej || typeof mej.fixType !== "function" || typeof mej.getDocumentTypes !== "function") {
    integrationStatus.skippedReason = "A API do Monk's Enhanced Journal não ficou disponível durante setup.";
    console.error(`[${MODULE_ID}] ${integrationStatus.skippedReason}`);
    publishIntegrationStatus();
    return;
  }

  integrationStatus.applied.fixType = patchFixType(mej);
  integrationStatus.applied.pageRenderPromise = patchEnhancedJournalSheetRender(mej);
  integrationStatus.applied.pageOnRenderPromise = patchEnhancedJournalSheetOnRender(mej);
  integrationStatus.applyDuplicateTabsOrder = instance => patchRemoveDuplicateTabsForInstance(instance);
  integrationStatus.applyNavigationPromise = instance => patchEnhancedJournalOpen(instance);
  integrationStatus.applySubsheetRenderLifecycle = instance =>
    patchEnhancedJournalSubsheetRenderLifecycle(instance);
  integrationStatus.applied.duplicateTabsOrder = installDuplicateTabsOrderPatch();
  integrationStatus.applied.navigationPromise = installNavigationPromisePatch();
  // The per-instance adapter is installed above and applied by Tabbed's
  // central ApplicationV2 render hook before each EnhancedJournal render.
  integrationStatus.applied.subsheetRenderLifecycle =
    typeof integrationStatus.applySubsheetRenderLifecycle === "function";
  integrationStatus.applied.pageStyles = installPageStyleHook();
  integrationStatus.active = Object.values(integrationStatus.applied).every(Boolean);

  if (!integrationStatus.active) {
    integrationStatus.skippedReason = "Uma ou mais correções não puderam ser aplicadas; consulte os detalhes no console.";
    console.warn(`[${MODULE_ID}] Integração aplicada parcialmente.`, integrationStatus.applied);
  } else {
    console.info(
      `[${MODULE_ID}] Compatibilidade do Monk's Enhanced Journal ${version} aplicada.`,
      integrationStatus.applied
    );
  }
  publishIntegrationStatus();
});

Hooks.once("ready", publishIntegrationStatus);
