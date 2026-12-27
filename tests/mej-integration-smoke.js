const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(
  path.join(__dirname, "..", "scripts", "integrations", "monks-enhanced-journal.js"),
  "utf8"
);

async function boot({
  mejActive = true,
  mejVersion = "14.02",
  standaloneActive = false,
  routerAvailable = true,
  role = 4
} = {}) {
  const hooks = new Map();
  const registrations = [];
  const modules = new Map([
    ["tabbed-foundry", { active: true, api: {} }],
    ["lib-wrapper", { active: true }],
    ["monks-enhanced-journal", { active: mejActive, version: mejVersion }],
    ["mej-14-02-compat", { active: standaloneActive }]
  ]);

  class ApplicationV2 {
    async _preFirstRender() {}
    async render(...args) {
      await this._preFirstRender({}, args[1] ?? {});
      return this;
    }
  }

  const pageLifecycle = [];
  class SheetBase {
    render(options) {
      return Promise.resolve({ renderer: "parent", options });
    }
    async _onRender(_context, options) {
      pageLifecycle.push("parent-start");
      if (options?.parentGate) await options.parentGate;
      pageLifecycle.push("parent-end");
    }
  }
  class EnhancedJournalSheet extends SheetBase {
    render() {
      // The broken 14.02 implementation forgot to return its inner Promise.
      this.originalRenderWasCalled = true;
    }
    async _onRender(context, options) {
      // Reproduce the actual MEJ 14.02 bug: super is started but not awaited.
      super._onRender(context, options);
      await this.activateListeners(this.trueElement);
      await this.subRender(context, options);
    }
  }
  class PersonSheet extends EnhancedJournalSheet {
    static updateStyle(_event, html) {
      html.styleApplied = true;
    }
  }

  class JournalEntrySheet {
    constructor() {
      this.entry = null;
      this.pageId = null;
    }
  }
  let originalPageEditCalls = 0;
  JournalEntrySheet.DEFAULT_OPTIONS = {
    actions: {
      editPage(_event, target) {
        originalPageEditCalls += 1;
        const pageId = target.closest("[data-page-id]").dataset.pageId;
        return this.entry.pages.get(pageId)?.sheet.render(true);
      },
      editObservedPage() {
        originalPageEditCalls += 1;
        return this.entry.pages.get(this.pageId)?.sheet.render(true);
      }
    }
  };
  class StandaloneJournalPageSheet {
    static DEFAULT_OPTIONS = {};
    constructor(options) {
      this.document = options.document;
      this.options = options;
      this.renderCalls = 0;
    }
    render(options) {
      this.renderCalls += 1;
      this.renderOptions = options;
      return Promise.resolve({ editor: this, options });
    }
  }

  const originalFixTypeCalls = [];
  const mej = {
    fixType(object, settype) {
      originalFixTypeCalls.push({ object, settype });
      if (object) object.type = "monks-enhanced-journal.person";
    },
    getDocumentTypes() {
      return { person: PersonSheet };
    }
  };
  const originalFixType = mej.fixType;

  const game = {
    user: { id: "test-user", role, isGM: role >= 3 },
    modules: { get(id) { return modules.get(id) ?? null; } },
    MonksEnhancedJournal: mej
  };
  game[Symbol.for("tabbed-foundry.applicationv2-router-installed")] = routerAvailable;

  const libWrapper = {
    register(packageId, target, fn, type) {
      registrations.push({ packageId, target, fn, type });
      return registrations.length;
    }
  };

  const context = {
    game,
    foundry: {
      applications: { api: { ApplicationV2 } },
      utils: {
        getProperty(object, pathString) {
          return pathString.split(".").reduce((value, key) => value?.[key], object);
        }
      }
    },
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
    libWrapper,
    CONST: {
      DOCUMENT_OWNERSHIP_LEVELS: { OBSERVER: 2 },
      USER_ROLES: { NONE: 0, PLAYER: 1, TRUSTED: 2, ASSISTANT: 3, GAMEMASTER: 4 }
    },
    console: { info() {}, warn() {}, error() {} },
    Object,
    Symbol,
    Promise
  };

  vm.runInNewContext(source, context, { filename: "monks-enhanced-journal.js" });
  for (const callback of hooks.get("setup") ?? []) await callback();

  return {
    context, game, hooks, registrations, modules, mej, originalFixType,
    ApplicationV2, EnhancedJournalSheet, PersonSheet, JournalEntrySheet,
    StandaloneJournalPageSheet, getOriginalPageEditCalls: () => originalPageEditCalls,
    originalFixTypeCalls, pageLifecycle
  };
}

(async () => {
  const env = await boot();
  const state = env.game[Symbol.for("tabbed-foundry.integrations")]?.mejCompatibility;

  assert.equal(state.active, true, "MEJ 14.02 integration is active");
  assert.deepEqual(
    { ...state.applied },
    {
      fixType: true,
      pageRenderPromise: true,
      duplicateTabsOrder: true,
      navigationPromise: true,
      subsheetRenderLifecycle: true,
      pageOnRenderPromise: true,
      pageStyles: true
    }
  );
  assert.equal(env.registrations.length, 0,
    "MEJ compatibility does not register a second ApplicationV2.render wrapper");
  assert.equal(typeof state.applyDuplicateTabsOrder, "function",
    "the instance-local duplicate-tab patch is exposed to Tabbed's central router");
  assert.equal(typeof state.applySubsheetRenderLifecycle, "function",
    "the MEJ subsheet lifecycle adapter is exposed to Tabbed's central render router");

  // MEJ's missing-document compendium call becomes a safe no-op.
  assert.doesNotThrow(() => env.mej.fixType(undefined));

  // MEJ page types no longer overwrite the core JournalEntry type.
  const journalEntry = {
    documentName: "JournalEntry",
    type: "base",
    flags: { "monks-enhanced-journal": { type: "person" } }
  };
  env.mej.fixType(journalEntry);
  assert.equal(journalEntry.type, "base");

  // MEJ's two special JournalEntry types remain supported.
  const folderEntry = {
    documentName: "JournalEntry",
    type: "base",
    flags: { "monks-enhanced-journal": { type: "folder" } }
  };
  env.mej.fixType(folderEntry);
  assert.equal(folderEntry.type, "folder");

  // JournalEntryPage handling still delegates to Monk's original logic.
  const page = { documentName: "JournalEntryPage", type: "text" };
  env.mej.fixType(page);
  assert.equal(env.originalFixTypeCalls.length, 1);
  assert.equal(page.type, "monks-enhanced-journal.person");

  // The MEJ page-sheet renderer now returns the inner render Promise.
  const personSheet = new env.PersonSheet();
  personSheet.enhancedjournal = { render: options => Promise.resolve({ renderer: "enhanced-journal", options }) };
  personSheet.trueElement = {};
  personSheet.activateListeners = async () => env.pageLifecycle.push("listeners");
  personSheet.subRender = async () => env.pageLifecycle.push("subrender");

  let finishPageParentRender;
  const pageParentGate = new Promise(resolve => {
    finishPageParentRender = resolve;
  });
  const pageOnRender = personSheet._onRender({}, { parentGate: pageParentGate });
  await Promise.resolve();
  assert.deepEqual(env.pageLifecycle, ["parent-start"],
    "the page sheet does not activate its body before Foundry's parent lifecycle finishes");
  finishPageParentRender();
  await pageOnRender;
  assert.deepEqual(env.pageLifecycle, ["parent-start", "parent-end", "listeners", "subrender"],
    "MEJ page listeners and subRender run after the inherited Foundry page render completes");

  const renderResult = personSheet.render({ force: false });
  assert.equal(typeof renderResult?.then, "function");
  const rendered = await renderResult;
  assert.equal(rendered.renderer, "enhanced-journal");
  assert.equal(rendered.options.force, false);

  // Reproduce Monk's real ordering: _preFirstRender creates tabs, calls
  // removeDuplicateTabs, and only afterward assigns this.tabs.active.
  class EnhancedJournal extends env.ApplicationV2 {
    constructor() {
      super();
      this.id = "MonksEnhancedJournal";
      this.tabs = [];
      this.subsheetRenderEvents = [];
    }
    async _onRender(_context, options) {
      // Reproduce MEJ 14.02: renderSubSheet() is started but not awaited.
      this.renderSubSheet(options);
      return "journal-host-rendered";
    }
    async renderSubSheet(options) {
      this.subsheetRenderEvents.push("start:" + options.page);
      if (options.gate) await options.gate;
      this.subsheetRenderEvents.push("end:" + options.page);
      return options.page;
    }
    async _preFirstRender(context, options) {
      await super._preFirstRender(context, options);
      this.tabs = [
        { entityId: "journal-1", active: false },
        { entityId: "journal-1", active: true },
        { entityId: "journal-2", active: false }
      ];
      this.removeDuplicateTabs();
      this.tabs.active = (findone = true) => {
        let tab = this.tabs.find(item => item.active);
        if (findone && !tab) tab = this.tabs[0];
        return tab;
      };
    }
    removeDuplicateTabs() {
      const uniqueTabs = this.tabs.filter((tab, index, self) =>
        index === self.findIndex(candidate => candidate.entityId === tab.entityId)
      );
      if (!uniqueTabs.some(tab => tab.active)) {
        const activeTab = this.tabs.active(true);
        if (activeTab) uniqueTabs.find(tab => tab.entityId === activeTab.entityId).active = true;
      }
      this.tabs = uniqueTabs;
    }
  }

  const enhancedJournal = new EnhancedJournal();
  state.applyDuplicateTabsOrder(enhancedJournal);
  assert.equal(state.applySubsheetRenderLifecycle(enhancedJournal), true,
    "the first EnhancedJournal render receives the awaited subsheet lifecycle patch");
  await enhancedJournal.render(true, {});
  assert.equal(enhancedJournal.tabs.length, 2);
  assert.equal(enhancedJournal.tabs[0].active, true, "the active duplicate survives without tabs.active being initialized");
  assert.equal(typeof enhancedJournal.tabs.active, "function", "Monk initializes tabs.active after duplicate removal");

  // The real MEJ Edit actions must create independent page editors. Reusing
  // page.sheet would retain its enhancedjournal owner and rerender the parent.
  const journalPageForEdit = {
    documentName: "JournalEntryPage",
    id: "edit-page",
    uuid: "JournalEntry.parent.JournalEntryPage.edit-page",
    isOwner: true,
    _getSheetClass: () => env.StandaloneJournalPageSheet,
    sheet: new env.StandaloneJournalPageSheet({ document: null })
  };
  journalPageForEdit.sheet.document = journalPageForEdit;
  const journalPageForObservedEdit = {
    documentName: "JournalEntryPage",
    id: "observed-page",
    uuid: "JournalEntry.parent.JournalEntryPage.observed-page",
    isOwner: true,
    _getSheetClass: () => env.StandaloneJournalPageSheet,
    sheet: new env.StandaloneJournalPageSheet({ document: null })
  };
  journalPageForObservedEdit.sheet.document = journalPageForObservedEdit;
  const journalPageOwner = {
    pages: new Map([
      [journalPageForEdit.id, journalPageForEdit],
      [journalPageForObservedEdit.id, journalPageForObservedEdit]
    ])
  };
  const journalSubsheet = new env.JournalEntrySheet();
  journalSubsheet.entry = journalPageOwner;
  journalSubsheet.pageId = journalPageForObservedEdit.id;
  enhancedJournal.subsheet = journalSubsheet;
  await enhancedJournal.renderSubSheet({ page: "patch-edit-actions" });

  const editAction = env.JournalEntrySheet.DEFAULT_OPTIONS.actions.editPage;
  const observedEditAction = env.JournalEntrySheet.DEFAULT_OPTIONS.actions.editObservedPage;
  const editActionResult = await editAction.call(journalSubsheet, {}, {
    closest: () => ({ dataset: { pageId: journalPageForEdit.id } })
  });
  const observedEditActionResult = await observedEditAction.call(journalSubsheet, {}, {});
  assert.equal(editActionResult.editor, journalPageForEdit.sheet,
    "Edit page uses MEJ's registered standalone page sheet for the requested JournalEntryPage");
  assert.equal(observedEditActionResult.editor, journalPageForObservedEdit.sheet,
    "Edit observed page uses the registered sheet for the currently displayed page");
  assert.equal(editActionResult.editor.renderOptions, true);
  assert.equal(observedEditActionResult.editor.renderOptions, true);
  assert.equal(
    editActionResult.editor[Symbol.for("tabbed-foundry.mej-standalone-page-editor")],
    true,
    "the MEJ page editor is marked before the original action calls render(true)"
  );
  assert.equal(env.getOriginalPageEditCalls(), 2,
    "the original MEJ actions still execute after their editor is marked");

  // When no cached document sheet is available, the adapter creates a clean
  // independent sheet rather than trying to render the MEJ-owned subsheet.
  const fallbackPage = {
    documentName: "JournalEntryPage",
    id: "fallback-page",
    uuid: "JournalEntry.parent.JournalEntryPage.fallback-page",
    isOwner: true,
    _getSheetClass: () => env.StandaloneJournalPageSheet
  };
  journalPageOwner.pages.set(fallbackPage.id, fallbackPage);
  const fallbackEditorResult = await editAction.call(journalSubsheet, {}, {
    closest: () => ({ dataset: { pageId: fallbackPage.id } })
  });
  assert.equal(fallbackEditorResult.editor.document, fallbackPage);
  assert.equal(fallbackEditorResult.options.force, true);
  assert.equal(
    fallbackEditorResult.editor[Symbol.for("tabbed-foundry.mej-standalone-page-editor")],
    true
  );
  enhancedJournal.subsheetRenderEvents.length = 0;

  // MEJ 14.02 does not await renderSubSheet() from _onRender(). Tabbed must
  // await that async page render and serialize a following Journal tab switch
  // so both pages cannot replace the same .content > section concurrently.
  let finishFirstSubsheet;
  const firstSubsheetGate = new Promise(resolve => {
    finishFirstSubsheet = resolve;
  });
  let firstHostRenderFinished = false;
  const firstSubsheetRender = enhancedJournal._onRender({}, {
    page: "first-page",
    gate: firstSubsheetGate
  }).then(result => {
    firstHostRenderFinished = true;
    return result;
  });
  await Promise.resolve();
  assert.deepEqual(enhancedJournal.subsheetRenderEvents, ["start:first-page"],
    "the first Journal page begins rendering");
  assert.equal(firstHostRenderFinished, false,
    "EnhancedJournal._onRender remains pending while its subsheet is rendering");

  const secondSubsheetRender = enhancedJournal._onRender({}, { page: "second-page" });
  await Promise.resolve();
  assert.deepEqual(enhancedJournal.subsheetRenderEvents, ["start:first-page"],
    "the next Journal page waits until the first page releases the shared content element");

  finishFirstSubsheet();
  const [firstHostRenderResult, secondHostRenderResult] = await Promise.all([
    firstSubsheetRender,
    secondSubsheetRender
  ]);
  assert.equal(firstHostRenderResult, "journal-host-rendered");
  assert.equal(secondHostRenderResult, "journal-host-rendered");
  assert.deepEqual(
    enhancedJournal.subsheetRenderEvents,
    ["start:first-page", "end:first-page", "start:second-page", "end:second-page"],
    "MEJ page bodies finish in order without overlapping their DOM replacement"
  );

  // MEJ 14.02 starts open() without awaiting it from openJournalEntry().
  // Tabbed's instance patch must serialize a subsequent route request behind
  // that still-running navigation rather than allowing the two to race.
  let finishFirstNavigation;
  const openOrder = [];
  enhancedJournal.open = function (document) {
    openOrder.push(document.id);
    if (document.id === "first-navigation") {
      return new Promise(resolve => {
        finishFirstNavigation = () => {
          this.lastOpenedDocument = document;
          resolve(true);
        };
      });
    }
    this.lastOpenedDocument = document;
    return Promise.resolve(true);
  };
  assert.equal(state.applyNavigationPromise(enhancedJournal), true);
  const firstNavigation = enhancedJournal.open({ id: "first-navigation" });
  await Promise.resolve();
  const secondNavigation = enhancedJournal.open({ id: "tabbed-navigation" });
  await Promise.resolve();
  assert.deepEqual(openOrder, ["first-navigation"],
    "a second MEJ navigation waits while its previous asynchronous open is still active");
  finishFirstNavigation();
  await Promise.all([firstNavigation, secondNavigation]);
  assert.deepEqual(openOrder, ["first-navigation", "tabbed-navigation"]);
  assert.equal(enhancedJournal.lastOpenedDocument.id, "tabbed-navigation",
    "the awaited Tabbed navigation completes last and owns the active MEJ destination");

  // Static MEJ.openJournalEntry() calls journal.open() without awaiting it.
  // When the resulting Journal sheet reaches Tabbed's router, it must await
  // the existing in-flight open instead of invoking open() a second time.
  const duplicatedTarget = {
    id: "same-entry-page",
    uuid: "JournalEntry.same-entry",
    documentName: "JournalEntry"
  };
  const firstDuplicateRequest = enhancedJournal.open(duplicatedTarget);
  const pendingLookup = enhancedJournal[Symbol.for("tabbed-foundry.mej-pending-navigation")];
  assert.equal(typeof pendingLookup, "function");
  assert.equal(pendingLookup(duplicatedTarget), firstDuplicateRequest,
    "Tabbed can find and await MEJ's already-running Journal navigation");
  const secondDuplicateRequest = enhancedJournal.open(duplicatedTarget);
  assert.equal(secondDuplicateRequest, firstDuplicateRequest,
    "repeated requests for the same in-flight JournalEntry share one Promise");
  await secondDuplicateRequest;
  assert.deepEqual(openOrder.slice(-1), ["same-entry-page"],
    "MEJ open() is called only once for the same pending JournalEntry");

  // Two sibling JournalEntryPages are different navigation destinations even
  // though they share a parent JournalEntry. A pending page request must not
  // cause a later request for another page to be coalesced into the first.
  const pageNavigationJournal = new EnhancedJournal();
  let finishFirstPageNavigation;
  const pageNavigationOrder = [];
  pageNavigationJournal.open = function (page) {
    pageNavigationOrder.push(page.id);
    if (page.id === "first-page-destination") {
      return new Promise(resolve => {
        finishFirstPageNavigation = () => {
          this.lastOpenedDocument = page;
          resolve(true);
        };
      });
    }
    this.lastOpenedDocument = page;
    return Promise.resolve(true);
  };
  assert.equal(state.applyNavigationPromise(pageNavigationJournal), true);
  const sharedJournalParent = {
    documentName: "JournalEntry",
    id: "shared-parent",
    uuid: "JournalEntry.shared-parent"
  };
  const firstPageDestination = {
    documentName: "JournalEntryPage",
    id: "first-page-destination",
    uuid: "JournalEntry.shared-parent.JournalEntryPage.first-page-destination",
    parent: sharedJournalParent
  };
  const secondPageDestination = {
    documentName: "JournalEntryPage",
    id: "second-page-destination",
    uuid: "JournalEntry.shared-parent.JournalEntryPage.second-page-destination",
    parent: sharedJournalParent
  };
  const firstPageNavigation = pageNavigationJournal.open(firstPageDestination);
  await Promise.resolve();
  const secondPageNavigation = pageNavigationJournal.open(secondPageDestination);
  await Promise.resolve();
  assert.deepEqual(pageNavigationOrder, ["first-page-destination"],
    "the second sibling-page navigation waits rather than being mistaken for a duplicate");
  finishFirstPageNavigation();
  await Promise.all([firstPageNavigation, secondPageNavigation]);
  assert.deepEqual(pageNavigationOrder, ["first-page-destination", "second-page-destination"],
    "both distinct page destinations are eventually opened in order");
  assert.equal(pageNavigationJournal.lastOpenedDocument, secondPageDestination,
    "the second sibling page becomes the final active navigation destination");

  // Repeated opens of the exact same page still coalesce, even though its
  // parent aliases are no longer stored by page requests.
  const duplicatePageJournal = new EnhancedJournal();
  let finishDuplicatePageNavigation;
  let duplicatePageOpenCount = 0;
  duplicatePageJournal.open = function (page) {
    duplicatePageOpenCount += 1;
    return new Promise(resolve => {
      finishDuplicatePageNavigation = () => {
        this.lastOpenedDocument = page;
        resolve(true);
      };
    });
  };
  assert.equal(state.applyNavigationPromise(duplicatePageJournal), true);
  const firstDuplicatePage = duplicatePageJournal.open(firstPageDestination);
  await Promise.resolve();
  const secondDuplicatePage = duplicatePageJournal.open(firstPageDestination);
  assert.equal(secondDuplicatePage, firstDuplicatePage,
    "the same JournalEntryPage request shares its existing pending Promise");
  assert.equal(duplicatePageOpenCount, 1,
    "the exact same JournalEntryPage is only opened once while pending");
  finishDuplicatePageNavigation();
  await secondDuplicatePage;

  // A page render that follows the opening of its parent JournalEntry should
  // still be able to await that parent navigation. This alias is lookup-only:
  // it must not make two different page requests collide with each other.
  const parentHandoffJournal = new EnhancedJournal();
  let finishParentHandoff;
  const parentHandoffOrder = [];
  parentHandoffJournal.open = function (document) {
    parentHandoffOrder.push(document.id);
    if (document === sharedJournalParent) {
      return new Promise(resolve => {
        finishParentHandoff = () => {
          this.lastOpenedDocument = document;
          resolve(true);
        };
      });
    }
    this.lastOpenedDocument = document;
    return Promise.resolve(true);
  };
  assert.equal(state.applyNavigationPromise(parentHandoffJournal), true);
  const parentNavigation = parentHandoffJournal.open(sharedJournalParent);
  await Promise.resolve();
  const pageDuringParentNavigation = parentHandoffJournal.open(firstPageDestination);
  assert.equal(pageDuringParentNavigation, parentNavigation,
    "a JournalEntryPage render reuses the pending open() of its parent JournalEntry");
  assert.equal(parentHandoffJournal[Symbol.for("tabbed-foundry.mej-pending-navigation")](firstPageDestination), parentNavigation,
    "the pending-navigation lookup retains the parent-to-page handoff");
  finishParentHandoff();
  await pageDuringParentNavigation;
  assert.deepEqual(parentHandoffOrder, ["shared-parent"],
    "the parent-to-page handoff does not start a redundant second navigation");

  // The page style hook is installed only for MEJ subsheets.
  const pageHook = (env.hooks.get("renderJournalPageSheet") ?? [])[0];
  assert.equal(typeof pageHook, "function");
  const html = {};
  pageHook({ enhancedjournal: true, document: { type: "person" }, constructor: env.PersonSheet }, html);
  assert.equal(html.styleApplied, true);

  // Disabled / absent Monk: no compatibility changes are applied.
  const noMej = await boot({ mejActive: false });
  assert.equal(noMej.registrations.length, 0);
  assert.equal(noMej.mej.fixType, noMej.originalFixType, "the Monk API is untouched when Monk is disabled");
  assert.equal(noMej.game[Symbol.for("tabbed-foundry.integrations")].mejCompatibility.active, false);

  // A different MEJ version is not patched by code specific to 14.02.
  const newerMej = await boot({ mejVersion: "14.03" });
  assert.equal(newerMej.registrations.length, 0);
  assert.equal(newerMej.game[Symbol.for("tabbed-foundry.integrations")].mejCompatibility.active, false);

  // Do not double-patch when the old standalone compatibility module remains active.
  const standalone = await boot({ standaloneActive: true });
  assert.equal(standalone.registrations.length, 0);
  assert.equal(standalone.mej.fixType, standalone.originalFixType, "the standalone patch remains the only active compatibility layer");
  assert.match(
    standalone.game[Symbol.for("tabbed-foundry.integrations")].mejCompatibility.skippedReason,
    /módulo separado/
  );

  // Without the central ApplicationV2 router, the instance-local MEJ patch
  // cannot be dispatched and the integration reports a partial status.
  const failedWrapper = await boot({ routerAvailable: false });
  assert.equal(failedWrapper.registrations.length, 0);
  assert.equal(failedWrapper.game[Symbol.for("tabbed-foundry.integrations")].mejCompatibility.active, false);

  // The bundled MEJ adapter must remain completely inactive on player
  // clients, leaving Monk's methods and page-sheet hooks untouched.
  const playerClient = await boot({ role: 1 });
  const playerState = playerClient.game[Symbol.for("tabbed-foundry.integrations")]?.mejCompatibility;
  assert.equal(playerClient.mej.fixType, playerClient.originalFixType,
    "non-GM clients do not patch Monk's methods");
  assert.equal(playerClient.registrations.length, 0);
  assert.equal(playerClient.hooks.has("renderJournalPageSheet"), false,
    "non-GM clients do not install MEJ page-style hooks");
  assert.match(playerState.skippedReason, /exclusivo do GM/);

  const assistantClient = await boot({ role: 3 });
  const assistantState = assistantClient.game[Symbol.for("tabbed-foundry.integrations")]?.mejCompatibility;
  assert.equal(assistantClient.mej.fixType, assistantClient.originalFixType,
    "Assistant users do not receive the GM-only MEJ patches");
  assert.match(assistantState.skippedReason, /exclusivo do GM/);

  console.log("Tabbed Foundry MEJ integration smoke tests passed.");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
