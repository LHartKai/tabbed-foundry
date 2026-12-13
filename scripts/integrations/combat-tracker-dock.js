// Keep Carousel Combat Tracker's CombatDock in Foundry's native UI.
// The dock is an auxiliary HUD/window, not a page that belongs inside the
// Tabbed workspace. Carousel owns its singleton lifecycle and intentionally
// closes/recreates it when the active combat changes.
const TAB_ID = "tabbed-foundry";
const DOCK_MODULE_ID = "combat-tracker-dock";

function installCombatTrackerDockCompatibility() {
  if (game.user?.role !== CONST.USER_ROLES.GAMEMASTER) return false;
  if (!game.modules.get(DOCK_MODULE_ID)?.active) return false;

  const CombatDock = CONFIG.combatTrackerDock?.CombatDock;
  if (typeof CombatDock !== "function") {
    console.warn(
      "[" + TAB_ID + "] Carousel Combat Tracker está ativo, mas CONFIG.combatTrackerDock.CombatDock ainda não está disponível."
    );
    return false;
  }

  const registerNativeApplication = game[
    Symbol.for("tabbed-foundry.register-keep-native-application")
  ];
  if (typeof registerNativeApplication !== "function") {
    console.warn(
      "[" + TAB_ID + "] A API de exclusão de aplicações nativas não está disponível; o CombatDock não foi alterado."
    );
    return false;
  }

  const registered = registerNativeApplication(CombatDock);
  if (!registered) return false;

  console.info(
    "[" + TAB_ID + "] Compatibilidade com Carousel Combat Tracker instalada: CombatDock permanece como HUD/janela nativa fora do Tabbed."
  );
  return true;
}

Hooks.once("setup", installCombatTrackerDockCompatibility);
