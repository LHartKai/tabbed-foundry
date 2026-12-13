// Explicit compatibility for Carousel Combat Tracker's singleton dock.
// The module currently creates a new CombatDock in createCombat/updateCombat
// hooks, while its constructor closes ui.combatDock before assigning itself.
// When that dock is already inside Tabbed, constructing another instance would
// close the managed child and make the render router adopt a second tab.
//
// Reuse the live singleton instead. The caller still invokes .render(true) on
// the returned instance, so Foundry re-renders it in its existing owner window.
const TAB_ID = "tabbed-foundry";
const DOCK_MODULE_ID = "combat-tracker-dock";
const COMPATIBILITY_KEY = Symbol.for("tabbed-foundry.combat-tracker-dock-compatibility");

function installCombatTrackerDockCompatibility() {
  if (game.user?.role !== CONST.USER_ROLES.GAMEMASTER) return false;
  if (!game.modules.get(DOCK_MODULE_ID)?.active) return false;

  const registry = CONFIG.combatTrackerDock;
  const OriginalCombatDock = registry?.CombatDock;
  if (typeof OriginalCombatDock !== "function") {
    console.warn(
      "[" + TAB_ID + "] Carousel Combat Tracker está ativo, mas CONFIG.combatTrackerDock.CombatDock ainda não está disponível."
    );
    return false;
  }

  if (OriginalCombatDock[COMPATIBILITY_KEY]) return true;

  const CompatibleCombatDock = new Proxy(OriginalCombatDock, {
    construct(target, args, newTarget) {
      const currentDock = ui?.combatDock;
      const nextCombat = args[0] ?? game.combat;

      // Reuse only a live dock instance. If it is already closing, let the
      // module's original constructor create a replacement normally.
      if (
        currentDock instanceof target &&
        currentDock.rendered === true &&
        currentDock._closed !== true
      ) {
        if (nextCombat && currentDock.combat !== nextCombat) {
          // CombatDock's hook callbacks close over the instance and read
          // this.combat dynamically, so they remain valid after this update.
          // Destroy combat-specific UI helpers before the next _onRender.
          for (const portrait of currentDock.portraits ?? []) {
            try {
              portrait.destroy?.();
            } catch (error) {
              console.warn("[" + TAB_ID + "] Não foi possível limpar um retrato antigo do CombatDock.", error);
            }
          }
          try {
            currentDock.dragReorder?.destroy?.();
          } catch (error) {
            console.warn("[" + TAB_ID + "] Não foi possível limpar a ordenação antiga do CombatDock.", error);
          }

          currentDock.dragReorder = null;
          currentDock.portraits = [];
          currentDock.combat = nextCombat;
          currentDock._playAnimation = true;
          currentDock._combatTrackerRefreshed = false;
        }

        // Preserve ui.combatDock's identity and, critically, the instance's
        // existing parent relationship with TabbedFoundryHost.
        ui.combatDock = currentDock;
        return currentDock;
      }

      return Reflect.construct(target, args, newTarget);
    }
  });

  Object.defineProperty(CompatibleCombatDock, COMPATIBILITY_KEY, {
    configurable: false,
    enumerable: false,
    value: true
  });
  registry.CombatDock = CompatibleCombatDock;

  console.info(
    "[" + TAB_ID + "] Compatibilidade com Carousel Combat Tracker instalada: o CombatDock ativo será reutilizado ao trocar de combate."
  );
  return true;
}

Hooks.once("setup", installCombatTrackerDockCompatibility);
