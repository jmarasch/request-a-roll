/**
 * The "Request a Roll" sidebar tab.
 *
 * `AbstractSidebarTab` does NOT provide Handlebars rendering by itself — its
 * `_renderHTML()` is abstract. Core applies the mixin at each concrete tab, e.g.
 * `ChatLog extends HandlebarsApplicationMixin(AbstractSidebarTab)`. Without the mixin
 * the tab button registers but renders an empty panel, because PARTS is never read.
 */

import {
  MODULE_ID,
  SETTINGS,
  QUICK_FORMULAS,
  REQUEST_STATUS,
  REQUEST_MODE,
  VISIBILITY,
  Api,
  log
} from "./config.mjs";
import { RequestStore } from "./store.mjs";
import { rollForRequest, rankRollOff, validateFormula } from "./roll.mjs";

const TEMPLATE_ROOT = `modules/${MODULE_ID}/templates`;

const { HandlebarsApplicationMixin } = foundry.applications.api;
const { AbstractSidebarTab } = foundry.applications.sidebar;

export class RequestARollTab extends HandlebarsApplicationMixin(AbstractSidebarTab) {
  static tabName = "requestARoll";

  // Deliberately no `classes` and no `window.icon` here. DEFAULT_OPTIONS merges with
  // mergeObject, which replaces arrays rather than concatenating, so declaring
  // `classes` drops the base classes the Sidebar uses to swap panels — the tab then
  // renders underneath whichever tab is active instead of in place of it. Styling
  // hangs off .rar-body, the root of our own template, so no class on the application
  // element is needed. (Compare foundryvtt-dcc/dcc module/sidebar-tab.mjs.)
  static DEFAULT_OPTIONS = {
    window: {
      title: "REQUESTAROLL.Title"
    },
    actions: {
      createRequest: RequestARollTab.#onCreateRequest,
      rollRequest: RequestARollTab.#onRollRequest,
      cancelRequest: RequestARollTab.#onCancelRequest,
      deleteRequest: RequestARollTab.#onDeleteRequest,
      revealRequest: RequestARollTab.#onRevealRequest,
      clearClosed: RequestARollTab.#onClearClosed,
      quickFormula: RequestARollTab.#onQuickFormula,
      selectTargets: RequestARollTab.#onSelectTargets
    }
  };

  static PARTS = {
    tab: {
      root: true,
      template: `${TEMPLATE_ROOT}/tab.hbs`,
      // Only the request list scrolls; the composer stays pinned above it.
      scrollable: [".rar-scroll"]
    }
  };

  /** Composer state, kept across the re-renders triggered by registry updates. */
  #draft = null;

  get draft() {
    this.#draft ??= {
      label: "",
      formula: game.settings.get(MODULE_ID, SETTINGS.defaultFormula) || "1d20",
      targets: [],
      mode: REQUEST_MODE.individual,
      dc: "",
      visibility: VISIBILITY.public,
      allowModifier: true,
      allowFormulaOverride: false,
      postToChat: true
    };
    return this.#draft;
  }

  /* -------------------------------------------- */
  /*  Context                                     */
  /* -------------------------------------------- */

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const isGM = game.user.isGM;
    const requests = RequestStore.visibleTo(game.user).map((r) => this.#viewModel(r));

    const pending = requests.filter((r) => r.canRoll);
    const open = requests.filter((r) => r.status === REQUEST_STATUS.open && !r.canRoll);
    const closed = requests.filter((r) => r.status !== REQUEST_STATUS.open);

    return Object.assign(context, {
      isGM,
      draft: this.draft,
      quickFormulas: QUICK_FORMULAS,
      users: this.#targetChoices(),
      pending,
      open: isGM ? open : open.filter((r) => r.isTarget),
      closed: isGM ? closed : closed.filter((r) => r.isTarget || !r.isRestricted),
      hasClosed: closed.length > 0,
      modes: [
        { value: REQUEST_MODE.individual, label: "REQUESTAROLL.Mode.Individual" },
        { value: REQUEST_MODE.rolloff, label: "REQUESTAROLL.Mode.RollOff" }
      ].map((mode) => ({ ...mode, selected: mode.value === this.draft.mode })),
      visibilities: [
        { value: VISIBILITY.public, label: "REQUESTAROLL.Visibility.Public" },
        { value: VISIBILITY.secret, label: "REQUESTAROLL.Visibility.Secret" },
        { value: VISIBILITY.blind, label: "REQUESTAROLL.Visibility.Blind" }
      ].map((option) => ({ ...option, selected: option.value === this.draft.visibility }))
    });
  }

  /**
   * The users a GM may address — including themselves, so the GM can take part in an
   * opposed roll-off rather than only refereeing one.
   */
  #targetChoices() {
    const selected = new Set(this.draft.targets);
    return game.users
      .map((user) => ({
        id: user.id,
        name: user.name,
        color: user.color?.css ?? user.color ?? "#ffffff",
        isGM: user.isGM,
        isSelf: user.id === game.user.id,
        active: user.active,
        selected: selected.has(user.id)
      }))
      .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  }

  /** Shape a stored request into something the template can render directly. */
  #viewModel(request) {
    const isRollOff = request.mode === REQUEST_MODE.rolloff;
    const ranking = isRollOff ? rankRollOff(request) : [];
    const rankByUser = new Map(ranking.map((entry) => [entry.userId, entry]));

    const targets = request.targets.map((userId) => {
      const user = game.users.get(userId);
      const response = request.responses[userId] ?? null;
      const rank = rankByUser.get(userId) ?? null;
      return {
        id: userId,
        name: user?.name ?? game.i18n.localize("REQUESTAROLL.UnknownUser"),
        color: user?.color?.css ?? user?.color ?? "#ffffff",
        active: user?.active ?? false,
        responded: !!response,
        response,
        hidden: !!response?.hidden,
        rank: rank?.rank ?? null,
        winner: rank?.winner ?? false,
        tied: rank?.tied ?? false,
        isSelf: userId === game.user.id
      };
    });

    const isTarget = request.targets.includes(game.user.id);
    const respondedCount = targets.filter((t) => t.responded).length;

    return {
      ...request,
      isRollOff,
      isSecret: request.visibility === VISIBILITY.secret,
      isBlind: request.visibility === VISIBILITY.blind,
      isRestricted: request.visibility !== VISIBILITY.public,
      isTarget,
      targets,
      respondedCount,
      targetCount: targets.length,
      hasDC: Number.isFinite(request.dc),
      author: game.users.get(request.createdBy)?.name ?? "",
      age: formatAge(Date.now() - request.createdAt),
      canRoll: request.status === REQUEST_STATUS.open && isTarget && !request.responses[game.user.id],
      isOpen: request.status === REQUEST_STATUS.open,
      isCancelled: request.status === REQUEST_STATUS.cancelled
    };
  }

  /* -------------------------------------------- */
  /*  Rendering                                   */
  /* -------------------------------------------- */

  _onRender(context, options) {
    super._onRender(context, options);
    const root = this.element;

    // Tag the tab element so the stylesheet can bound it for scrolling. Added here
    // rather than through DEFAULT_OPTIONS.classes, which would replace the base
    // classes the Sidebar needs, and as a class rather than inline styles, which
    // would outrank core's `display: none` on inactive tabs and leave this panel
    // permanently on top of whichever tab the user actually selected.
    root.classList.add("rar-tab");

    // Mirror composer edits into the draft so a registry update mid-typing does not
    // wipe what the GM has entered.
    root.querySelectorAll("[data-draft]").forEach((input) => {
      input.addEventListener("change", (event) => this.#syncDraft(event.currentTarget));
    });

    root.querySelectorAll('input[name="target"]').forEach((input) => {
      input.addEventListener("change", () => {
        this.draft.targets = Array.from(root.querySelectorAll('input[name="target"]:checked')).map((el) => el.value);
      });
    });

    // Enter in either roll input rolls, which is the natural thing to expect.
    root.querySelectorAll(".rar-roll input").forEach((input) => {
      input.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        const button = event.currentTarget.closest(".rar-request")?.querySelector('[data-action="rollRequest"]');
        button?.click();
      });
    });
  }

  #syncDraft(input) {
    const key = input.dataset.draft;
    this.draft[key] = input.type === "checkbox" ? input.checked : input.value;
  }

  /* -------------------------------------------- */
  /*  Actions                                     */
  /* -------------------------------------------- */

  static async #onCreateRequest(event, target) {
    const draft = this.draft;
    const formula = String(draft.formula ?? "").trim();

    if (!validateFormula(formula)) {
      return ui.notifications.error(game.i18n.format("REQUESTAROLL.Error.BadFormula", { formula }));
    }
    if (!draft.targets.length) {
      return ui.notifications.warn(game.i18n.localize("REQUESTAROLL.Error.NoTargets"));
    }

    const dc = Number.parseInt(draft.dc, 10);
    await RequestStore.create({
      label: draft.label,
      formula,
      targets: draft.targets,
      mode: draft.mode,
      dc: Number.isFinite(dc) ? dc : null,
      visibility: draft.visibility,
      allowModifier: !!draft.allowModifier,
      allowFormulaOverride: !!draft.allowFormulaOverride,
      postToChat: !!draft.postToChat
    });

    // Keep the settings that describe *how* the table rolls; clear the specifics.
    draft.label = "";
    draft.dc = "";
    this.render();
  }

  static async #onRollRequest(event, target) {
    const id = target.closest("[data-request-id]")?.dataset.requestId;
    const request = RequestStore.get(id);
    if (!request) return;

    const card = target.closest(".rar-request");
    const modifier = card?.querySelector('input[name="modifier"]')?.value ?? null;
    const formula = card?.querySelector('input[name="formula"]')?.value ?? null;

    target.disabled = true;
    try {
      await rollForRequest(request, { modifier, formula });
    } catch (error) {
      log.error(error);
      ui.notifications.error(game.i18n.localize("REQUESTAROLL.Error.RollFailed"));
      target.disabled = false;
    }
  }

  static async #onCancelRequest(event, target) {
    const id = target.closest("[data-request-id]")?.dataset.requestId;
    if (id) await RequestStore.cancel(id);
  }

  static async #onDeleteRequest(event, target) {
    const id = target.closest("[data-request-id]")?.dataset.requestId;
    if (id) await RequestStore.remove(id);
  }

  static async #onRevealRequest(event, target) {
    const id = target.closest("[data-request-id]")?.dataset.requestId;
    if (id) await RequestStore.reveal(id);
  }

  static async #onClearClosed(event, target) {
    const confirmed = await Api.DialogV2.confirm({
      window: { title: game.i18n.localize("REQUESTAROLL.Confirm.ClearTitle") },
      content: `<p>${game.i18n.localize("REQUESTAROLL.Confirm.ClearBody")}</p>`
    });
    if (confirmed) await RequestStore.clearClosed();
  }

  static #onQuickFormula(event, target) {
    this.draft.formula = target.dataset.formula;
    this.render();
  }

  /** Bulk target selection: `all` (everyone, GM included), `players`, or `none`. */
  static #onSelectTargets(event, target) {
    const scope = target.dataset.scope;
    if (scope === "none") this.draft.targets = [];
    else if (scope === "players") this.draft.targets = game.users.filter((u) => !u.isGM).map((u) => u.id);
    else this.draft.targets = game.users.map((u) => u.id);
    this.render();
  }
}

/* -------------------------------------------- */

/** Compact "how long ago" label without depending on an internal helper. */
function formatAge(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return game.i18n.localize("REQUESTAROLL.Age.JustNow");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return game.i18n.format("REQUESTAROLL.Age.Minutes", { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return game.i18n.format("REQUESTAROLL.Age.Hours", { n: hours });
  return game.i18n.format("REQUESTAROLL.Age.Days", { n: Math.floor(hours / 24) });
}
