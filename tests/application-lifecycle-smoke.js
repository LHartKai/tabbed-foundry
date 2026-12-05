const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const sourcePath = path.join(__dirname, "..", "scripts", "application-lifecycle-manager.js");
const source = fs.readFileSync(sourcePath, "utf8");

function boot() {
  const hooks = new Map();
  const callbacks = (name) => hooks.get(name) ?? [];
  const Hooks = {
    on(name, callback) {
      const list = hooks.get(name) ?? [];
      list.push(callback);
      hooks.set(name, list);
      return callback;
    },
    once(name, callback) {
      const wrapped = (...args) => {
        const list = hooks.get(name) ?? [];
        const index = list.indexOf(wrapped);
        if (index >= 0) list.splice(index, 1);
        return callback(...args);
      };
      this.on(name, wrapped);
      return wrapped;
    },
    off(name, callback) {
      const list = hooks.get(name) ?? [];
      hooks.set(name, list.filter(item => item !== callback));
    },
    call(name, ...args) {
      for (const callback of [...callbacks(name)]) callback(...args);
    }
  };

  let idSequence = 0;
  class ApplicationV2 {
    static _instances = new Set();
    static RENDER_STATES = {
      CLOSED: -1,
      CLOSING: -2,
      ERROR: -3,
      NONE: 0,
      RENDERING: 1,
      RENDERED: 2
    };
    static *instances() {
      yield* this._instances;
    }
    constructor(options = {}) {
      this.options = { ...options };
      this.id = options.id ?? "app-" + (++idSequence);
      this.title = options.title ?? this.constructor.name;
      this.parent = null;
      this.children = new Map();
      this.rendered = false;
      this.state = ApplicationV2.RENDER_STATES.NONE;
      this.window = {};
      this.renderCount = 0;
      this._listeners = new Map();
      ApplicationV2._instances.add(this);
    }
    addEventListener(type, callback) {
      const listeners = this._listeners.get(type) ?? new Set();
      listeners.add(callback);
      this._listeners.set(type, listeners);
    }
    removeEventListener(type, callback) {
      this._listeners.get(type)?.delete(callback);
    }
    dispatch(type) {
      for (const callback of this._listeners.get(type) ?? []) callback(this);
    }
    async render() {
      this.renderCount += 1;
      this.state = ApplicationV2.RENDER_STATES.RENDERING;
      this.dispatch("prerender");
      Hooks.call("preRenderApplication", this);
      this.rendered = true;
      this.state = ApplicationV2.RENDER_STATES.RENDERED;
      this.dispatch("render");
      Hooks.call("renderApplicationV2", this, {}, {}, {});
      return this;
    }
    async close() {
      this.state = ApplicationV2.RENDER_STATES.CLOSING;
      this.rendered = false;
      this.state = ApplicationV2.RENDER_STATES.CLOSED;
      this.dispatch("close");
      Hooks.call("closeApplicationV2", this);
      if (this.parent?.children?.get(this.id) === this) this.parent.children.delete(this.id);
      this.parent = null;
      return this;
    }
    setPosition(position) {
      this.position = { ...position };
      this.dispatch("position");
    }
    async renderChild(child) {
      if (child.parent?.children?.get(child.id) === child) child.parent.children.delete(child.id);
      this.children.set(child.id, child);
      child.parent = this;
      await child.render();
      return child;
    }
  }

  const context = {
    foundry: { applications: { api: { ApplicationV2 } } },
    Hooks,
    ui: { windows: {}, sidebar: null },
    game: { modules: new Map() },
    console,
    Date,
    Symbol,
    Map,
    Set,
    WeakMap,
    Promise,
    TypeError
  };
  vm.runInNewContext(source, context, { filename: "application-lifecycle-manager.js" });
  Hooks.call("init");

  return {
    context,
    Hooks,
    ApplicationV2,
    manager: context.globalThis?.[Symbol.for("tabbed-foundry.application-lifecycle")] ??
      vm.runInNewContext("globalThis[Symbol.for('tabbed-foundry.application-lifecycle')]", context)
  };
}

(async () => {
  const env = boot();
  const { manager, ApplicationV2, Hooks } = env;
  assert.ok(manager, "the lifecycle manager is published under its stable symbol");
  assert.equal(manager.getDiagnostics().started, true, "the manager starts during Foundry init");

  const first = new ApplicationV2({ id: "tracker", title: "Tracker" });
  assert.ok(manager.discoverApplications().includes(first),
    "discovery includes unrendered ApplicationV2 instances");
  manager.refresh("test-discovery");
  assert.equal(manager.getAllById("tracker").length, 1,
    "refresh indexes discovered instances by their Foundry application ID");
  assert.equal(manager.getUniqueById("tracker"), first,
    "a unique application ID resolves to the original instance");

  const events = [];
  const unsubscribe = manager.subscribe(event => events.push(event));
  await first.render();
  assert.equal(manager.getSnapshot(first).state, "rendered",
    "render hooks update the canonical lifecycle state");
  assert.ok(events.some(event => event.type === "rendered" && event.application === first),
    "render lifecycle notifications include the exact application reference");
  assert.equal(manager.getAllById("tracker").length, 1,
    "hook and instance events do not create duplicate registry records");

  first.setPosition({ left: 12, top: 34 });
  assert.ok(events.some(event => event.type === "position"),
    "position events are observed without patching the application class");

  env.context.ui.combat = first;
  env.context.game.modules.set("reference-test", {
    id: "reference-test",
    api: { activeApplication: first }
  });
  const referenceLocations = manager.findReferences(first);
  assert.ok(referenceLocations.includes("ui.combat"),
    "the reference manager detects direct references in Foundry's public UI registry");
  assert.ok(referenceLocations.includes('game.modules["reference-test"].api.activeApplication'),
    "the reference manager detects direct data references exposed by third-party module APIs");
  delete env.context.ui.combat;
  env.context.game.modules.clear();

  const second = new ApplicationV2({ id: "duplicate-id" });
  second.id = first.id;
  manager.track(second, "duplicate-id-test");
  assert.equal(manager.getAllById("tracker").length, 2,
    "the registry safely stores distinct instances even if IDs collide");
  assert.equal(manager.getUniqueById("tracker"), null,
    "ambiguous IDs are not silently resolved to the wrong instance");

  const host = new ApplicationV2({ id: "tabbed-host" });
  manager.setOwner(first, host);
  assert.equal(manager.getOwner(first), host,
    "the reference manager records the application owner without changing the parent");
  manager.clearOwner(first, host);
  assert.equal(manager.getOwner(first), null,
    "owner metadata can be cleared without changing the application instance");

  first.window.windowId = "detached-window-1";
  const detachedWindow = { closed: false };
  Hooks.call("openDetachedWindow", "detached-window-1", detachedWindow);
  const windowApplications = manager.findByWindowId("detached-window-1");
  assert.equal(windowApplications.length, 1,
    "detached-window events resolve exactly one matching application");
  assert.equal(windowApplications[0], first,
    "detached-window events return the original ApplicationV2 instance");
  Hooks.call("closeDetachedWindow", "detached-window-1", detachedWindow);
  assert.equal(manager.getDiagnostics().knownWindows.includes("detached-window-1"), false,
    "closed detached windows are removed from the window registry");

  await first.close();
  assert.equal(manager.getSnapshot(first).state, "closed",
    "close hooks mark the original instance closed");
  assert.equal(manager.getAllById("tracker").includes(first), false,
    "closed instances are removed from the live ID index");
  assert.equal(manager.getUniqueById("tracker"), second,
    "a remaining live instance can be uniquely resolved after another closes");

  // A macro-restored clone is a replica of the original public instance.
  // Updates initiated through the source's render() must refresh the clone too.
  const sourceTracker = new ApplicationV2({ id: "source-tracker" });
  const macroTracker = new ApplicationV2({ id: "macro-tracker" });
  await sourceTracker.render();
  await macroTracker.render();
  const unregisterReplica = manager.registerReplica(sourceTracker, macroTracker);
  const beforeReplicaRefresh = macroTracker.renderCount;
  await sourceTracker.render({ force: true });
  assert.equal(macroTracker.renderCount, beforeReplicaRefresh + 1,
    "render calls on a public singleton source are propagated to its macro replica");
  assert.equal(manager.getSnapshot(sourceTracker).replicaCount, 1,
    "diagnostics expose active replicas of the source application");
  assert.equal(manager.getSnapshot(macroTracker).isReplica, true,
    "diagnostics identify the macro application as a replica");
  assert.equal(unregisterReplica(), true,
    "the replica registration can be removed cleanly");
  const afterUnregister = macroTracker.renderCount;
  await sourceTracker.render({ force: true });
  assert.equal(macroTracker.renderCount, afterUnregister,
    "unregistering a replica restores the original source render behaviour");

  // Generic document hooks refresh document-backed apps without any module-
  // specific integration or knowledge of the document class.
  const viewedDocument = { uuid: "Actor.lifecycle-test", documentName: "Actor" };
  const documentSheet = new ApplicationV2({ id: "document-sheet" });
  documentSheet.viewed = viewedDocument;
  manager.setOwner(documentSheet, new ApplicationV2({ id: "lifecycle-test-host" }));
  await documentSheet.render();
  const beforeDocumentRefresh = documentSheet.renderCount;
  Hooks.call("updateDocument", viewedDocument, { name: "Updated" }, {}, "test-user");
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(documentSheet.renderCount, beforeDocumentRefresh + 1,
    "generic updateDocument hooks refresh applications that expose the updated document");

  // Public module-owned singleton references are part of application
  // discovery even when the instance is no longer in Foundry's global list.
  const moduleSingleton = new ApplicationV2({ id: "module-singleton-tracker" });
  env.context.game.MonksEnhancedJournal = { journal: moduleSingleton };
  ApplicationV2._instances.delete(moduleSingleton);
  const referencedApplications = manager.discoverApplications();
  assert.ok(referencedApplications.includes(moduleSingleton),
    "discovery finds a module-owned ApplicationV2 singleton through public data references");
  env.context.game.MonksEnhancedJournal = null;

  const moduleApiSingleton = new ApplicationV2({ id: "module-api-singleton" });
  env.context.game.modules.set("module-api-test", {
    id: "module-api-test",
    active: true,
    api: { windows: { tracker: moduleApiSingleton } }
  });
  ApplicationV2._instances.delete(moduleApiSingleton);
  assert.ok(manager.discoverApplications().includes(moduleApiSingleton),
    "discovery finds nested ApplicationV2 references exposed through a third-party module API");
  env.context.game.modules.delete("module-api-test");

  const parent = new ApplicationV2({ id: "parent" });
  const child = new ApplicationV2({ id: "child" });
  await parent.renderChild(child);
  const discovered = manager.discoverApplications();
  assert.ok(discovered.includes(parent) && discovered.includes(child),
    "discovery traverses native parent/child relationships");

  unsubscribe();
  assert.equal(manager.getDiagnostics().trackedInstances >= 3, true,
    "diagnostics report active tracked instances");
  assert.equal(events.every(event => event.timestamp > 0), true,
    "lifecycle events include timestamps");

  console.log("Application lifecycle manager smoke tests passed.");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
