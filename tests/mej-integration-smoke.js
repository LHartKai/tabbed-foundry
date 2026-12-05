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
  routerAvailable = true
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

  class SheetBase {
    render(options) {
      return Promise.resolve({ renderer: "parent", options });
    }
  }
  class EnhancedJournalSheet extends SheetBase {
    render() {
      // The broken 14.02 implementation forgot to return its inner Promise.
      this.originalRenderWasCalled = true;
    }
  }
  class PersonSheet extends EnhancedJournalSheet {
    static updateStyle(_event, html) {
      html.styleApplied = true;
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
    user: { id: "test-user" },
    modules: { get(id) { return modules.get(id) ?? null; } },
    MonksEnhancedJournal: mej
  };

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
    CONST: { DOCUMENT_OWNERSHIP_LEVELS: { OBSERVER: 2 } },
    console: { info() {}, warn() {}, error() {} },
    Object,
    Symbol,
    Promise
  };

  // This unit test isolates the MEJ module and simulates the central router
  // already installed by the earlier Tabbed integration script.
  game[Symbol.for("tabbed-foundry.applicationv2-router-installed")] = routerAvailable;
  vm.runInNewContext(source, context, { filename: "monks-enhanced-journal.js" });
  for (const callback of hooks.get("setup") ?? []) await callback();

  return {
    context, game, hooks, registrations, modules, mej, originalFixType,
    ApplicationV2, EnhancedJournalSheet, PersonSheet, originalFixTypeCalls
  };
}

(async () => {
  const env = await boot();
  const state = env.game[Symbol.for("tabbed-foundry.integrations")]?.mejCompatibility;

  assert.equal(state.active, true, "MEJ 14.02 integration is active");
  assert.deepEqual(
    { ...state.applied },
    { fixType: true, pageRenderPromise: true, duplicateTabsOrder: true, pageStyles: true }
  );
  assert.equal(env.registrations.length, 0,
    "MEJ duplicate-tab compatibility no longer registers a second ApplicationV2.render wrapper");
  assert.equal(typeof state.applyDuplicateTabsOrder, "function",
    "the central popup router receives an instance-local MEJ patch callback");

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

  // The duplicate-tab fix is exported to Tabbed's central ApplicationV2 router.
  assert.equal(typeof state.applyDuplicateTabsOrder, "function");
  const duplicateJournal = new EnhancedJournal();
  duplicateJournal.tabs = [
    { entityId: "journal-a", active: false },
    { entityId: "journal-a", active: true },
    { entityId: "journal-b", active: false }
  ];
  state.applyDuplicateTabsOrder(duplicateJournal);
  duplicateJournal.removeDuplicateTabs();
  assert.equal(duplicateJournal.tabs.length, 2);
  assert.equal(duplicateJournal.tabs[0].active, true,
    "MEJ's active duplicate survives the initialization-order compatibility patch");
  assert.equal(env.registrations.length, 0,
    "MEJ does not register a duplicate ApplicationV2.render wrapper");

  const enhancedJournal = new EnhancedJournal();
  state.applyDuplicateTabsOrder(enhancedJournal);
  await enhancedJournal.render(true, {});
  assert.equal(enhancedJournal.tabs.length, 2);
  assert.equal(enhancedJournal.tabs[0].active, true, "the active duplicate survives without tabs.active being initialized");
  assert.equal(typeof enhancedJournal.tabs.active, "function", "Monk initializes tabs.active after duplicate removal");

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

  // If the central ApplicationV2 router is unavailable, the MEJ duplicate-tab
  // shim cannot be dispatched and the integration must report partial status.
  const failedWrapper = await boot({ routerAvailable: false });
  assert.equal(failedWrapper.registrations.length, 0);
  assert.equal(failedWrapper.game[Symbol.for("tabbed-foundry.integrations")].mejCompatibility.active, false);

  console.log("Tabbed Foundry MEJ integration smoke tests passed.");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
