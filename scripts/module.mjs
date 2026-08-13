/**
 * Request a Roll — entry point.
 *
 * Registration of a custom sidebar tab is two steps:
 *   1. `CONFIG.ui[tabName]` tells Foundry which class renders the tab.
 *   2. `Sidebar.TABS[tabName]` gives it a button (icon + tooltip) in the tab strip.
 *
 * `Sidebar.TABS` only became a genuine static property in v14; on v13 the same
 * assignment is harmless but may not produce a button, so `ready` checks and points
 * the user at the popout fallback instead of failing silently.
 */

import { MODULE_ID, Api, log } from "./config.mjs";
import { RequestStore } from "./store.mjs";
import { RequestARollTab } from "./tab.mjs";
import { postRollOffSummary } from "./roll.mjs";

// Envelope base, with a d20 layered on by CSS (.rar-tab-icon::after). Font Awesome has
// no combined glyph, and the descriptor only accepts a class string.
const TAB_ICON = "fa-solid fa-envelope rar-tab-icon";

/** The tab our button is inserted directly after, putting us second in the rail. */
const TAB_AFTER = "chat";

// One self-contained template; the request card is a Handlebars inline partial.
const TEMPLATES = [`modules/${MODULE_ID}/templates/tab.hbs`];

/* -------------------------------------------- */
/*  Init                                        */
/* -------------------------------------------- */

Hooks.once("init", () => {
  RequestStore.registerSettings();

  CONFIG.ui[RequestARollTab.tabName] = RequestARollTab;

  registerSidebarTab();

  Api.loadTemplates(TEMPLATES);
  registerHandlebarsHelpers();

  game.modules.get(MODULE_ID).api = {
    open,
    store: RequestStore,
    RequestARollTab
  };
});

/* -------------------------------------------- */
/*  Ready                                       */
/* -------------------------------------------- */

Hooks.once("ready", () => {
  RequestStore.registerSocket();

  if (!document.querySelector(`[data-tab="${RequestARollTab.tabName}"]`)) {
    log.warn(
      "The sidebar tab did not register on this Foundry build. " +
        `Open the window with: game.modules.get("${MODULE_ID}").api.open()`
    );
  }
});

/* -------------------------------------------- */
/*  Behaviour                                   */
/* -------------------------------------------- */

// A completed roll-off gets a ranking card in chat, posted once by one GM.
Hooks.on("requestARollResolved", (request) => {
  if (RequestStore.isAuthority) postRollOffSummary(request);
});

// Badge the tab button with the number of rolls this user still owes.
Hooks.on("renderSidebar", () => updateTabBadge());
Hooks.on("updateSetting", (setting) => {
  if (setting.key === `${MODULE_ID}.requests`) updateTabBadge();
});

/**
 * Give the tab a button in the sidebar rail, positioned directly after Chat.
 *
 * `Sidebar.TABS` is a plain object and the rail follows its key order, so simply
 * assigning a new key appends the tab after every core tab. To sit at position two
 * the object has to be rebuilt with the keys in the wanted order.
 *
 * This is more invasive than appending: two modules both rewriting TABS will fight,
 * and the later one wins. Everything here degrades rather than throws — a missing
 * chat tab falls back to appending, and a read-only TABS falls back to rewriting the
 * keys in place.
 */
function registerSidebarTab() {
  const Sidebar = Api.Sidebar;
  if (!Sidebar?.TABS) {
    log.warn("Sidebar.TABS was not available; falling back to the popout window.");
    return;
  }

  const name = RequestARollTab.tabName;
  const descriptor = { tooltip: "REQUESTAROLL.Title", icon: TAB_ICON };

  const ordered = {};
  let placed = false;
  for (const [key, value] of Object.entries(Sidebar.TABS)) {
    if (key === name) continue; // never duplicate ourselves on a re-init
    ordered[key] = value;
    if (key === TAB_AFTER) {
      ordered[name] = descriptor;
      placed = true;
    }
  }
  if (!placed) {
    log.warn(`No "${TAB_AFTER}" tab to anchor to; appending instead.`);
    ordered[name] = descriptor;
  }

  try {
    Sidebar.TABS = ordered;
    if (Sidebar.TABS !== ordered) throw new Error("assignment did not take effect");
  } catch (error) {
    // The static is not writable — reorder the existing object in place instead.
    log.info("Sidebar.TABS is not writable; reordering its keys in place.", error);
    for (const key of Object.keys(Sidebar.TABS)) delete Sidebar.TABS[key];
    Object.assign(Sidebar.TABS, ordered);
  }
}

/**
 * Open the tab as a standalone window. Also the escape hatch if the sidebar tab
 * fails to register on a given build.
 */
export function open() {
  const tab = ui[RequestARollTab.tabName];
  if (tab) return tab.renderPopout();

  // Never registered on this build: render standalone, and ask for a real window
  // frame since sidebar tabs are frameless by default.
  return new RequestARollTab({
    window: { frame: true, positioned: true, title: "REQUESTAROLL.Title" }
  }).render({ force: true });
}

function updateTabBadge() {
  const button = document.querySelector(`[data-tab="${RequestARollTab.tabName}"]`);
  if (!button) return;

  const count = RequestStore.pendingFor().length;
  let badge = button.querySelector(".rar-badge");

  if (!count) return badge?.remove();
  if (!badge) {
    badge = document.createElement("span");
    badge.className = "rar-badge";
    button.appendChild(badge);
  }
  badge.textContent = String(count);
}

function registerHandlebarsHelpers() {
  Handlebars.registerHelper("rarSuccessClass", (success) => {
    if (success === true) return "success";
    if (success === false) return "failure";
    return "";
  });
}
