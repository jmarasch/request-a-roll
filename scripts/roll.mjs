/**
 * Formula handling and roll execution.
 *
 * Rolls are always evaluated on the *rolling player's* client so that their dice
 * modules (Dice So Nice and friends) fire for them, and only the resulting numbers
 * are handed to the GM.
 */

import { MODULE_ID, Api, REQUEST_MODE, VISIBILITY } from "./config.mjs";
import { RequestStore } from "./store.mjs";

/** A modifier the player may type: `3`, `+3`, `-1`, `+1d4`, or nothing. */
const MODIFIER_PATTERN = /^[+-]?[\w\s+*/().-]*$/;

/** Escape untrusted text for the HTML we build by hand. */
const esc = (value) => Handlebars.escapeExpression(String(value ?? ""));

/**
 * Is this a formula Foundry can actually roll?
 * @param {string} formula
 * @returns {boolean}
 */
export function validateFormula(formula) {
  if (!formula?.trim()) return false;
  try {
    return Api.Roll.validate(formula.trim());
  } catch {
    return false;
  }
}

/**
 * Turn whatever the player typed into a trailing `+ X` / `- X` fragment.
 * @param {string|number|null} input
 * @returns {string|null} null when there is no meaningful modifier
 */
export function normalizeModifier(input) {
  if (input === null || input === undefined) return null;
  const raw = String(input).trim();
  if (!raw || raw === "0" || raw === "+0" || raw === "-0") return null;
  if (!MODIFIER_PATTERN.test(raw)) return null;

  const signed = /^[+-]/.test(raw) ? raw : `+${raw}`;
  const operator = signed[0];
  const body = signed.slice(1).trim();
  if (!body) return null;
  return `${operator} ${body}`;
}

/**
 * Compose the formula that will actually be rolled.
 * @param {string} formula
 * @param {string|number|null} modifier
 */
export function combineFormula(formula, modifier) {
  const mod = normalizeModifier(modifier);
  return mod ? `${formula.trim()} ${mod}` : formula.trim();
}

/**
 * Roll for a request as the current user and report the result to the GM.
 *
 * @param {object} request
 * @param {object} [input]
 * @param {string|number|null} [input.modifier]  the player's modifier; may itself be a
 *   die, e.g. `+1d4` for a character with a randomised bonus
 * @param {string|null} [input.formula]  the player's own die, when the request allows it
 *   — a roll-off between characters rolling different dice is the case this exists for
 * @returns {Promise<object|null>} the response payload, or null if it could not be rolled
 */
export async function rollForRequest(request, { modifier = null, formula = null } = {}) {
  const requested = request.formula;
  const override = request.allowFormulaOverride ? formula?.trim() : null;
  const base = override || requested;

  if (!validateFormula(base)) {
    ui.notifications.error(game.i18n.format("REQUESTAROLL.Error.BadFormula", { formula: base }));
    return null;
  }

  const full = combineFormula(base, request.allowModifier ? modifier : null);
  if (!validateFormula(full)) {
    ui.notifications.error(game.i18n.format("REQUESTAROLL.Error.BadFormula", { formula: full }));
    return null;
  }

  const roll = await new Api.Roll(full).evaluate();

  const response = {
    total: roll.total,
    formula: roll.formula,
    die: base,
    overridden: base !== requested,
    modifier: normalizeModifier(modifier),
    breakdown: roll.result,
    success: Number.isFinite(request.dc) ? roll.total >= request.dc : null
  };

  // A chat problem must not cost the GM the result, so record it either way.
  if (request.postToChat) {
    try {
      await postRoll(request, roll);
    } catch (error) {
      console.error(`${MODULE_ID} | failed to post roll to chat`, error);
    }
  }

  await RequestStore.submitResponse(request.id, response);
  return response;
}

/**
 * Post an individual roll to chat.
 *
 * Visibility maps directly onto core's roll modes, so the message behaves exactly
 * like any other public / private-GM / blind roll the table is already used to.
 */
async function postRoll(request, roll) {
  const modes = CONST.DICE_ROLL_MODES;
  const rollMode =
    {
      [VISIBILITY.public]: modes.PUBLIC,
      [VISIBILITY.secret]: modes.PRIVATE,
      [VISIBILITY.blind]: modes.BLIND
    }[request.visibility] ?? modes.PUBLIC;

  const parts = [game.i18n.localize("REQUESTAROLL.Chat.Flavor")];
  if (request.label) parts.push(`— ${request.label}`);
  // The roller is not told the target number on a blind roll.
  if (Number.isFinite(request.dc) && request.visibility !== VISIBILITY.blind) {
    parts.push(`(${game.i18n.localize("REQUESTAROLL.Field.DC")} ${request.dc})`);
  }

  return roll.toMessage(
    {
      speaker: Api.ChatMessage.getSpeaker({ user: game.user }),
      flavor: parts.join(" "),
      flags: { [MODULE_ID]: { requestId: request.id, mode: request.mode } }
    },
    { rollMode }
  );
}

/**
 * Order the responses of a roll-off, best first.
 * @param {object} request
 * @returns {Array<{userId: string, total: number|null, rank: number, winner: boolean, tied: boolean}>}
 */
export function rankRollOff(request) {
  const entries = Object.values(request.responses ?? {}).filter((r) => Number.isFinite(r.total));
  if (!entries.length) return [];

  const sorted = [...entries].sort((a, b) => b.total - a.total);
  const best = sorted[0].total;
  const winners = sorted.filter((r) => r.total === best);

  let rank = 0;
  let previous = null;
  return sorted.map((entry, index) => {
    if (entry.total !== previous) {
      rank = index + 1;
      previous = entry.total;
    }
    return {
      ...entry,
      rank,
      winner: entry.total === best,
      tied: entry.total === best && winners.length > 1
    };
  });
}

/**
 * Announce the outcome of a completed roll-off. Called on the authoritative GM only.
 * @param {object} request
 */
export async function postRollOffSummary(request) {
  if (request.mode !== REQUEST_MODE.rolloff || !request.postToChat) return;

  const ranked = rankRollOff(request);
  if (!ranked.length) return;

  const rows = ranked
    .map((entry) => {
      const name = game.users.get(entry.userId)?.name ?? game.i18n.localize("REQUESTAROLL.UnknownUser");
      const medal = entry.winner ? ' <i class="fa-solid fa-trophy"></i>' : "";
      return `<li><strong>${entry.rank}.</strong> ${esc(name)} &mdash; <strong>${entry.total}</strong>${medal}</li>`;
    })
    .join("");

  const tied = ranked.some((entry) => entry.tied);
  const heading = tied
    ? game.i18n.localize("REQUESTAROLL.Chat.RollOffTie")
    : game.i18n.format("REQUESTAROLL.Chat.RollOffWinner", {
        name: game.users.get(ranked[0].userId)?.name ?? ""
      });

  const content = `
    <div class="request-a-roll-summary">
      <h4>${game.i18n.localize("REQUESTAROLL.Chat.RollOffTitle")}${request.label ? `: ${esc(request.label)}` : ""}</h4>
      <p>${heading}</p>
      <ol>${rows}</ol>
    </div>`;

  // A ranking necessarily exposes everyone's result, so any restricted roll-off is
  // summarised to GMs only — a secret roller may see their own number, not the field.
  const whisper =
    request.visibility === VISIBILITY.public ? [] : game.users.filter((u) => u.isGM).map((u) => u.id);

  return Api.ChatMessage.create({
    content,
    whisper,
    speaker: { alias: game.i18n.localize("REQUESTAROLL.Title") },
    flags: { [MODULE_ID]: { requestId: request.id, summary: true } }
  });
}
