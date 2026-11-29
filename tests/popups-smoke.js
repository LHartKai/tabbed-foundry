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

  class DialogV2 {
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
      return this;
    }
  }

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
    bringToFront() { this.frontCalls = (this.frontCalls ?? 0) + 1; }
  };

  const doc = {
    defaultView: { setTimeout(callback) { timers.push(callback); } },
    addEventListener(type, callback, capture) { documentListeners.set(type, { callback, capture }); },
    removeEventListener(type) { documentListeners.delete(type); }
  };
  host.element = { ownerDocument: doc };
  const target = {};
  const child = {
    rendered: true,
    element: { ownerDocument: doc, contains: value => value === target }
  };
  host._tabbedApps.set("journal", child);

  const module = { api: { enabled: true, host } };
  const context = {
    foundry: { applications: { api: { DialogV2 } } },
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

  const dialogRegistration = registrations.find(entry => entry.target === "foundry.applications.api.DialogV2.prototype.render");
  assert.ok(dialogRegistration, "DialogV2 render is intercepted");
  assert.ok(!registrations.some(entry => entry.target === "foundry.applications.api.ApplicationV2.prototype.render"), "ApplicationV2 render is not globally intercepted");
  assert.ok(registrations.some(entry => entry.target.endsWith("DocumentDirectory.prototype._onCreateEntry")), "directory create actions receive a scoped context");
  assert.ok(registrations.some(entry => entry.target.endsWith("DocumentDirectory.prototype._onCreateFolder")), "directory folder actions receive a scoped context");

  for (const callback of hooks.get("renderApplicationV2") ?? []) callback(host, { ownerDocument: doc });
  const click = documentListeners.get("click");
  assert.ok(click?.capture, "the host document listener runs in capture phase");
  click.callback({ target });

  const dialog = new DialogV2();
  dialog.id = "create-journal-dialog";
  dialog.element.ownerDocument = doc;
  const nativeRender = async function (options) {
    return DialogV2.prototype.render.call(this, options);
  };

  const result = await dialogRegistration.fn.call(dialog, nativeRender, { force: true });
  assert.equal(result, dialog);
  assert.equal(dialog.parent, host, "the dialog is registered as a managed child of Tabbed");
  assert.equal(host.children.get(dialog.id), dialog);
  assert.equal(dialog.element.classList.contains("tabbed-foundry-popup"), true, "the dialog receives popup overlay styling");
  assert.equal(dialog.renderOptions.force, true, "render options are preserved");
  assert.equal(host.frontCalls, 1, "the host is brought to front after the popup opens");

  for (const timer of timers) timer();

  const standalone = new DialogV2();
  let standaloneNativeCalls = 0;
  await dialogRegistration.fn.call(standalone, async function () {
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
    () => dialogRegistration.fn.call(nativeDirectoryDialog, async function () {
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
    () => dialogRegistration.fn.call(childDirectoryDialog, async function () {
      childDirectoryCalls += 1;
      return this;
    }, {}),
    { type: "click" },
    { ownerDocument: doc }
  );
  assert.equal(childDirectoryCalls, 0, "the native render is bypassed for a managed Tabbed child");
  assert.equal(childDirectoryDialog.parent, host, "dialogs from managed directory children are captured");

  // A directory action may return a promise that remains pending. Its global
  // capture context must still be released synchronously, otherwise dialogs
  // from unrelated Foundry UI can be moved into Tabbed while it is pending.
  let resolveDirectoryOperation;
  const pendingDirectoryOperation = new Promise(resolve => {
    resolveDirectoryOperation = resolve;
  });
  const directoryOperation = directoryEntryRegistration.fn.call(
    child,
    () => pendingDirectoryOperation,
    { type: "click" },
    { ownerDocument: doc }
  );

  const unrelatedDialog = new DialogV2();
  let unrelatedNativeCalls = 0;
  await dialogRegistration.fn.call(unrelatedDialog, async function () {
    unrelatedNativeCalls += 1;
    return this;
  }, {});
  assert.equal(
    unrelatedNativeCalls,
    1,
    "an unrelated dialog stays in the native Foundry window while an async directory operation is pending"
  );

  resolveDirectoryOperation();
  await directoryOperation;

  console.log("Tabbed Foundry popup smoke tests passed.");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
