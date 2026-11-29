const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "scripts", "integrations", "tabbed-popups.js"), "utf8");

(async () => {
  const hooks = new Map();
  const registrations = [];
  const timers = [];
  const documentListeners = new Map();

  class ApplicationV2 {
    constructor() {
      this.rendered = false;
      this.parent = null;
      this.element = {
        ownerDocument: null,
        classList: {
          values: new Set(),
          add(value) { this.values.add(value); },
          remove(value) { this.values.delete(value); },
          contains(value) { return this.values.has(value); }
        }
      };
    }
    async render(options = {}) {
      this.rendered = true;
      this.renderOptions = options;
      this.nativeRenderCalls = (this.nativeRenderCalls ?? 0) + 1;
      return this;
    }
  }
  class DialogV2 extends ApplicationV2 {}

  const host = {
    rendered: true,
    window: { windowId: "tabbed-window" },
    _tabbedApps: new Map(),
    _enqueueTransition: operation => operation(),
    async ensureDetachedWindow() { this.ensureCalls = (this.ensureCalls ?? 0) + 1; },
    async renderChild(app, options) {
      this.children ??= new Map();
      this.children.set(app.id, app);
      app.parent = this;
      await app.render(options);
      return app;
    },
    async adopt(app, options) {
      this._tabbedApps.set(app.id, app);
      this.children.set(app.id, app);
      app.parent = this;
      await app.render(options);
      this.adoptedApps ??= [];
      this.adoptedApps.push(app);
      this.frontCalls = (this.frontCalls ?? 0) + 1;
      return app;
    },
    bringToFront() { this.frontCalls = (this.frontCalls ?? 0) + 1; }
  };

  function makeDocument() {
    const listeners = new Map();
    let focused = true;
    return {
      listeners,
      setFocused(value) { focused = value; },
      document: {
        defaultView: { setTimeout(callback) { timers.push(callback); } },
        hasFocus() { return focused; },
        addEventListener(type, callback, capture) { listeners.set(type, { callback, capture }); },
        removeEventListener(type) { listeners.delete(type); }
      }
    };
  }
  const firstDocument = makeDocument();
  const doc = firstDocument.document;
  host.element = { ownerDocument: doc };
  const target = {};
  const child = {
    rendered: true,
    element: { ownerDocument: doc, contains: value => value === target }
  };
  host._tabbedApps.set("journal", child);

  const combatButton = {};
  const combatTracker = {
    rendered: true,
    constructor: { name: "CombatTracker" },
    element: {
      ownerDocument: doc,
      contains: value => value === combatButton
    }
  };
  host._tabbedApps.set("combat-tracker", combatTracker);

  const secondHost = {
    rendered: true,
    window: { windowId: "tabbed-window-2" },
    _tabbedApps: new Map(),
    _enqueueTransition: operation => operation(),
    async ensureDetachedWindow() { this.ensureCalls = (this.ensureCalls ?? 0) + 1; },
    async renderChild(app, options) {
      this.children ??= new Map();
      this.children.set(app.id, app);
      app.parent = this;
      await app.render(options);
      return app;
    },
    async adopt(app, options) {
      this._tabbedApps.set(app.id, app);
      this.children.set(app.id, app);
      app.parent = this;
      await app.render(options);
      this.adoptedApps ??= [];
      this.adoptedApps.push(app);
      this.frontCalls = (this.frontCalls ?? 0) + 1;
      return app;
    },
    bringToFront() { this.frontCalls = (this.frontCalls ?? 0) + 1; }
  };
  const secondDocument = makeDocument();
  const doc2 = secondDocument.document;
  secondHost.element = { ownerDocument: doc2 };
  const target2 = {};
  const child2 = {
    rendered: true,
    element: { ownerDocument: doc2, contains: value => value === target2 }
  };
  secondHost._tabbedApps.set("items", child2);

  const module = {
    api: {
      enabled: true,
      host,
      get instances() { return [host, secondHost]; }
    }
  };
  class Combat {
    async endCombat() { return this; }
  }
  const context = {
    foundry: {
      applications: { api: { ApplicationV2, DialogV2 } },
      documents: { Combat }
    },
    game: { modules: { get(id) { return id === "tabbed-foundry" ? module : id === "lib-wrapper" ? { active: true } : null; } } },
    Hooks: {
      once(name, callback) { const list = hooks.get(name) ?? []; list.push(callback); hooks.set(name, list); },
      on(name, callback) { const list = hooks.get(name) ?? []; list.push(callback); hooks.set(name, list); }
    },
    libWrapper: {
      register(packageId, target, fn, type) { registrations.push({ packageId, target, fn, type }); }
    },
    console,
    WeakMap,
    WeakSet,
    Map,
    Set,
    Promise
  };

  vm.runInNewContext(source, context, { filename: "tabbed-popups.js" });
  for (const callback of hooks.get("init") ?? []) callback();

  const applicationRegistration = registrations.find(entry => entry.target === "foundry.applications.api.ApplicationV2.prototype.render");
  assert.ok(applicationRegistration, "ApplicationV2 render is intercepted for contextual pop-up capture");
  assert.ok(!registrations.some(entry => entry.target === "foundry.applications.api.DialogV2.prototype.render"), "the inherited DialogV2 render is not wrapped twice");
  assert.ok(registrations.some(entry => entry.target.endsWith("DocumentDirectory.prototype._onCreateEntry")), "directory create actions receive a scoped context");
  assert.ok(registrations.some(entry => entry.target.endsWith("DocumentDirectory.prototype._onCreateFolder")), "directory folder actions receive a scoped context");
  assert.ok(registrations.some(entry => entry.target.endsWith("DocumentDirectory.prototype._onClickEntry")), "opening an existing directory entry receives a scoped context");
  assert.ok(registrations.some(entry => entry.target === "foundry.applications.api.ApplicationV2.prototype._onClickAction"), "generic ApplicationV2 actions receive an async capture scope");
  const combatActionRegistration = registrations.find(entry =>
    entry.target === "foundry.applications.sidebar.tabs.CombatTracker.prototype._onClickAction"
  );
  assert.ok(combatActionRegistration, "CombatTracker actions receive an async capture scope");
  const combatEndRegistration = registrations.find(entry =>
    entry.target === "foundry.documents.Combat.prototype.endCombat"
  );
  assert.ok(combatEndRegistration, "the native Combat.endCombat method receives a capture scope");

  for (const callback of hooks.get("renderApplicationV2") ?? []) {
    callback(host, { ownerDocument: doc });
    callback(secondHost, { ownerDocument: doc2 });
  }
  const click = firstDocument.listeners.get("click");
  assert.ok(click?.capture, "the host document listener runs in capture phase");
  click.callback({ target });

  const dialog = new DialogV2();
  dialog.id = "create-journal-dialog";
  dialog.element.ownerDocument = doc;
  const nativeRender = async function (options) {
    return DialogV2.prototype.render.call(this, options);
  };

  const result = await applicationRegistration.fn.call(dialog, nativeRender, { force: true });
  assert.equal(result, dialog);
  assert.equal(dialog.parent, host, "the dialog is registered as a managed child of Tabbed");
  assert.equal(host.children.get(dialog.id), dialog);
  assert.equal(dialog.element.classList.contains("tabbed-foundry-popup"), true, "the dialog receives popup overlay styling");
  assert.equal(dialog.renderOptions.force, true, "render options are preserved");
  assert.equal(host.frontCalls, 1, "the host is brought to front after the popup opens");

  // Foundry's native Combat.endCombat awaits DialogV2.confirm. The wrapper
  // resolves the CombatTracker displaying this encounter and keeps the
  // confirmation in that host even when rendering follows asynchronous work.
  const combat = new Combat();
  combatTracker.viewed = combat;
  let resolveCombatEnd;
  const combatEndGate = new Promise(resolve => {
    resolveCombatEnd = resolve;
  });
  const endCombatDialog = new DialogV2();
  endCombatDialog.id = "end-combat-confirmation";
  endCombatDialog.element.ownerDocument = doc;
  const endCombatPromise = combatEndRegistration.fn.call(
    combat,
    async function () {
      await combatEndGate;
      return applicationRegistration.fn.call(
        endCombatDialog,
        async function (options) {
          this.rendered = true;
          this.renderOptions = options;
          return this;
        },
        { force: true }
      );
    }
  );
  await Promise.resolve();
  resolveCombatEnd();
  const endCombatResult = await endCombatPromise;
  assert.equal(endCombatResult, endCombatDialog);
  assert.equal(endCombatDialog.parent, host, "the End Combat confirmation is rendered inside the same Tabbed host");
  assert.equal(endCombatDialog.element.classList.contains("tabbed-foundry-popup"), true);
  assert.equal(host.children.get(endCombatDialog.id), endCombatDialog);

  // Generic ApplicationV2 pop-ups (for example FilePicker or ImagePopout)
  // must be captured just like DialogV2 instead of remaining behind the host.
  click.callback({ target });
  class FilePicker extends ApplicationV2 {}
  const filePicker = new FilePicker();
  filePicker.id = "file-picker-popup";
  filePicker.element.ownerDocument = doc;
  const filePickerResult = await applicationRegistration.fn.call(
    filePicker,
    async function (options) {
      this.rendered = true;
      this.renderOptions = options;
      return this;
    },
    { force: true }
  );
  assert.equal(filePickerResult, filePicker);
  assert.equal(filePicker.parent, host, "generic ApplicationV2 pop-ups are managed by Tabbed");
  assert.equal(host.children.get(filePicker.id), filePicker);
  assert.equal(filePicker.element.classList.contains("tabbed-foundry-popup"), true);
  assert.equal(filePicker.renderOptions.force, true);
  assert.equal(host.frontCalls, 3, "the host is raised after each captured pop-up");

  // A pop-up already adopted by the host must itself be recognized as the
  // source of a later interaction, so second-level pop-ups stay in Tabbed too.
  const nestedTarget = {};
  filePicker.element.contains = value => value === nestedTarget;
  click.callback({ target: nestedTarget });
  const nestedDialog = new DialogV2();
  nestedDialog.id = "nested-popup-dialog";
  const nestedResult = await applicationRegistration.fn.call(
    nestedDialog,
    async function (options) {
      this.rendered = true;
      this.renderOptions = options;
      return this;
    },
    { force: true }
  );
  assert.equal(nestedResult, nestedDialog);
  assert.equal(nestedDialog.parent, host, "a pop-up opened from another managed pop-up stays in Tabbed");
  assert.equal(host.children.get(nestedDialog.id), nestedDialog);
  assert.equal(host.frontCalls, 4);

  // A normal document sheet opened from the directory must become a
  // first-class Tabbed tab, rather than an invisible child outside the tab tree.
  class JournalEntrySheet extends ApplicationV2 {}
  const journalSheet = new JournalEntrySheet();
  journalSheet.id = "journal-entry-sheet";
  journalSheet.element.ownerDocument = doc;
  click.callback({ target });
  const journalResult = await applicationRegistration.fn.call(
    journalSheet,
    async function (options) {
      this.rendered = true;
      this.renderOptions = options;
      return this;
    },
    { force: true }
  );
  assert.equal(journalResult, journalSheet);
  assert.equal(journalSheet.parent, host, "a Journal sheet is owned by the Tabbed host");
  assert.equal(host._tabbedApps.get(journalSheet.id), journalSheet, "a Journal sheet is registered in the Tabbed tab collection");
  assert.ok(host.adoptedApps.includes(journalSheet), "a normal document sheet uses the adoption flow");
  assert.equal(journalSheet.element.classList.contains("tabbed-foundry-popup"), false, "a Journal sheet is not styled as a modal overlay");

  // A pre-existing ApplicationV2 instance is not re-parented just because its
  // render method is called from a click inside a Tabbed child.
  click.callback({ target });
  const existingPopup = new FilePicker();
  existingPopup.id = "existing-file-picker";
  existingPopup.rendered = true;
  existingPopup.element.ownerDocument = doc;
  let existingNativeCalls = 0;
  await applicationRegistration.fn.call(existingPopup, async function () {
    existingNativeCalls += 1;
    return this;
  }, { force: true });
  assert.equal(existingNativeCalls, 1, "already-rendered ApplicationV2 instances keep native refresh behavior");
  assert.equal(existingPopup.parent, null, "an existing application is not adopted a second time");

  // A second macro-created host is first rendered in the main document, then
  // detached into its own Electron document. The hook must move its capture
  // listener from the former document to the new one.
  const detachedMacroDocument = makeDocument();
  const detachedMacroWindow = { document: detachedMacroDocument.document };
  for (const callback of hooks.get("openDetachedWindow") ?? []) {
    callback("tabbed-window-2", detachedMacroWindow);
  }
  assert.equal(secondDocument.listeners.has("click"), false, "the macro host stops listening in its previous document");
  secondHost.element.ownerDocument = detachedMacroDocument.document;
  child2.element.ownerDocument = detachedMacroDocument.document;

  const click2 = detachedMacroDocument.listeners.get("click");
  assert.ok(click2?.capture, "the detached macro host binds its own document listener");
  click2.callback({ target: target2 });
  const secondHostDialog = new DialogV2();
  secondHostDialog.id = "macro-session-dialog";
  const secondHostResult = await applicationRegistration.fn.call(
    secondHostDialog,
    async function (options) {
      this.rendered = true;
      this.renderOptions = options;
      return this;
    },
    { force: true }
  );
  assert.equal(secondHostResult, secondHostDialog);
  assert.equal(secondHostDialog.parent, secondHost, "a macro-session dialog belongs to its own host");
  assert.equal(secondHost.children.get(secondHostDialog.id), secondHostDialog);
  assert.equal(host.children.get(dialog.id), dialog, "the first host keeps its original dialog");
  assert.equal(secondHost.frontCalls, 1);

  for (const timer of timers) timer();

  const standalone = new DialogV2();
  let standaloneNativeCalls = 0;
  await applicationRegistration.fn.call(standalone, async function () {
    standaloneNativeCalls += 1;
    return this;
  }, {});
  assert.equal(standaloneNativeCalls, 1, "dialogs without a Tabbed click context retain native rendering");

  const directoryEntryRegistration = registrations.find(entry =>
    entry.target.endsWith("DocumentDirectory.prototype._onCreateEntry")
  );
  assert.ok(directoryEntryRegistration, "directory entry wrapper is available");

  // The exact app instance must be a Tabbed child. Sharing ownerDocument with
  // the host is not enough: the native Foundry sidebar can share that document.
  const nativeDirectory = { element: { ownerDocument: doc } };
  const nativeDirectoryDialog = new DialogV2();
  let nativeDirectoryCalls = 0;
  await directoryEntryRegistration.fn.call(
    nativeDirectory,
    () => applicationRegistration.fn.call(nativeDirectoryDialog, async function () {
      nativeDirectoryCalls += 1;
      return this;
    }, {}),
    { type: "click" },
    { ownerDocument: doc }
  );
  assert.equal(
    nativeDirectoryCalls,
    1,
    "a native directory in the same document must not send its dialog into Tabbed"
  );
  assert.equal(nativeDirectoryDialog.parent, null);

  // A directory app that is actually managed by Tabbed may route its dialog.
  const childDirectoryDialog = new DialogV2();
  childDirectoryDialog.id = "child-directory-dialog";
  let childDirectoryCalls = 0;
  await directoryEntryRegistration.fn.call(
    child,
    () => applicationRegistration.fn.call(childDirectoryDialog, async function () {
      childDirectoryCalls += 1;
      return this;
    }, {}),
    { type: "click" },
    { ownerDocument: doc }
  );
  assert.equal(childDirectoryCalls, 0, "the native render is bypassed for a managed Tabbed child");
  assert.equal(childDirectoryDialog.parent, host, "dialogs from managed directory children are captured");

  // Directory actions can finish asynchronous document work before they
  // create the new sheet. The host context must survive that await and route
  // the first new ApplicationV2 into the same Tabbed window.
  let resolveDirectoryOperation;
  const pendingDirectoryOperation = new Promise(resolve => {
    resolveDirectoryOperation = resolve;
  });
  const delayedJournalSheet = new JournalEntrySheet();
  delayedJournalSheet.id = "delayed-journal-sheet";
  const directoryOperation = directoryEntryRegistration.fn.call(
    child,
    async () => {
      await pendingDirectoryOperation;
      return applicationRegistration.fn.call(
        delayedJournalSheet,
        async function (options) {
          this.rendered = true;
          this.renderOptions = options;
          return this;
        },
        { force: true }
      );
    },
    { type: "click" },
    { ownerDocument: doc }
  );

  await Promise.resolve();

  // If focus moves to the main Foundry window while the directory operation
  // is waiting, unrelated renders there must not be stolen by this Tabbed host.
  firstDocument.setFocused(false);
  const outsideWindowApp = new JournalEntrySheet();
  outsideWindowApp.id = "outside-window-sheet";
  let outsideNativeCalls = 0;
  await applicationRegistration.fn.call(outsideWindowApp, async function () {
    outsideNativeCalls += 1;
    return this;
  }, {});
  assert.equal(outsideNativeCalls, 1, "an app opened in another focused window keeps its native rendering");
  assert.equal(host._tabbedApps.has(outsideWindowApp.id), false);

  firstDocument.setFocused(true);
  resolveDirectoryOperation();
  const delayedResult = await directoryOperation;
  assert.equal(delayedResult, delayedJournalSheet);
  assert.equal(delayedJournalSheet.parent, host, "a sheet rendered after async directory work is captured");
  assert.equal(host.children.get(delayedJournalSheet.id), delayedJournalSheet);
  assert.equal(host._tabbedApps.get(delayedJournalSheet.id), delayedJournalSheet, "a delayed Journal sheet becomes a tab after async directory work");

  // Once the action and its capture scope have completed, standalone Foundry
  // applications must keep their native rendering behavior.
  const postAsyncStandalone = new DialogV2();
  let postAsyncNativeCalls = 0;
  await applicationRegistration.fn.call(postAsyncStandalone, async function () {
    postAsyncNativeCalls += 1;
    return this;
  }, {});
  assert.equal(postAsyncNativeCalls, 1, "applications outside an active Tabbed action remain native");

  console.log("Tabbed Foundry popup smoke tests passed.");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
