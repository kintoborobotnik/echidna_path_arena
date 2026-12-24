// pvp-client.js — клиент комнат, заявок и драфта для Echidna Path: Tactical Arena
const DEFAULT_WS_URL = "wss://echidna-pvp-server.onrender.com";

function resolveWsUrl(explicitUrl) {
  const fromQuery = new URLSearchParams(window.location.search).get("ws");
  const raw = (fromQuery || explicitUrl || DEFAULT_WS_URL).trim();
  if (raw.startsWith("https://")) return "wss://" + raw.slice("https://".length);
  if (raw.startsWith("http://")) return "ws://" + raw.slice("http://".length);
  return raw;
}

export class PvPClient {
  /**
   * @param {Object} opts
   * @param {string} [opts.wsUrl]
   * @param {string[]} opts.rosterOrder
   * @param {Object} opts.roster
   * @param {number} [opts.teamSize=4]
   * @param {boolean} [opts.allowDuplicates=false]
   * @param {Function} opts.onDraftReady
   * @param {Function} [opts.onGameCmd]
   * @param {Function} [opts.onStatus]
   */
  constructor(opts) {
    this.wsUrl = resolveWsUrl(opts.wsUrl);
    this.rosterOrder = opts.rosterOrder;
    this.roster = opts.roster;
    this.teamSize = opts.teamSize ?? 4;
    this.allowDuplicates = opts.allowDuplicates ?? false;
    this.onDraftReady = opts.onDraftReady;
    this.onGameCmd = opts.onGameCmd ?? (() => {});
    this.onStatus = opts.onStatus ?? (() => {});

    this.ws = null;
    this.role = null; // "host" | "guest" | "pending"
    this.roomId = null;
    this.myName = "";
    this.opponentName = "";
    this.firstPicker = null;
    this.seed = null;
    this.picks = { host: [], guest: [] };
    this.draftOrder = [];
    this.draftStep = 0;
    this.matchFinished = false;

    this._manualClose = false;
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._pendingAction = null;
    this._connectPromise = null;

    this._mountUI();
    this._bindEvents();
    this._checkUrlRoom();
  }

  _checkUrlRoom() {
    const params = new URLSearchParams(window.location.search);
    const room = params.get("room");
    if (room) {
      this.roomId = room.trim().toUpperCase();
      this.openModal("join");
      this.joinInput.value = this.roomId;
      this.connect().catch(() => {});
    }
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  connect() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve(this.ws);
    }
    if (this._connectPromise) return this._connectPromise;

    this._clearReconnectTimer();
    this._manualClose = false;

    const wakeHint = this._reconnectAttempt > 0
      ? `Сервер Render просыпается, повторная попытка #${this._reconnectAttempt}...`
      : `Подключение к ${this.wsUrl} (если сервер спал, это может занять до минуты)...`;
    this.setBanner(wakeHint, "info");

    this._connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;

      ws.addEventListener("open", () => {
        this._reconnectAttempt = 0;
        this._connectPromise = null;
        this.setBanner(`Соединение установлено (${this.wsUrl})`, "ok");
        this._flushPendingAction();
        if (!settled) {
          settled = true;
          resolve(ws);
        }
      });

      ws.addEventListener("error", () => {
        if (this.ws === ws && !this._manualClose) {
          this.setBanner("Не удалось достучаться до сервера. Пробуем переподключиться...", "warn");
        }
      });

      ws.addEventListener("close", () => {
        if (this.ws === ws) this.ws = null;
        this._connectPromise = null;

        if (!settled) {
          settled = true;
          reject(new Error("WebSocket closed before open"));
        }

        if (this._manualClose) {
          this.setBanner("Соединение закрыто", "info");
          return;
        }

        if (!this.matchFinished) {
          this._scheduleReconnect();
        }
      });

      ws.addEventListener("message", (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        this._handleMessage(msg);
      });
    });

    return this._connectPromise;
  }

  _scheduleReconnect() {
    this._clearReconnectTimer();
    this._reconnectAttempt += 1;
    const delay = Math.min(8000, 1200 * this._reconnectAttempt);
    this.setBanner(`Связь прервана. Переподключение через ${Math.ceil(delay / 1000)}с...`, "warn");
    this._reconnectTimer = setTimeout(() => {
      this.connect().catch(() => {});
    }, delay);
  }

  _flushPendingAction() {
    const action = this._pendingAction;
    this._pendingAction = null;
    if (!action) return;
    if (action.kind === "create") {
      this.send({ type: "CREATE_ROOM", username: action.username });
    } else if (action.kind === "join") {
      this.send({ type: "JOIN_ROOM", roomId: action.roomId, username: action.username });
    }
  }

  send(payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  async createRoom(username) {
    this.myName = (username || "Игрок 1").trim();
    this.matchFinished = false;
    this._pendingAction = { kind: "create", username: this.myName };
    try {
      await this.connect();
    } catch {
      this.setBanner("Сервер ещё не ответил — продолжим попытки автоматически.", "warn");
    }
  }

  async joinRoom(roomId, username) {
    this.roomId = (roomId || "").trim().toUpperCase();
    this.myName = (username || "Друг").trim();
    this.matchFinished = false;
    this.showView("waiting");
    this.waitingText.textContent = `Отправляем заявку в комнату ${this.roomId}...`;
    this._pendingAction = { kind: "join", roomId: this.roomId, username: this.myName };
    try {
      await this.connect();
    } catch {
      this.waitingText.textContent = `Сервер просыпается, ждём соединения с комнатой ${this.roomId}...`;
    }
  }

  acceptGuest(targetId) {
    if (this.role !== "host" || !targetId) return;
    this.send({ type: "ACCEPT_GUEST", targetId });
  }

  pickHero(heroId) {
    if (!this.isMyDraftTurn()) return;
    const myList = this.picks[this.role];
    const enemyRole = this.role === "host" ? "guest" : "host";
    const enemyList = this.picks[enemyRole];

    if (myList.includes(heroId)) return;
    if (!this.allowDuplicates && enemyList.includes(heroId)) return;
    if (myList.length >= this.teamSize) return;

    myList.push(heroId);
    this.draftStep++;
    this._renderDraft();

    this.send({
      type: "PICK_HERO",
      data: { heroId, picks: this.picks, draftStep: this.draftStep }
    });

    this._checkDraftComplete();
  }

  sendGameCmd(data) {
    this.send({ type: "GAME_CMD", data });
  }

  isMyDraftTurn() {
    if (!this.role || this.draftStep >= this.draftOrder.length) return false;
    return this.draftOrder[this.draftStep] === this.role;
  }

  _buildDraftOrder(firstPicker) {
    const second = firstPicker === "host" ? "guest" : "host";
    const pattern = [firstPicker, second, second, firstPicker, firstPicker, second, second, firstPicker];
    return pattern.slice(0, this.teamSize * 2);
  }

  _handleMessage(msg) {
    switch (msg.type) {
      case "ROOM_CREATED": {
        this.role = "host";
        this.roomId = msg.roomId;
        const url = new URL(window.location.href);
        url.searchParams.set("room", this.roomId);
        url.searchParams.set("ws", this.wsUrl);
        this.inviteLinkInput.value = url.toString();
        this.requestsList.innerHTML = `<div class="pvp-muted">Пока заявок нет. Отправьте ссылку другу.</div>`;
        this.showView("host-lobby");
        this.onStatus(`Комната ${this.roomId} создана`, "ok");
        break;
      }

      case "JOIN_REQUESTS": {
        if (this.role !== "host") return;
        this._renderRequests(msg.requests || []);
        this.onStatus("Поступила заявка на вход в комнату", "info");
        break;
      }

      case "ROOM_TAKEN":
      case "REJECTED_OTHER_PICKED": {
        this.matchFinished = true;
        this._clearReconnectTimer();
        this.noticeText.textContent = msg.message || "Комната уже занята другим игроком.";
        this.showView("notice");
        this.onStatus(msg.message, "warn");
        break;
      }

      case "PEER_DISCONNECTED": {
        this.matchFinished = true;
        this._clearReconnectTimer();
        this.noticeText.textContent = msg.message || "Соперник отключился от комнаты.";
        this.openModal("notice");
        this.onStatus(this.noticeText.textContent, "warn");
        break;
      }

      case "ERROR": {
        this.setBanner(msg.message || "Ошибка сервера", "err");
        if (!this.backdrop.classList.contains("open")) {
          this.openModal("join");
        }
        break;
      }

      case "DRAFT_START": {
        this.role = msg.role;
        this.opponentName = msg.opponentName || "Соперник";
        this.firstPicker = msg.firstPicker;
        this.seed = msg.seed;
        this.picks = { host: [], guest: [] };
        this.draftStep = 0;
        this.draftOrder = this._buildDraftOrder(this.firstPicker);
        this._renderDraft();
        this.showView("draft");
        this.onStatus(`Драфт начался! Первым выбирает: ${this.firstPicker === this.role ? "ВЫ" : this.opponentName}`, "ok");
        break;
      }

      case "PICK_HERO": {
        const d = msg.data || {};
        if (d.picks) {
          this.picks = d.picks;
          this.draftStep = d.draftStep ?? (this.picks.host.length + this.picks.guest.length);
        } else if (d.heroId && msg.from) {
          this.picks[msg.from].push(d.heroId);
          this.draftStep++;
        }
        this._renderDraft();
        this._checkDraftComplete();
        break;
      }

      case "GAME_CMD": {
        this.onGameCmd({ from: msg.from, data: msg.data });
        break;
      }
    }
  }

  _checkDraftComplete() {
    if (this.picks.host.length >= this.teamSize && this.picks.guest.length >= this.teamSize) {
      setTimeout(() => {
        this.closeModal();
        const myPicked = this.role === "host" ? [...this.picks.host] : [...this.picks.guest];
        const enemyPicked = this.role === "host" ? [...this.picks.guest] : [...this.picks.host];
        this.onDraftReady({
          role: this.role,
          myName: this.myName,
          opponentName: this.opponentName,
          firstPicker: this.firstPicker,
          seed: this.seed,
          myPicked,
          enemyPicked
        });
      }, 450);
    }
  }

  _renderRequests(requests) {
    if (!requests.length) {
      this.requestsList.innerHTML = `<div class="pvp-muted">Ожидаем заявки от друзей...</div>`;
      return;
    }
    this.requestsList.innerHTML = "";
    for (const req of requests) {
      const row = document.createElement("div");
      row.className = "pvp-req-row";
      row.innerHTML = `<span><strong>${this._escape(req.name)}</strong> хочет сыграть</span><button class="pvp-btn primary" type="button">Принять</button>`;
      row.querySelector("button").onclick = () => this.acceptGuest(req.id);
      this.requestsList.appendChild(row);
    }
  }

  _renderDraft() {
    const myTurn = this.isMyDraftTurn();
    const whoText = this.draftStep >= this.draftOrder.length
      ? "Составы собраны! Запускаем бой..."
      : myTurn
        ? "Ваш ход — выберите героя"
        : `Ход соперника (${this.opponentName})...`;

    this.draftTurnLabel.textContent = whoText;
    this.draftTurnLabel.className = "pvp-turn " + (myTurn ? "mine" : "wait");

    const hostNames = this.picks.host.map(id => this.roster[id]?.name || id).join(", ") || "—";
    const guestNames = this.picks.guest.map(id => this.roster[id]?.name || id).join(", ") || "—";
    this.draftTeamsLabel.innerHTML =
      `<div><b>Хост (${this.role === "host" ? this.myName : this.opponentName}):</b> ${this._escape(hostNames)} (${this.picks.host.length}/${this.teamSize})</div>` +
      `<div><b>Гость (${this.role === "guest" ? this.myName : this.opponentName}):</b> ${this._escape(guestNames)} (${this.picks.guest.length}/${this.teamSize})</div>`;

    this.draftGrid.innerHTML = "";
    const myList = this.picks[this.role] || [];
    const enemyRole = this.role === "host" ? "guest" : "host";
    const enemyList = this.picks[enemyRole] || [];

    for (const id of this.rosterOrder) {
      const h = this.roster[id];
      const pickedByMe = myList.includes(id);
      const pickedByEnemy = enemyList.includes(id);
      const blocked = pickedByMe || (!this.allowDuplicates && pickedByEnemy) || !myTurn;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pvp-hero-btn" + (pickedByMe ? " picked-me" : pickedByEnemy ? " picked-enemy" : "");
      btn.disabled = blocked;
      const tag = pickedByMe ? "Ваш пик" : pickedByEnemy ? "Враг" : h.role;
      btn.innerHTML = `<span>${h.icon} <b>${this._escape(h.name)}</b></span><small>${this._escape(tag)}</small>`;
      btn.onclick = () => this.pickHero(id);
      this.draftGrid.appendChild(btn);
    }
  }

  openModal(view = "create") {
    this.backdrop.classList.add("open");
    this.showView(view);
  }

  closeModal() {
    this.backdrop.classList.remove("open");
  }

  showView(name) {
    for (const el of this.backdrop.querySelectorAll("[data-view]")) {
      el.classList.toggle("hidden", el.dataset.view !== name);
    }
  }

  setBanner(text, kind = "info") {
    this.banner.textContent = text;
    this.banner.dataset.kind = kind;
  }

  _escape(s) {
    return String(s).replace(/[&<>"']/g, c => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  _mountUI() {
    const style = document.createElement("style");
    style.textContent = `
      .pvp-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.78);display:none;align-items:center;justify-content:center;padding:16px;z-index:90}
      .pvp-backdrop.open{display:flex}
      .pvp-modal{width:100%;max-width:620px;background:#141821;border:1px solid #facc1566;border-radius:14px;padding:18px;color:#f3f4f6;display:flex;flex-direction:column;gap:12px}
      .pvp-head{display:flex;justify-content:space-between;align-items:center}
      .pvp-head h3{margin:0;color:#facc15;font-size:18px}
      .pvp-row{display:flex;gap:8px;flex-wrap:wrap}
      .pvp-input{flex:1;min-width:160px;background:#0c0e13;border:1px solid #2c3547;color:#f3f4f6;border-radius:8px;padding:8px 10px}
      .pvp-btn{background:#1c222f;border:1px solid #2c3547;color:#f3f4f6;border-radius:8px;padding:8px 12px;font-weight:700;cursor:pointer}
      .pvp-btn.primary{background:#eab308;color:#09090b;border-color:#fde047}
      .pvp-req-row{display:flex;justify-content:space-between;align-items:center;background:#1c222f;border:1px solid #2c3547;border-radius:8px;padding:8px 12px}
      .pvp-banner{font-size:12px;color:#94a3b8;min-height:16px;word-break:break-word}
      .pvp-banner[data-kind="err"]{color:#fca5a5}
      .pvp-banner[data-kind="warn"]{color:#fde047}
      .pvp-banner[data-kind="ok"]{color:#86efac}
      .pvp-notice{padding:14px;border-radius:10px;background:rgba(239,68,68,.15);border:1px solid #ef4444;color:#fecaca;font-weight:600}
      .pvp-turn{font-weight:800;padding:8px 10px;border-radius:8px;background:#1c222f}
      .pvp-turn.mine{color:#facc15;border:1px solid #facc15}
      .pvp-teams{display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:12.5px;background:#0c0e13;padding:10px;border-radius:8px;border:1px solid #2c3547}
      .pvp-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
      .pvp-hero-btn{display:flex;flex-direction:column;gap:3px;text-align:left;background:#1c222f;border:1px solid #2c3547;color:#f3f4f6;border-radius:8px;padding:8px;cursor:pointer}
      .pvp-hero-btn:disabled{opacity:.45;cursor:not-allowed}
      .pvp-hero-btn.picked-me{border-color:#38bdf8}
      .pvp-hero-btn.picked-enemy{border-color:#ef4444}
      .pvp-muted{color:#94a3b8;font-size:13px}
      .hidden{display:none!important}
    `;
    document.head.appendChild(style);

    const el = document.createElement("div");
    el.className = "pvp-backdrop";
    el.innerHTML = `
      <div class="pvp-modal">
        <div class="pvp-head">
          <h3>🌐 Игра с друзьями (2 игрока)</h3>
          <button class="pvp-btn" data-close type="button">✕</button>
        </div>
        <div class="pvp-banner" data-banner></div>

        <div data-view="create" class="pvp-row">
          <input class="pvp-input" data-host-name placeholder="Введите ваш ник..." maxlength="24" />
          <button class="pvp-btn primary" data-create type="button">Создать комнату</button>
          <button class="pvp-btn" data-switch-join type="button">Войти по коду</button>
        </div>

        <div data-view="join" class="hidden">
          <div class="pvp-row">
            <input class="pvp-input" data-join-room placeholder="Код комнаты (AB12CD)" maxlength="12" />
            <input class="pvp-input" data-guest-name placeholder="Ваш ник..." maxlength="24" />
            <button class="pvp-btn primary" data-join type="button">Отправить заявку</button>
          </div>
        </div>

        <div data-view="host-lobby" class="hidden">
          <div class="pvp-row" style="margin-bottom:10px">
            <input class="pvp-input" data-invite-link readonly />
            <button class="pvp-btn primary" data-copy type="button">Копировать</button>
          </div>
          <div data-requests></div>
        </div>

        <div data-view="waiting" class="hidden pvp-muted" data-waiting-text></div>

        <div data-view="notice" class="hidden">
          <div class="pvp-notice" data-notice-text></div>
        </div>

        <div data-view="draft" class="hidden">
          <div class="pvp-turn" data-draft-turn style="margin-bottom:8px"></div>
          <div class="pvp-teams" data-draft-teams style="margin-bottom:10px"></div>
          <div class="pvp-grid" data-draft-grid></div>
        </div>
      </div>
    `;
    document.body.appendChild(el);
    this.backdrop = el;
    this.banner = el.querySelector("[data-banner]");
    this.hostNameInput = el.querySelector("[data-host-name]");
    this.joinInput = el.querySelector("[data-join-room]");
    this.guestNameInput = el.querySelector("[data-guest-name]");
    this.inviteLinkInput = el.querySelector("[data-invite-link]");
    this.requestsList = el.querySelector("[data-requests]");
    this.waitingText = el.querySelector("[data-waiting-text]");
    this.noticeText = el.querySelector("[data-notice-text]");
    this.draftTurnLabel = el.querySelector("[data-draft-turn]");
    this.draftTeamsLabel = el.querySelector("[data-draft-teams]");
    this.draftGrid = el.querySelector("[data-draft-grid]");
  }

  _bindEvents() {
    this.backdrop.querySelector("[data-close]").onclick = () => this.closeModal();
    this.backdrop.querySelector("[data-switch-join]").onclick = () => this.showView("join");
    this.backdrop.querySelector("[data-create]").onclick = () => this.createRoom(this.hostNameInput.value);
    this.backdrop.querySelector("[data-join]").onclick = () => this.joinRoom(this.joinInput.value, this.guestNameInput.value);
    this.backdrop.querySelector("[data-copy]").onclick = async () => {
      try {
        await navigator.clipboard.writeText(this.inviteLinkInput.value);
        this.setBanner("Ссылка скопирована в буфер обмена", "ok");
      } catch {
        this.inviteLinkInput.select();
      }
    };
  }
}
