/**
 * The request registry.
 *
 * Requests live in a single world-scoped setting. World settings are writable only
 * by GMs but readable by every client, and a write broadcasts an update to all
 * clients automatically — which gives us free synchronisation without inventing a
 * replication protocol.
 *
 * Because players cannot write world settings, a player's roll result travels to
 * the GM over the socket and the GM performs the actual write. Exactly one GM does
 * this (`game.users.activeGM`), otherwise every connected GM would apply the same
 * update and we would race on the array.
 */

import { MODULE_ID, SETTINGS, SOCKET, MESSAGE, REQUEST_STATUS, REQUEST_MODE, VISIBILITY, log } from "./config.mjs";

export class RequestStore {
  /* -------------------------------------------- */
  /*  Setup                                       */
  /* -------------------------------------------- */

  static registerSettings() {
    game.settings.register(MODULE_ID, SETTINGS.requests, {
      scope: "world",
      config: false,
      type: Array,
      default: [],
      onChange: () => RequestStore.#onStoreChanged()
    });

    game.settings.register(MODULE_ID, SETTINGS.historyLimit, {
      name: "REQUESTAROLL.Settings.HistoryLimit.Name",
      hint: "REQUESTAROLL.Settings.HistoryLimit.Hint",
      scope: "world",
      config: true,
      type: Number,
      default: 30,
      range: { min: 5, max: 200, step: 5 }
    });

    game.settings.register(MODULE_ID, SETTINGS.defaultFormula, {
      name: "REQUESTAROLL.Settings.DefaultFormula.Name",
      hint: "REQUESTAROLL.Settings.DefaultFormula.Hint",
      scope: "world",
      config: true,
      type: String,
      default: "1d20"
    });

    game.settings.register(MODULE_ID, SETTINGS.notifySound, {
      name: "REQUESTAROLL.Settings.NotifySound.Name",
      hint: "REQUESTAROLL.Settings.NotifySound.Hint",
      scope: "client",
      config: true,
      type: Boolean,
      default: true
    });
  }

  static registerSocket() {
    game.socket.on(SOCKET, RequestStore.#onSocket);
  }

  /* -------------------------------------------- */
  /*  Reading                                     */
  /* -------------------------------------------- */

  /** @returns {object[]} Every request, newest first. */
  static all() {
    const raw = game.settings.get(MODULE_ID, SETTINGS.requests) ?? [];
    // Settings are structured-cloned on read, but be defensive about hand-edited data.
    if (!Array.isArray(raw)) return [];

    // Requests stored before visibility replaced the secret boolean.
    return raw.map((request) =>
      request.visibility
        ? request
        : { ...request, visibility: request.secret ? VISIBILITY.secret : VISIBILITY.public }
    );
  }

  static get(id) {
    return RequestStore.all().find((r) => r.id === id) ?? null;
  }

  /**
   * Requests this user still needs to answer.
   * @param {User} [user]
   */
  static pendingFor(user = game.user) {
    return RequestStore.all().filter(
      (r) => r.status === REQUEST_STATUS.open && r.targets.includes(user.id) && !r.responses[user.id]
    );
  }

  /**
   * The view of the registry appropriate for a given user.
   *
   * A secret request shows a player their own result but nobody else's; a blind
   * request hides even their own. Non-participants do not see restricted requests at
   * all. Note that this is a presentation-layer guarantee, not a server-side one —
   * see README.
   * @param {User} [user]
   */
  static visibleTo(user = game.user) {
    const isGM = user.isGM;

    return RequestStore.all()
      .filter((r) => isGM || r.visibility === VISIBILITY.public || r.targets.includes(user.id))
      .map((r) => {
        if (isGM || r.visibility === VISIBILITY.public) return r;

        // A participant's view of a restricted request.
        const canSeeOwn = r.visibility === VISIBILITY.secret;
        const responses = {};
        for (const [userId, response] of Object.entries(r.responses)) {
          const isOwn = userId === user.id;
          responses[userId] =
            canSeeOwn && isOwn ? response : { userId, rolledAt: response.rolledAt, hidden: true };
        }

        return { ...r, dc: canSeeOwn ? r.dc : null, responses };
      });
  }

  /* -------------------------------------------- */
  /*  Writing (GM only)                           */
  /* -------------------------------------------- */

  /** Is this client the one GM responsible for applying writes? */
  static get isAuthority() {
    return game.users.activeGM?.isSelf ?? false;
  }

  static async #write(requests) {
    if (!game.user.isGM) throw new Error("Only a GM may write the request registry.");
    return game.settings.set(MODULE_ID, SETTINGS.requests, requests);
  }

  /**
   * Serialises read-modify-write cycles.
   *
   * `game.settings.set` is async, so two responses arriving together would both read
   * the pre-update array and the second write would drop the first. That is exactly
   * what happens in a roll-off when the whole table clicks at once, so every mutation
   * goes through this queue.
   *
   * @param {(requests: object[]) => any} mutator  mutates the array in place; return
   *   `false` to abort without writing.
   * @returns {Promise<any>} whatever the mutator returned
   */
  static #queue = Promise.resolve();

  static #mutate(mutator) {
    const run = async () => {
      const requests = RequestStore.all();
      const outcome = await mutator(requests);
      if (outcome === false) return null;
      await RequestStore.#write(RequestStore.#trim(requests));
      return outcome;
    };
    const result = RequestStore.#queue.then(run, run);
    RequestStore.#queue = result.catch((error) => log.error(error));
    return result;
  }

  /**
   * Create a new request.
   * @param {object} data
   * @returns {Promise<object>} the stored request
   */
  static async create(data) {
    const request = {
      id: foundry.utils.randomID(),
      createdBy: game.user.id,
      createdAt: Date.now(),
      label: (data.label ?? "").trim(),
      formula: data.formula.trim(),
      targets: [...new Set(data.targets)],
      mode: data.mode === REQUEST_MODE.rolloff ? REQUEST_MODE.rolloff : REQUEST_MODE.individual,
      dc: Number.isFinite(data.dc) ? data.dc : null,
      visibility: VISIBILITY[data.visibility] ?? VISIBILITY.public,
      allowModifier: data.allowModifier !== false,
      allowFormulaOverride: !!data.allowFormulaOverride,
      postToChat: data.postToChat !== false,
      status: REQUEST_STATUS.open,
      responses: {}
    };

    await RequestStore.#mutate((requests) => {
      requests.unshift(request);
      return request;
    });

    game.socket.emit(SOCKET, { type: MESSAGE.ping, requestId: request.id, targets: request.targets });
    return request;
  }

  /**
   * Record a roll result against a request.
   *
   * Safe to call from any client: players hand off to the authoritative GM.
   * @param {string} requestId
   * @param {object} response  {total, formula, modifier, breakdown, success}
   * @param {string} [userId]  whose result this is; defaults to the caller
   */
  static async submitResponse(requestId, response, userId = game.user.id) {
    const payload = { type: MESSAGE.response, requestId, userId, response };
    if (game.user.isGM) return RequestStore.applyResponse(payload);
    if (!game.users.activeGM) {
      ui.notifications.warn(game.i18n.localize("REQUESTAROLL.Warn.NoActiveGM"));
      return null;
    }
    game.socket.emit(SOCKET, payload);
    return null;
  }

  /**
   * Apply a response to the registry. GM-side only.
   * @param {object} payload
   */
  static async applyResponse({ requestId, userId, response }) {
    if (!game.user.isGM) return null;

    const request = await RequestStore.#mutate((requests) => {
      const target = requests.find((r) => r.id === requestId);
      if (!target) {
        log.warn(`Ignoring response for unknown request ${requestId}`);
        return false;
      }
      if (target.status !== REQUEST_STATUS.open) {
        log.warn(`Ignoring response for closed request ${requestId}`);
        return false;
      }
      if (!target.targets.includes(userId)) {
        log.warn(`Ignoring response from untargeted user ${userId}`);
        return false;
      }
      if (target.responses[userId]) {
        log.warn(`Ignoring duplicate response from ${userId}`);
        return false;
      }

      target.responses[userId] = { ...response, userId, rolledAt: Date.now() };

      // Close the request once everyone asked has answered.
      if (target.targets.every((id) => target.responses[id])) target.status = REQUEST_STATUS.resolved;
      return target;
    });

    // Let the rest of the module (and any other package) react to completion.
    if (request?.status === REQUEST_STATUS.resolved) Hooks.callAll("requestARollResolved", request);
    return request;
  }

  static async cancel(id) {
    return RequestStore.#mutate((requests) => {
      const request = requests.find((r) => r.id === id);
      if (!request) return false;
      request.status = REQUEST_STATUS.cancelled;
      return request;
    });
  }

  /** Open a restricted request up so every player can see the results. */
  static async reveal(id) {
    return RequestStore.#mutate((requests) => {
      const request = requests.find((r) => r.id === id);
      if (!request || request.visibility === VISIBILITY.public) return false;
      request.visibility = VISIBILITY.public;
      return request;
    });
  }

  static async remove(id) {
    return RequestStore.#mutate((requests) => {
      const index = requests.findIndex((r) => r.id === id);
      if (index === -1) return false;
      requests.splice(index, 1);
      return true;
    });
  }

  /** Drop everything that is no longer open. */
  static async clearClosed() {
    return RequestStore.#mutate((requests) => {
      for (let i = requests.length - 1; i >= 0; i--) {
        if (requests[i].status !== REQUEST_STATUS.open) requests.splice(i, 1);
      }
      return true;
    });
  }

  /** Keep the stored array bounded so the setting does not grow without limit. */
  static #trim(requests) {
    const limit = game.settings.get(MODULE_ID, SETTINGS.historyLimit) ?? 30;
    const open = requests.filter((r) => r.status === REQUEST_STATUS.open);
    const closed = requests.filter((r) => r.status !== REQUEST_STATUS.open).slice(0, limit);
    return [...open, ...closed].sort((a, b) => b.createdAt - a.createdAt);
  }

  /* -------------------------------------------- */
  /*  Events                                      */
  /* -------------------------------------------- */

  static #onSocket = (payload) => {
    if (!payload?.type) return;
    switch (payload.type) {
      case MESSAGE.response:
        // Only the single authoritative GM performs the write.
        if (RequestStore.isAuthority) RequestStore.applyResponse(payload);
        break;
      case MESSAGE.ping:
        if (payload.targets?.includes(game.user.id)) RequestStore.#notifyTarget();
        break;
    }
  };

  static #notifyTarget() {
    ui.notifications.info(game.i18n.localize("REQUESTAROLL.Notify.NewRequest"));
    if (game.settings.get(MODULE_ID, SETTINGS.notifySound)) {
      foundry.audio.AudioHelper.play({ src: CONFIG.sounds.notification, volume: 0.6 }, false);
    }
    ui.requestARoll?.activate?.();
  }

  static #onStoreChanged() {
    ui.requestARoll?.render();
    ui.requestARoll?.popout?.render();
  }
}
