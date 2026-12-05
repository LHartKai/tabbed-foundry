/**
 * Generic ApplicationV2 lifecycle and instance registry for Tabbed Foundry.
 *
 * This manager deliberately does not know about individual systems or modules.
 * It observes Foundry's public lifecycle hooks and ApplicationV2 instance API,
 * then maintains a canonical view of live application objects and their
 * relationships. It never clones, re-renders, or otherwise takes control of
 * an application on its own.
 */
(() => {
  const MANAGER_SYMBOL = Symbol.for("tabbed-foundry.application-lifecycle");
  if (globalThis[MANAGER_SYMBOL]) return;

  const ApplicationV2 = foundry.applications?.api?.ApplicationV2;
  if (typeof ApplicationV2 !== "function") {
    console.error("[Tabbed Foundry] ApplicationLifecycleManager: ApplicationV2 não está disponível.");
    return;
  }

  class ApplicationLifecycleManager {
    constructor() {
      this._records = new WeakMap();
      this._byId = new Map();
      this._owners = new WeakMap();
      this._windows = new Map();
      this._subscribers = new Set();
      this._replicasBySource = new WeakMap();
      this._sourceByReplica = new WeakMap();
      this._renderBridges = new WeakMap();
      this._renderBridgeActive = new WeakSet();
      this._pendingDocumentRefreshes = new WeakMap();
      this._started = false;
      this._sequence = 0;
      this._hookCallbacks = [];
    }

    start() {
      if (this._started) return this;
      this._started = true;

      this._onHook("preRenderApplication", app => {
        if (!this.isApplication(app)) return;
        const record = this.track(app, "pre-render");
        this._update(record, "rendering");
      });

      this._onHook("renderApplicationV2", app => {
        if (!this.isApplication(app)) return;
        const record = this.track(app, "render-hook");
        this._update(record, "rendered");
      });

      this._onHook("closeApplicationV2", app => {
        if (!this.isApplication(app)) return;
        this._markClosed(app, "close-hook");
      });

      // Generic document hooks make document-backed applications refresh
      // regardless of which system or module owns the document type.
      this._onHook("createDocument", document => this._refreshDocumentApplications(document, "document-created"));
      this._onHook("updateDocument", document => this._refreshDocumentApplications(document, "document-updated"));
      this._onHook("deleteDocument", document => this._refreshDocumentApplications(document, "document-deleted"));

      this._onHook("openDetachedWindow", (id, win) => {
        this._registerWindow(id, win);
      });

      this._onHook("closeDetachedWindow", (id, win) => {
        this._unregisterWindow(id, win);
      });

      this._onHook("ready", () => this.refresh("ready"));
      this.refresh("start");
      return this;
    }

    _onHook(name, callback) {
      Hooks.on(name, callback);
      this._hookCallbacks.push({ name, callback });
    }

    stop() {
      for (const { name, callback } of this._hookCallbacks) {
        Hooks.off?.(name, callback);
      }
      this._hookCallbacks = [];
      this._started = false;
    }

    isApplication(value) {
      if (!value || typeof value !== "object") return false;
      try {
        return value instanceof ApplicationV2;
      } catch (_error) {
        return false;
      }
    }

    _isClosed(app) {
      const closedState = ApplicationV2.RENDER_STATES?.CLOSED;
      return closedState !== undefined && app?.state === closedState;
    }

    _readWindowId(app) {
      const id = app?.window?.windowId;
      return id == null || id === "" ? null : String(id);
    }

    _readDocumentUuid(app) {
      const uuid = app?.document?.uuid ?? app?.object?.uuid ?? null;
      return typeof uuid === "string" && uuid ? uuid : null;
    }

    _makeRecord(app) {
      return {
        key: "application-" + (++this._sequence),
        app,
        id: String(app.id ?? ""),
        className: app.constructor?.name ?? "ApplicationV2",
        title: String(app.title ?? ""),
        state: this._isClosed(app) ? "closed" : (app.rendered ? "rendered" : "created"),
        rendered: Boolean(app.rendered),
        parent: app.parent ?? null,
        parentId: app.parent?.id == null ? null : String(app.parent.id),
        owner: this._owners.get(app) ?? null,
        windowId: this._readWindowId(app),
        lastWindowId: this._readWindowId(app),
        documentUuid: this._readDocumentUuid(app),
        optionsId: app.options?.id == null ? null : String(app.options.id),
        uniqueId: app.options?.uniqueId == null ? null : String(app.options.uniqueId),
        lastEvent: "discovered",
        lastReason: null,
        lastSeenAt: Date.now(),
        indexed: false,
        listeners: null
      };
    }

    _index(record) {
      if (record.indexed || !record.id || record.state === "closed") return;
      const instances = this._byId.get(record.id) ?? new Set();
      instances.add(record);
      this._byId.set(record.id, instances);
      record.indexed = true;
    }

    _unindex(record) {
      if (!record.indexed) return;
      const instances = this._byId.get(record.id);
      instances?.delete(record);
      if (instances?.size === 0) this._byId.delete(record.id);
      record.indexed = false;
    }

    _attachListeners(record) {
      const app = record.app;
      if (record.listeners || typeof app.addEventListener !== "function") return;

      const onRender = () => {
        const current = this.track(app, "application-render-event");
        this._update(current, "rendered");
      };
      const onClose = () => this._markClosed(app, "application-close-event");
      const onPosition = () => this._update(record, "position");
      const onPreRender = () => this._update(record, "rendering");

      try {
        app.addEventListener("prerender", onPreRender);
        app.addEventListener("render", onRender);
        app.addEventListener("close", onClose);
        app.addEventListener("position", onPosition);
        record.listeners = { onRender, onClose, onPosition, onPreRender };
      } catch (error) {
        console.debug("[Tabbed Foundry] Não foi possível observar todos os eventos da aplicação.", error);
      }
    }

    track(app, reason = "manual") {
      if (!this.isApplication(app)) return null;
      let record = this._records.get(app);
      if (!record) {
        record = this._makeRecord(app);
        this._records.set(app, record);
        this._attachListeners(record);
      }

      const previousId = record.id;
      const nextId = String(app.id ?? "");
      if (record.indexed && previousId !== nextId) {
        const previousInstances = this._byId.get(previousId);
        previousInstances?.delete(record);
        if (previousInstances?.size === 0) this._byId.delete(previousId);
        record.indexed = false;
      }
      record.id = nextId;
      record.className = app.constructor?.name ?? record.className;
      record.title = String(app.title ?? record.title);
      record.rendered = Boolean(app.rendered);
      record.parent = app.parent ?? null;
      record.parentId = app.parent?.id == null ? null : String(app.parent.id);
      record.owner = this._owners.get(app) ?? null;
      record.documentUuid = this._readDocumentUuid(app);
      record.optionsId = app.options?.id == null ? null : String(app.options.id);
      record.uniqueId = app.options?.uniqueId == null ? null : String(app.options.uniqueId);

      const currentWindowId = this._readWindowId(app);
      if (currentWindowId) {
        record.windowId = currentWindowId;
        record.lastWindowId = currentWindowId;
      } else {
        record.windowId = null;
      }

      if (this._isClosed(app)) record.state = "closed";
      else if (app.rendered) record.state = "rendered";
      else if (record.state === "closed") record.state = "created";

      record.lastReason = reason;
      record.lastSeenAt = Date.now();
      if (record.state === "closed") this._unindex(record);
      else this._index(record);
      return record;
    }

    _update(record, eventName) {
      if (!record) return;
      this.track(record.app, eventName);
      record.lastEvent = eventName;
      this._notify(eventName, record);
    }

    _markClosed(app, reason) {
      const record = this.track(app, reason);
      if (!record) return;
      this.unregisterReplica(app);
      record.state = "closed";
      record.rendered = false;
      record.lastEvent = "closed";
      record.lastReason = reason;
      record.lastSeenAt = Date.now();
      this._unindex(record);
      this._notify("closed", record);
    }

    refresh(reason = "refresh") {
      const applications = this.discoverApplications();
      for (const app of applications) this.track(app, reason);
      return applications;
    }

    discoverApplications() {
      const applications = new Set();
      const add = app => {
        if (this.isApplication(app)) applications.add(app);
      };

      try {
        const instances = ApplicationV2.instances?.();
        if (instances && typeof instances[Symbol.iterator] === "function") {
          for (const app of instances) add(app);
        }
      } catch (error) {
        console.debug("[Tabbed Foundry] Falha ao enumerar ApplicationV2.instances().", error);
      }

      const registry = foundry.applications?.instances;
      if (registry instanceof Map) {
        for (const app of registry.values()) add(app);
      } else if (registry && typeof registry === "object") {
        for (const app of Object.values(registry)) add(app);
      }

      for (const app of Object.values(ui?.windows ?? {})) add(app);
      add(ui?.sidebar);
      for (const app of Object.values(ui?.sidebar?.tabs ?? {})) add(app);
      for (const app of Object.values(ui?.sidebar?.popouts ?? {})) add(app);

      // Modules often retain their singleton application in a public object
      // (for example game.<module>.application or game.<module>.api.window).
      // Discover those references generically using own data properties only:
      // never execute getters, invoke module methods, or traverse documents,
      // collections, DOM nodes, and other large Foundry data graphs.
      const referenceQueue = [
        { value: globalThis.game, depth: 0, path: "game" },
        { value: globalThis.ui, depth: 0, path: "ui" }
      ];
      const referenceVisited = new Set();
      const skippedGameKeys = new Set([
        "actors", "items", "scenes", "combats", "journals", "users",
        "playlists", "packs", "tables", "macros", "messages", "settings",
        "collections", "system", "world", "socket", "i18n"
      ]);
      let inspectedReferences = 0;
      while (referenceQueue.length && inspectedReferences < 1500) {
        const current = referenceQueue.shift();
        const value = current?.value;
        const depth = current?.depth ?? 0;
        if (!value || (typeof value !== "object" && typeof value !== "function")) continue;
        if (referenceVisited.has(value)) continue;
        referenceVisited.add(value);
        inspectedReferences++;

        if (this.isApplication(value)) {
          applications.add(value);
          continue;
        }
        if (depth >= 5 || value.nodeType || value.window === value) continue;
        if (value instanceof Map) {
          let count = 0;
          for (const entry of value.values()) {
            if (++count > 200) break;
            if (this.isApplication(entry)) add(entry);
            else referenceQueue.push({ value: entry, depth: depth + 1, path: current.path + ".<map-value>" });
          }
          continue;
        }
        if (Array.isArray(value)) {
          for (const entry of value.slice(0, 100)) {
            if (this.isApplication(entry)) add(entry);
            else referenceQueue.push({ value: entry, depth: depth + 1, path: current.path + "[]" });
          }
          continue;
        }

        let descriptors;
        try {
          descriptors = Object.getOwnPropertyDescriptors(value);
        } catch (_error) {
          continue;
        }
        for (const [key, descriptor] of Object.entries(descriptors)) {
          if (!Object.prototype.hasOwnProperty.call(descriptor, "value")) continue;
          if (current.path === "game" && skippedGameKeys.has(key)) continue;
          // The module registry is a Map. Its module records are visited, but
          // their large metadata fields are not needed; only the public API is.
          if (
            current.path === "game.modules.<map-value>" &&
            key !== "api"
          ) continue;

          const child = descriptor.value;
          if (this.isApplication(child)) {
            add(child);
          } else if (child && typeof child === "object" && !child.documentName) {
            referenceQueue.push({
              value: child,
              depth: depth + 1,
              path: current.path + "." + key
            });
          }
        }
      }

      // Walk the native parent/child graph as an additional source of truth.
      // A module-owned child may not be present in a global UI registry.
      const queue = [...applications];
      const visited = new Set();
      while (queue.length) {
        const app = queue.shift();
        if (!app || visited.has(app)) continue;
        visited.add(app);
        add(app.parent);
        for (const child of app.children?.values?.() ?? []) add(child);
        for (const child of app.children?.values?.() ?? []) {
          if (!visited.has(child)) queue.push(child);
        }
        if (app.parent && !visited.has(app.parent)) queue.push(app.parent);
      }

      return [...applications];
    }

    setOwner(app, owner) {
      if (!this.isApplication(app)) return false;
      if (owner == null) this._owners.delete(app);
      else this._owners.set(app, owner);
      const record = this.track(app, "owner-change");
      if (record) {
        record.owner = owner ?? null;
        record.lastEvent = "owner-change";
        this._notify("owner-change", record);
      }
      return true;
    }

    clearOwner(app, expectedOwner = null) {
      if (!this.isApplication(app)) return false;
      const current = this._owners.get(app);
      if (expectedOwner && current !== expectedOwner) return false;
      this._owners.delete(app);
      const record = this._records.get(app);
      if (record) {
        record.owner = null;
        record.lastEvent = "owner-change";
        this._notify("owner-change", record);
      }
      return true;
    }

    getOwner(app) {
      if (!this.isApplication(app)) return null;
      return this._owners.get(app) ?? null;
    }

    getRecord(app) {
      if (!this.isApplication(app)) return null;
      return this._records.get(app) ?? this.track(app, "lookup");
    }

    _getApplicationDocumentUuids(app) {
      const uuids = new Set();
      const add = value => {
        if (!value || typeof value !== "object") return;
        if (typeof value.uuid === "string" && value.uuid && typeof value.documentName === "string") {
          uuids.add(value.uuid);
        }
      };

      // These are common public ApplicationV2 document/context properties.
      // Read them defensively because some subclasses expose accessors.
      for (const key of ["document", "object", "viewed", "actor", "token", "scene", "combat", "journal", "entry"]) {
        try {
          add(app?.[key]);
        } catch (_error) {
          // An unavailable accessor must not break the global lifecycle observer.
        }
      }

      // Also include direct document references held in own data properties,
      // without traversing arbitrary object graphs or invoking getters.
      try {
        for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(app))) {
          if (Object.prototype.hasOwnProperty.call(descriptor, "value")) add(descriptor.value);
        }
      } catch (_error) {
        // Proxy-backed applications may reject descriptor inspection.
      }
      return uuids;
    }

    _refreshDocumentApplications(document, reason) {
      if (!document || typeof document.uuid !== "string" || !document.uuid) return;
      const uuid = document.uuid;
      const matches = this.getAll({ refresh: true }).filter(app =>
        app.rendered &&
        (this._owners.has(app) || this._sourceByReplica.has(app)) &&
        this._getApplicationDocumentUuids(app).has(uuid)
      );
      for (const app of matches) this._scheduleDocumentRefresh(app, reason);
      if (matches.length) {
        this._notify("document-refresh-requested", {
          documentUuid: uuid,
          reason,
          applications: matches
        });
      }
    }

    _scheduleDocumentRefresh(app, reason) {
      if (this._pendingDocumentRefreshes.has(app)) return this._pendingDocumentRefreshes.get(app);
      const refresh = Promise.resolve()
        .then(() => {
          if (!this.isApplication(app) || !app.rendered || typeof app.render !== "function") return null;
          return app.render({ force: true });
        })
        .catch(error => {
          console.warn("[Tabbed Foundry] Não foi possível atualizar uma aplicação vinculada ao documento " + reason + ".", {
            application: app?.constructor?.name ?? "ApplicationV2",
            id: app?.id ?? null,
            error
          });
          return null;
        })
        .finally(() => this._pendingDocumentRefreshes.delete(app));
      this._pendingDocumentRefreshes.set(app, refresh);
      return refresh;
    }

    registerReplica(source, replica) {
      if (!this.isApplication(source) || !this.isApplication(replica) || source === replica) {
        return () => false;
      }

      const previousSource = this._sourceByReplica.get(replica);
      if (previousSource && previousSource !== source) this.unregisterReplica(replica);

      let replicas = this._replicasBySource.get(source);
      if (!replicas) {
        replicas = new Set();
        this._replicasBySource.set(source, replicas);
      }
      replicas.add(replica);
      this._sourceByReplica.set(replica, source);
      this.track(source, "replica-source");
      this.track(replica, "replica-instance");
      this._ensureRenderBridge(source);
      this._notify("replica-registered", {
        app: source,
        replica,
        replicaCount: replicas.size
      });

      let active = true;
      return () => {
        if (!active) return false;
        active = false;
        return this.unregisterReplica(replica);
      };
    }

    unregisterReplica(replica) {
      if (!this.isApplication(replica)) return false;
      const source = this._sourceByReplica.get(replica);
      if (!source) return false;
      this._sourceByReplica.delete(replica);
      const replicas = this._replicasBySource.get(source);
      replicas?.delete(replica);
      if (!replicas?.size) {
        this._replicasBySource.delete(source);
        this._restoreRenderBridge(source);
      }
      this._notify("replica-unregistered", {
        app: source,
        replica,
        replicaCount: replicas?.size ?? 0
      });
      return true;
    }

    _ensureRenderBridge(source) {
      if (this._renderBridges.has(source) || typeof source?.render !== "function") return;
      const originalRender = source.render;
      const ownDescriptor = Object.getOwnPropertyDescriptor(source, "render");
      if (
        !Object.isExtensible(source) ||
        (ownDescriptor && !ownDescriptor.configurable && !ownDescriptor.writable)
      ) return;

      const manager = this;
      const bridge = function (...args) {
        if (this !== source) return Reflect.apply(originalRender, this, args);
        if (manager._renderBridgeActive.has(source)) {
          return Reflect.apply(originalRender, this, args);
        }

        manager._renderBridgeActive.add(source);
        let result;
        try {
          result = Reflect.apply(originalRender, this, args);
        } catch (error) {
          manager._renderBridgeActive.delete(source);
          throw error;
        }

        const renderReplicas = async value => {
          try {
            const replicas = [...(manager._replicasBySource.get(source) ?? [])]
              .filter(replica =>
                manager.isApplication(replica) &&
                replica.rendered &&
                typeof replica.render === "function"
              );
            await Promise.allSettled(replicas.map(replica =>
              Promise.resolve().then(() => replica.render(...args))
            ));
            return value;
          } finally {
            manager._renderBridgeActive.delete(source);
          }
        };

        return result && typeof result.then === "function"
          ? result.then(renderReplicas, error => {
              manager._renderBridgeActive.delete(source);
              throw error;
            })
          : renderReplicas(result);
      };

      try {
        Object.defineProperty(source, "render", {
          configurable: true,
          enumerable: ownDescriptor?.enumerable ?? false,
          writable: true,
          value: bridge
        });
        this._renderBridges.set(source, { bridge, originalRender, ownDescriptor });
      } catch (error) {
        console.debug("[Tabbed Foundry] Não foi possível acompanhar renderizações de uma aplicação de referência.", error);
      }
    }

    _restoreRenderBridge(source) {
      const patch = this._renderBridges.get(source);
      if (!patch || source.render !== patch.bridge) {
        this._renderBridges.delete(source);
        return false;
      }

      try {
        if (patch.ownDescriptor) {
          Object.defineProperty(source, "render", patch.ownDescriptor);
        } else {
          Reflect.deleteProperty(source, "render");
        }
      } catch (error) {
        console.debug("[Tabbed Foundry] Não foi possível restaurar o método render original.", error);
        return false;
      }
      this._renderBridges.delete(source);
      return true;
    }

    findReferences(app) {
      if (!this.isApplication(app)) return [];
      const references = [];
      const inspect = (container, path) => {
        if (!container || (typeof container !== "object" && typeof container !== "function")) return;
        if (container instanceof Map) {
          for (const [key, value] of container.entries()) {
            if (value === app) references.push(path + ".get(" + JSON.stringify(String(key)) + ")");
          }
          return;
        }
        let descriptors;
        try {
          descriptors = Object.getOwnPropertyDescriptors(container);
        } catch (_error) {
          return;
        }
        for (const [key, descriptor] of Object.entries(descriptors)) {
          // Inspect data properties only. Do not invoke arbitrary getters from
          // third-party modules while searching for public instance references.
          if (Object.prototype.hasOwnProperty.call(descriptor, "value") && descriptor.value === app) {
            references.push(path + "." + key);
          }
        }
      };

      const uiRoot = globalThis.ui;
      const gameRoot = globalThis.game;
      const foundryRegistry = globalThis.foundry?.applications?.instances;

      inspect(uiRoot, "ui");
      inspect(uiRoot?.windows, "ui.windows");
      inspect(uiRoot?.sidebar?.tabs, "ui.sidebar.tabs");
      inspect(uiRoot?.sidebar?.popouts, "ui.sidebar.popouts");
      inspect(foundryRegistry, "foundry.applications.instances");
      inspect(gameRoot, "game");

      // Module APIs are a common public place to retain singleton application
      // references. Inspect only each API's own data properties, never recurse
      // through arbitrary module state or execute getters.
      const modules = gameRoot?.modules;
      try {
        const entries = typeof modules?.values === "function"
          ? modules.values()
          : Object.values(modules ?? {});
        for (const module of entries) {
          if (!module || (typeof module !== "object" && typeof module !== "function")) continue;
          const descriptors = Object.getOwnPropertyDescriptors(module);
          const apiDescriptor = descriptors.api;
          // Never invoke a module-defined getter merely to inspect references.
          if (!apiDescriptor || !Object.prototype.hasOwnProperty.call(apiDescriptor, "value")) continue;
          const moduleIdDescriptor = descriptors.id ?? descriptors.name;
          const moduleId = String(
            moduleIdDescriptor && Object.prototype.hasOwnProperty.call(moduleIdDescriptor, "value")
              ? moduleIdDescriptor.value
              : "unknown"
          );
          inspect(apiDescriptor.value, "game.modules[" + JSON.stringify(moduleId) + "].api");
        }
      } catch (_error) {
        // A non-standard module collection must not affect the lifecycle registry.
      }

      return [...new Set(references)];
    }

    getSnapshot(app) {
      const record = this.getRecord(app);
      if (!record) return null;
      const current = this._readWindowId(app);
      return {
        key: record.key,
        id: String(app.id ?? ""),
        className: app.constructor?.name ?? "ApplicationV2",
        title: String(app.title ?? ""),
        state: this._isClosed(app) ? "closed" : (app.rendered ? "rendered" : record.state),
        rendered: Boolean(app.rendered),
        parentId: app.parent?.id == null ? null : String(app.parent.id),
        ownerId: record.owner?.id == null ? null : String(record.owner.id),
        windowId: current,
        lastWindowId: current ?? record.lastWindowId,
        documentUuid: this._readDocumentUuid(app),
        optionsId: app.options?.id == null ? null : String(app.options.id),
        uniqueId: app.options?.uniqueId == null ? null : String(app.options.uniqueId),
        childIds: [...(app.children?.values?.() ?? [])]
          .filter(child => this.isApplication(child))
          .map(child => String(child.id)),
        lastEvent: record.lastEvent,
        lastReason: record.lastReason,
        replicaCount: this._replicasBySource.get(app)?.size ?? 0,
        isReplica: this._sourceByReplica.has(app),
        sourceId: this._sourceByReplica.get(app)?.id == null
          ? null
          : String(this._sourceByReplica.get(app).id),
        lastSeenAt: record.lastSeenAt
      };
    }

    getAll({ refresh = false } = {}) {
      if (refresh) this.refresh("get-all");
      const result = [];
      const seen = new Set();
      for (const records of this._byId.values()) {
        for (const record of records) {
          if (seen.has(record.app) || record.state === "closed" || this._isClosed(record.app)) continue;
          seen.add(record.app);
          result.push(record.app);
        }
      }
      return result;
    }

    getAllById(id) {
      const key = String(id ?? "");
      const records = this._byId.get(key);
      if (!records) return [];
      return [...records]
        .filter(record => record.state !== "closed" && !this._isClosed(record.app))
        .map(record => record.app);
    }

    getUniqueById(id, options = {}) {
      const matches = this.getAllById(id, options);
      return matches.length === 1 ? matches[0] : null;
    }

    findByDocumentUuid(uuid) {
      if (typeof uuid !== "string" || !uuid) return [];
      return this.getAll().filter(app => this._readDocumentUuid(app) === uuid);
    }

    findByWindowId(id) {
      const key = String(id ?? "");
      if (!key) return [];
      const fromRegistry = this.getAll({ refresh: true })
        .filter(app => this._readWindowId(app) === key);
      if (fromRegistry.length) return fromRegistry;
      const windowRecord = this._windows.get(key);
      if (!windowRecord) return [];
      return this.getAll().filter(app => {
        const record = this._records.get(app);
        return record?.lastWindowId === key;
      });
    }

    _registerWindow(id, win) {
      if (id == null || !win) return;
      const key = String(id);
      this._windows.set(key, { id: key, window: win, openedAt: Date.now() });
      const matches = this.findByWindowId(key);
      for (const app of matches) this._update(this._records.get(app), "window-opened");
      this._notify("window-opened", { id: key, window: win, applications: matches });
    }

    _unregisterWindow(id, win) {
      if (id == null) return;
      const key = String(id);
      const current = this._windows.get(key);
      if (current && (!win || current.window === win)) this._windows.delete(key);
      const matches = this.getAll()
        .filter(app => this._records.get(app)?.lastWindowId === key);
      for (const app of matches) this._update(this._records.get(app), "window-closed");
      this._notify("window-closed", { id: key, window: win ?? current?.window ?? null, applications: matches });
    }

    subscribe(callback) {
      if (typeof callback !== "function") throw new TypeError("O observador precisa ser uma função.");
      this._subscribers.add(callback);
      return () => this._subscribers.delete(callback);
    }

    _notify(type, payload) {
      const event = {
        type,
        application: payload?.app ?? null,
        record: payload?.app ? this.getSnapshot(payload.app) : null,
        payload,
        timestamp: Date.now()
      };
      for (const callback of this._subscribers) {
        try {
          callback(event);
        } catch (error) {
          console.error("[Tabbed Foundry] Erro em observador do ciclo de vida.", error);
        }
      }
    }

    getDiagnostics() {
      const applications = this.getAll({ refresh: true });
      const snapshots = applications.map(app => this.getSnapshot(app)).filter(Boolean);
      return {
        started: this._started,
        trackedInstances: snapshots.length,
        renderedInstances: snapshots.filter(record => record.rendered).length,
        detachedInstances: snapshots.filter(record => record.windowId).length,
        replicaLinks: snapshots.reduce((count, record) => count + (record.replicaCount ?? 0), 0),
        knownWindows: [...this._windows.keys()],
        applications: snapshots
      };
    }
  }

  const manager = new ApplicationLifecycleManager();
  globalThis[MANAGER_SYMBOL] = manager;
  Hooks.once("init", () => manager.start());
})();
