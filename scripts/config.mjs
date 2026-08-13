/**
 * Shared constants and small compatibility shims.
 *
 * The shims exist because v14 finished moving the old globals into the `foundry.*`
 * namespaces. Reading through a fallback keeps the module working on v13 as well.
 */

export const MODULE_ID = "request-a-roll";

/** Socket channel. Requires `"socket": true` in module.json. */
export const SOCKET = `module.${MODULE_ID}`;

/** Setting keys. */
export const SETTINGS = {
  requests: "requests",
  historyLimit: "historyLimit",
  notifySound: "notifySound",
  defaultFormula: "defaultFormula"
};

/** Socket message types. */
export const MESSAGE = {
  /** Player -> GM: "here is my roll for request X". */
  response: "response",
  /** GM -> everyone: "request X wants your attention" (used for the toast only). */
  ping: "ping"
};

export const REQUEST_STATUS = {
  open: "open",
  resolved: "resolved",
  cancelled: "cancelled"
};

export const REQUEST_MODE = {
  individual: "individual",
  rolloff: "rolloff"
};

/**
 * Who may see a result. Maps onto core's dice roll modes, which already draw
 * exactly these distinctions.
 *
 * - `public` — everyone (publicroll)
 * - `secret` — the roller and the GM, but no other player (gmroll)
 * - `blind`  — the GM only; the roller does not learn their own result (blindroll)
 */
export const VISIBILITY = {
  public: "public",
  secret: "secret",
  blind: "blind"
};

/** Quick-pick formulas offered next to the formula field: the standard polyhedrals. */
export const QUICK_FORMULAS = ["1d4", "1d6", "1d8", "1d10", "1d12", "1d20", "1d100"];

/* -------------------------------------------- */
/*  Namespace shims                             */
/* -------------------------------------------- */

export const Api = {
  get Roll() {
    return foundry.dice?.Roll ?? globalThis.Roll;
  },
  get ChatMessage() {
    return CONFIG.ChatMessage.documentClass;
  },
  get FormDataExtended() {
    return foundry.applications?.ux?.FormDataExtended ?? globalThis.FormDataExtended;
  },
  get DialogV2() {
    return foundry.applications.api.DialogV2;
  },
  get loadTemplates() {
    return foundry.applications?.handlebars?.loadTemplates ?? globalThis.loadTemplates;
  },
  get AbstractSidebarTab() {
    return foundry.applications.sidebar.AbstractSidebarTab;
  },
  get Sidebar() {
    return foundry.applications.sidebar.Sidebar;
  }
};

/** Convenience logger so console noise is traceable to this module. */
export const log = {
  info: (...args) => console.log(`${MODULE_ID} |`, ...args),
  warn: (...args) => console.warn(`${MODULE_ID} |`, ...args),
  error: (...args) => console.error(`${MODULE_ID} |`, ...args)
};
