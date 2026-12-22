/* ============================================================
   party.js — listen together over LAN
   host runs an embedded WebSocket relay (main process),
   guests connect by ip:port and follow the playback clock.
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;
  const api = window.muonium;

  const DEFAULT_PORT = 37821;
  const BROADCAST_MS = 1500;      // 房主推状态的间隔（原来是 2200，收紧到 1.5s）
  const DRIFT_LIMIT = 0.35;       // 超过这个偏差才 seek（原来 1.6s，等于不管）
  const DRIFT_CHECK_MS = 1000;

  /* ============================================================
     RelaySocket — 用 HTTP 长轮询冒充 WebSocket

     安卓 WebView 的页面源是 https://localhost，Chrome 对安全上下文里的
     明文 ws:// 是硬拦（连 127.0.0.1 都拦，MIXED_CONTENT_ALWAYS_ALLOW 也管不到），
     而 http:// 的 fetch 是放行的 —— 实测同一台中继：fetch /status 通，ws 直接 error。
     所以一起听在手机端走「POST /pub 发 + GET /poll 收」，接口和 WebSocket 对齐，
     上层代码不用改。

     额外白拿一个东西：每次 poll 的响应都带 serverTime，
     顺手就能估出「中继时钟 - 本地时钟」的偏移，同步精度靠它。
     ============================================================ */

  const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // 去掉 I/O/0/1，念出来不会错

  function genRoomCode(len) {
    let s = '';
    const buf = new Uint8Array(len || 5);
    (window.crypto || {}).getRandomValues
      ? crypto.getRandomValues(buf)
      : buf.forEach((_, i) => (buf[i] = Math.floor(Math.random() * 256)));
    for (let i = 0; i < buf.length; i++) s += CODE_CHARS[buf[i] % CODE_CHARS.length];
    return s;
  }

  /** 用户可能填 192.168.1.9:37821 / ws://… / http://…，统一成 http 基址 */
  function normalizeRelay(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    s = s.replace(/^wss?:\/\//i, 'http://').replace(/^https:\/\//i, 'http://');
    if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
    s = s.replace(/\/+$/, '').replace(/\/ws$/i, '');
    return s;
  }

  function relayName() {
    const n = (MU.state && MU.state.partyName) || '';
    return n || 'Muonify';
  }

  class RelaySocket {
    constructor(base, room, role) {
      this.base = base;
      this.room = room;
      this.role = role;
      this.name = relayName();
      this.id = 'p' + Math.random().toString(36).slice(2, 10);
      this.since = 0;
      this.offset = 0;          // 中继时钟 - 本地时钟（毫秒）
      this.rtt = 0;
      this.readyState = 0;      // 0 连接中 / 1 已连接 / 3 已关闭
      this.closed = false;
      this.listeners = {};
      this._startedAt = Date.now();
      this._synced = false;
      this._syncSamples = [];
      this._loop();
      this._syncTime();
      this._syncTimer = setInterval(() => this._syncTime(), 8000);
    }

    addEventListener(type, fn) {
      (this.listeners[type] || (this.listeners[type] = [])).push(fn);
    }

    _emit(type, ev) {
      for (const fn of this.listeners[type] || []) {
        try {
          fn(ev);
        } catch (e) {
          console.warn('[party] 事件回调出错', e);
        }
      }
    }

    _q() {
      return (
        '?room=' + encodeURIComponent(this.room) +
        '&id=' + encodeURIComponent(this.id) +
        '&role=' + encodeURIComponent(this.role) +
        '&name=' + encodeURIComponent(this.name)
      );
    }

    send(payload) {
      if (this.closed) return;
      // 上层 Party.send 传的是 JSON 字符串（WebSocket 的写法），这里两种都收
      const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
      fetch(this.base + '/pub' + this._q(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        keepalive: true,
      }).catch(() => {});
    }

    /** NTP 那套：多次采样，取 rtt 最小的那一次（排队最少，偏移最可信） */
    async _syncTime() {
      for (let i = 0; i < 3 && !this.closed; i++) {
        const t0 = Date.now();
        try {
          const r = await fetch(this.base + '/now', { cache: 'no-store' });
          const j = await r.json();
          const t1 = Date.now();
          const rtt = t1 - t0;
          this._syncSamples.push({ rtt, offset: j.t + rtt / 2 - t1 });
          if (this._syncSamples.length > 6) this._syncSamples.shift();
          const best = this._syncSamples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
          this.offset = best.offset;
          this._synced = true;
          this.rtt = best.rtt;
        } catch {}
      }
    }

    async _loop() {
      let failures = 0;
      while (!this.closed) {
        const t0 = Date.now();
        try {
          const r = await fetch(this.base + '/poll' + this._q() + '&since=' + this.since, {
            cache: 'no-store',
          });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const j = await r.json();
          const t1 = Date.now();
          failures = 0;

          /* 长轮询的 rtt 里含挂起时长（最多 25 秒），不能拿来算偏移，
             真正的对时交给 _syncTime() 的 /now 请求。 */
          this.rtt = t1 - t0;
          if (j.serverTime && !this._synced) this.offset = j.serverTime - t1;

          if (this.readyState !== 1) {
            this.readyState = 1;
            this._emit('open', {});
          }
          for (const m of j.msgs || []) {
            if (m.seq && m.seq > this.since) this.since = m.seq;
            this._emit('message', { data: JSON.stringify(m) });
          }
        } catch (err) {
          if (this.closed) return;
          failures += 1;
          if (failures === 1) this._emit('error', err);
          await new Promise((r) => setTimeout(r, Math.min(4000, 600 * failures)));
        }
      }
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      clearInterval(this._syncTimer);
      this.readyState = 3;
      fetch(this.base + '/leave' + this._q(), { method: 'POST', keepalive: true }).catch(() => {});
      this._emit('close', {});
    }
  }

  class Party {
    constructor() {
      this.ws = null;
      this.role = null;       // 'host' | 'guest'
      this.mode = '';         // 'relay' | 'lan'
      this.port = 0;
      this.ip = '';
      this.relay = '';        // 中继基址，例如 http://192.168.1.9:37821
      this.roomCode = '';     // 中继模式的 5 位房号
      this.roomName = 'Muonify 房间';
      this.members = 0;
      this.remote = null;     // { trackId, title, artist, position, playing, at }
      this._applying = false;
      this._lastBroadcast = 0;
      this._driftCheck = 0;
      this.bindPlayer();
    }

    get active() {
      return !!this.ws && this.ws.readyState === 1;
    }

    /** 中继时钟：房主/房客都用它当公共基准，绕开两端系统时钟的偏差 */
    relayNow() {
      return Date.now() + (this.ws && this.ws.offset ? this.ws.offset : 0);
    }

    bindPlayer() {
      MU.bus.on('player:playstate', () => this.broadcast(true));
      MU.bus.on('player:track', () => this.broadcast(true));
      MU.bus.on('player:time', ({ current }) => {
        if (!this.active) return;
        const now = performance.now();
        if (this.role === 'host' && now - this._lastBroadcast > BROADCAST_MS) this.broadcast(false);
        if (this.role === 'guest' && now - this._driftCheck > DRIFT_CHECK_MS) {
          this._driftCheck = now;
          this.correctDrift(current);
        }
      });
    }

    /* ---------------- room lifecycle ---------------- */
    async createRoom() {
      if (this.active) {
        this.showRoomModal();
        return;
      }
      // 桌面版能自己开服务（局域网零配置），手机端只能走中继
      if (api && api.partyCanHost) return this.createLanRoom();
      return this.createRelayRoom();
    }

    /** 中继模式建房：生成房号 → 连中继 */
    async createRelayRoom() {
      const base = await this.ensureRelay();
      if (!base) return;
      const code = genRoomCode(5);
      this.mode = 'relay';
      this.relay = base;
      this.roomCode = code;
      this.role = 'host';
      MU.island.notify('正在连中继…', 'info');
      this.connectRelay(base, code, 'host', () => {
        this.showRoomModal();
        MU.island.notify('房间已创建：' + code, 'done');
      });
    }

    /** 拿中继地址：存过就直接用，没存过弹一次设置 */
    async ensureRelay() {
      const saved = normalizeRelay(MU.state && MU.state.partyRelay);
      if (saved) return saved;
      return this.promptRelay();
    }

    promptRelay() {
      return new Promise((resolve) => {
        const body = U.el('div');
        body.appendChild(U.el('div', { class: 'modal__title', text: '填一下中继地址' }));
        body.appendChild(
          U.el('div', {
            class: 'modal__desc',
            text: '手机不能自己开服务器，一起听要走中继。在电脑上运行 relay/party-relay.mjs，把打印出的地址填这里（如 192.168.1.9:37821）；同房间的人填同一个地址。',
          })
        );
        const field = U.el('div', { class: 'field', style: 'width:100%' });
        field.appendChild(U.icon('users'));
        const input = U.el('input', { type: 'text', placeholder: '192.168.1.9:37821', style: 'width:100%' });
        field.appendChild(input);
        body.appendChild(field);

        const foot = U.el('div', { class: 'modal__foot' });
        const cancel = U.el('button', { class: 'btn', text: '取消' });
        const save = U.el('button', { class: 'btn btn--primary', text: '保存' });
        const done = (val) => {
          MU.bus.emit('ui:modalClose');
          resolve(val);
        };
        cancel.addEventListener('click', () => done(''));
        save.addEventListener('click', () => {
          const base = normalizeRelay(input.value);
          if (!base) {
            input.focus();
            return;
          }
          MU.state.partyRelay = base;
          if (MU.store && MU.store.save) MU.store.save();
          done(base);
        });
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') save.click();
        });
        foot.appendChild(cancel);
        foot.appendChild(save);
        body.appendChild(foot);
        MU.bus.emit('ui:modal', { content: body, onMount: () => setTimeout(() => input.focus(), 180) });
      });
    }

    /** 老路：桌面版自己起 WebSocket 服务，房客连 IP */
    async createLanRoom() {
      const res = await api.partyStart(DEFAULT_PORT);
      if (!res || !res.ok) {
        MU.island.notify('房间启动失败：' + (res && res.error ? res.error : '端口被占用'), 'error');
        return;
      }
      this.ip = (await api.localIp()) || '127.0.0.1';
      this.port = res.port;
      this.role = 'host';
      this.mode = 'lan';
      this.connect('127.0.0.1', res.port, () => {
        this.showRoomModal();
        MU.island.notify('房间已创建', 'done');
      });
    }

    promptJoin() {
      // 手机端：房号 + 中继；桌面版仍可填 ip:port 直连
      const relayMode = !(api && api.partyCanHost);
      const body = U.el('div');
      body.appendChild(U.el('div', { class: 'modal__title', text: '加入一起听' }));
      body.appendChild(
        U.el('div', {
          class: 'modal__desc',
          text: relayMode
            ? '填房主给你的 5 位房间号。中继地址要和房主填的一样。'
            : '填房主的局域网地址（例如 192.168.1.8:37821），或切到中继模式填房间号。',
        })
      );

      const mk = (ph, val) => {
        const f = U.el('div', { class: 'field', style: 'width:100%' });
        f.appendChild(U.icon('users'));
        const i = U.el('input', { type: 'text', placeholder: ph, value: val || '', style: 'width:100%' });
        f.appendChild(i);
        body.appendChild(f);
        return i;
      };

      const codeInput = mk('房间号，例如 4F2K9', '');
      codeInput.style.textTransform = 'uppercase';
      codeInput.style.letterSpacing = '0.18em';
      const relayInput = relayMode
        ? mk('中继地址，例如 192.168.1.9:37821', normalizeRelay(MU.state && MU.state.partyRelay))
        : null;

      const foot = U.el('div', { class: 'modal__foot' });
      const cancel = U.el('button', { class: 'btn', text: '取消' });
      cancel.addEventListener('click', () => MU.bus.emit('ui:modalClose'));
      const join = U.el('button', { class: 'btn btn--primary', text: '加入' });
      join.addEventListener('click', () => {
        const code = codeInput.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!code) {
          codeInput.focus();
          return;
        }
        MU.bus.emit('ui:modalClose');
        if (!relayMode) {
          this.join(code);
          return;
        }
        const base = normalizeRelay(relayInput.value);
        if (!base) {
          MU.island.notify('先填中继地址', 'error');
          return;
        }
        MU.state.partyRelay = base;
        if (MU.store && MU.store.save) MU.store.save();
        this.joinRelay(code, base);
      });
      codeInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') join.click();
      });
      foot.appendChild(cancel);
      foot.appendChild(join);
      body.appendChild(foot);

      MU.bus.emit('ui:modal', { content: body, onMount: () => setTimeout(() => codeInput.focus(), 180) });
    }

    /** 中继模式加入：房号 + 中继地址 */
    joinRelay(code, base) {
      this.mode = 'relay';
      this.relay = base;
      this.roomCode = code;
      this.role = 'guest';
      MU.island.notify('正在连接房间…', 'info');
      this.connectRelay(base, code, 'guest', () => {
        MU.island.notify('已加入房间 ' + code, 'done');
        this.showRoomModal();
      });
    }

    connectRelay(base, code, role, onOpen) {
      this.closeSocket();
      let sock;
      try {
        sock = new RelaySocket(base, code, role);
      } catch (err) {
        MU.island.notify('连接失败：' + err.message, 'error');
        return;
      }
      this.ws = sock;

      sock.addEventListener('open', () => {
        this.members = Math.max(1, this.members);
        // 房主进来先推一帧，房客不用等 1.5 秒的定时广播
        this.broadcast(true);
        if (onOpen) onOpen();
        MU.bus.emit('party:changed', this.snapshot());
      });
      sock.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        this.onMessage(msg);
      });
      sock.addEventListener('close', () => {
        this.ws = null;
        this.remote = null;
        MU.bus.emit('party:changed', this.snapshot());
        MU.island.notify('已离开房间', 'info');
      });
      sock.addEventListener('error', () => {
        MU.island.notify('中继连不上，检查地址和网络', 'error');
      });
    }

    closeSocket() {
      if (!this.ws) return;
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }

    join(address) {
      let host = address;
      let port = DEFAULT_PORT;
      const m = /^([^:]+)(?::(\d+))?$/.exec(address.replace(/^ws:\/\//, ''));
      if (m) {
        host = m[1];
        port = m[2] ? parseInt(m[2], 10) : DEFAULT_PORT;
      }
      this.role = 'guest';
      this.port = port;
      this.ip = host;
      MU.island.notify('正在连接房间…', 'info');
      this.connect(host, port, () => {
        MU.island.notify('已加入房间', 'done');
        this.showRoomModal();
      });
    }

    connect(host, port, onOpen) {
      try {
        this.ws = new WebSocket(`ws://${host}:${port}`);
      } catch (err) {
        MU.island.notify('连接失败', 'error');
        return;
      }
      this.ws.addEventListener('open', () => {
        this.members = 1;
        this.send({ type: 'join', name: 'Muonify' });
        this.broadcast(true);
        if (onOpen) onOpen();
        MU.bus.emit('party:changed', this.snapshot());
      });
      this.ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        this.onMessage(msg);
      });
      this.ws.addEventListener('close', () => {
        this.ws = null;
        this.remote = null;
        MU.bus.emit('party:changed', this.snapshot());
        MU.island.notify('已离开房间', 'info');
      });
      this.ws.addEventListener('error', () => {
        MU.island.notify('房间连接出错', 'error');
      });
    }

    async leave() {
      this.closeSocket();
      this.role = null;
      this.remote = null;
      this.roomCode = '';
      // 只有自己开服务的桌面版才需要收服务；中继模式下 api 是空壳
      if (this.mode === 'lan' && api && api.partyStop) await api.partyStop();
      this.mode = '';
      MU.bus.emit('party:changed', this.snapshot());
      MU.island.notify('已离开房间', 'info');
    }

    snapshot() {
      return {
        active: this.active,
        role: this.role,
        mode: this.mode,
        room: this.roomCode,
        relay: this.relay,
        ip: this.ip,
        port: this.port,
        members: this.members,
        remote: this.remote,
      };
    }

    /* ---------------- messaging ---------------- */
    send(obj) {
      if (!this.active) return;
      try {
        this.ws.send(JSON.stringify(obj));
      } catch {}
    }

    onMessage(msg) {
      if (!msg || !msg.type) return;
      if (msg.type === 'hello') {
        this.roomName = msg.room || this.roomName;
        this.members = msg.members || 1;
        if (msg.state && msg.state.data && this.role === 'guest') {
          this.applyRemote(msg.state.data, msg.state.st);
        }
        MU.bus.emit('party:changed', this.snapshot());
      } else if (msg.type === 'members') {
        this.members = msg.count || 1;
        MU.bus.emit('party:changed', this.snapshot());
      } else if (msg.type === 'state') {
        if (this.role === 'guest' && msg.data) this.applyRemote(msg.data, msg.st);
      } else if (msg.type === 'peer' && msg.action === 'joined' && this.role === 'host') {
        // 有人刚进房：立刻补一帧，别让对方干等下一轮广播
        this.broadcast(true);
      } else if (msg.type === 'hostgone') {
        this.remote = null;
        MU.island.notify('房主已离开房间', 'info');
        MU.bus.emit('party:changed', this.snapshot());
      } else if (msg.type === 'chat') {
        MU.island.notify(`${msg.from}: ${msg.text}`, 'info');
      }
    }

    broadcast(immediate) {
      if (!this.active) return;
      if (this.role === 'guest') return;   // host is the clock authority
      const cur = MU.player.current;
      const now = performance.now();
      if (!immediate && now - this._lastBroadcast < BROADCAST_MS) return;
      this._lastBroadcast = now;
      const data = cur
        ? {
            trackId: cur.id,
            path: cur.path,
            title: cur.title,
            artist: cur.artist,
            duration: MU.player.audio.duration || cur.duration || 0,
            position: MU.player.audio.currentTime || 0,
            playing: MU.player.playing,
            at: Date.now(),
          }
        : null;
      this.send({ type: 'state', data, from: 'host' });
    }

    /**
     * 把房主的状态落到本地。
     * st 是中继收到这条消息的时刻（中继时钟），房客本地用 relayNow() 换算到同一根时间轴上，
     * 所以两端系统时钟差几秒都不影响 —— 这是「两台设备误差 <500ms」的前提。
     * LAN 直连没有中继，退回用房主的 at（同一网段时钟差通常可忽略）。
     */
    applyRemote(data, st) {
      if (!data) {
        this.remote = null;
        return;
      }
      this.remote = Object.assign({}, data, { st: st || 0 });

      // resolve the track locally
      let track = null;
      if (data.path) track = MU.library.lib.byId.get(matchId(data.path)) || MU.library.lib.tracks.find((t) => t.path === data.path);
      if (!track) {
        const key = ((data.title || '') + '|' + (data.artist || '')).toLowerCase();
        track = MU.library.lib.tracks.find((t) => ((t.title || '') + '|' + (t.artist || '')).toLowerCase() === key);
      }
      if (!track) {
        MU.island.notify('对方在播：' + (data.title || '未知'), 'info');
        return;
      }

      const target = this.targetPosition();
      this._applying = true;
      if (!MU.player.current || MU.player.current.id !== track.id) {
        const i = MU.player.queue.findIndex((t) => t.id === track.id);
        if (i < 0) MU.player.setQueue([track], 0);
        else MU.player.index = i;
        MU.player.load(track, data.playing);
        setTimeout(() => {
          // 这里必须重新算目标位置：320ms 前算的那个值，等音频真正能 seek 时已经过期，
          // 直接用它会让房客固定落后一截（实测 120ms），而且低于阈值不会被校正。
          MU.player.seek(this.targetPosition());
          if (data.playing) MU.player.play();
          this._applying = false;
        }, 320);
      } else {
        if (Math.abs(MU.player.audio.currentTime - target) > DRIFT_LIMIT) MU.player.seek(target);
        if (data.playing && !MU.player.playing) MU.player.play();
        if (!data.playing && MU.player.playing) MU.player.pause();
        this._applying = false;
      }
      MU.bus.emit('party:remote', data);
    }

    /** 按当前时刻算房主应该播到哪一秒 */
    targetPosition() {
      const r = this.remote;
      if (!r) return 0;
      const now = r.st ? this.relayNow() : Date.now();
      const sampledAt = r.st || r.at || now;
      const elapsed = r.playing ? Math.max(0, (now - sampledAt) / 1000) : 0;
      return r.position + elapsed;
    }

    correctDrift(current) {
      if (!this.remote || !this.remote.playing) return;
      const target = this.targetPosition();
      if (Math.abs(current - target) > DRIFT_LIMIT) {
        MU.player.seek(target);
      }
    }

    /* ---------------- ui ---------------- */
    showRoomModal() {
      const isRelay = this.mode === 'relay';
      const title = !this.active
        ? '还没进房间'
        : this.role === 'host'
          ? '房间已开启'
          : '已加入房间';
      const body = U.el('div');
      body.appendChild(U.el('div', { class: 'modal__title', text: title }));
      body.appendChild(
        U.el('div', {
          class: 'modal__desc',
          text: this.role === 'host'
            ? (isRelay
                ? '把房间号发给朋友，在「加入房间」填同一个号（中继地址也要一样）。'
                : '把下面的地址发给朋友，在「加入房间」粘贴即可同步。')
            : '正在跟随房主，切歌会自动同步。',
        })
      );

      if (this.role === 'host') {
        const row = U.el('div', { class: 'modal__row' });
        const left = U.el('div');
        if (isRelay) {
          left.appendChild(U.el('div', { text: '房间号' }));
          left.appendChild(U.el('small', { text: '中继 ' + this.relay.replace(/^https?:\/\//, '') }));
        } else {
          left.appendChild(U.el('div', { text: '房间地址' }));
          left.appendChild(U.el('small', { text: '局域网内可访问' }));
        }
        row.appendChild(left);
        const shown = isRelay ? this.roomCode : `${this.ip}:${this.port}`;
        const addr = U.el('code', { class: 'party-addr', text: shown });
        if (isRelay) addr.style.letterSpacing = '0.22em';
        addr.title = '点击复制';
        addr.addEventListener('click', () => {
          navigator.clipboard
            .writeText(shown)
            .then(() => MU.island.notify('已复制：' + shown, 'done'))
            .catch(() => MU.island.notify(shown, 'info'));
        });
        row.appendChild(addr);
        body.appendChild(row);
      }

      const mrow = U.el('div', { class: 'modal__row' });
      mrow.appendChild(U.el('div', { text: '房间成员' }));
      mrow.appendChild(U.el('div', { class: 'num', text: String(this.members) }));
      body.appendChild(mrow);

      const rrow = U.el('div', { class: 'modal__row' });
      rrow.appendChild(U.el('div', { text: '正在播放' }));
      const now = MU.player.current;
      rrow.appendChild(U.el('div', { text: now ? now.title || now.name : '—', style: 'max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }));
      body.appendChild(rrow);

      const foot = U.el('div', { class: 'modal__foot' });
      const close = U.el('button', { class: 'btn', text: '收起' });
      close.addEventListener('click', () => MU.bus.emit('ui:modalClose'));
      const leave = U.el('button', { class: 'btn', text: '离开房间' });
      leave.addEventListener('click', () => {
        MU.bus.emit('ui:modalClose');
        this.leave();
      });
      foot.appendChild(close);
      foot.appendChild(leave);
      body.appendChild(foot);

      MU.bus.emit('ui:modal', { content: body });
    }
  }

  // helper to mirror library's id hashing without importing internals
  function matchId(path) {
    let h = 2166136261;
    for (let i = 0; i < path.length; i++) {
      h ^= path.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'tr' + (h >>> 0).toString(36) + '_' + U.baseName(path).length.toString(36);
  }

  /* ============================================================
     KugouRoom — 房间开在酷狗，播放状态走官方 genting 接口
     两个人的 Muonify 连同一个房间号就能同步，不用公网 IP。
     房主推歌单/切歌/报进度，房客轮询快照跟播。
     ============================================================ */

  const KG_POLL_MS = 1500;
  const KG_PUSH_MS = 2400;

  class KugouRoom {
    constructor() {
      this.roomId = '';
      this.role = '';        // 'host' | 'guest'
      this.roomName = '';
      this.invite = '';
      this.state = null;      // 最近一次快照
      this.members = [];
      this.messages = [];
      this.busy = false;
      this.error = '';
      this.account = { loggedIn: false, nickname: '' };
      this._timer = null;
      this._lastPush = 0;
      this._lastMembers = 0;
      this._lastChat = 0;
      this._applying = false;
      this.bindPlayer();
    }

    get active() {
      return !!this.roomId;
    }

    get isHost() {
      return this.role === 'host';
    }

    available() {
      return !!(api && api.kgParty && api.kgParty.available !== false);
    }

    async refreshAccount() {
      if (!this.available()) return this.account;
      try {
        this.account = await api.kgParty.status();
      } catch {
        this.account = { loggedIn: false, nickname: '' };
      }
      MU.bus.emit('party:changed', this.snapshot());
      return this.account;
    }

    /** 登录可能发生在别的页面，回到这一页时顺手再问一次（限频，别刷接口） */
    maybeRefreshAccount() {
      const now = performance.now();
      if (now - (this._accountAt || 0) < 6000) return;
      this._accountAt = now;
      this.refreshAccount();
    }

    snapshot() {
      return {
        active: this.active,
        role: this.role,
        roomId: this.roomId,
        roomName: this.roomName,
        invite: this.invite,
        state: this.state,
        members: this.members,
        messages: this.messages,
        busy: this.busy,
        error: this.error,
        account: this.account,
      };
    }

    bindPlayer() {
      MU.bus.on('player:track', () => {
        this.pushSong();
        this.pushMeta(true);
      });
      MU.bus.on('player:playstate', () => {
        this.pushPlayState();
        this.pushMeta(true);
      });
      MU.bus.on('player:time', ({ current }) => {
        if (!this.active || !this.isHost) return;
        this.pushMeta(false);
        const now = performance.now();
        if (now - this._lastPush < KG_PUSH_MS) return;
        this._lastPush = now;
        const sid = MU.sources && MU.sources.activeId ? MU.sources.activeId() : '';
        if (sid !== 'kugou') return; // 非酷狗曲目走 meta 通道
        api.kgParty.progress(Math.round((current || 0) * 1000)).catch(() => {});
      });
    }

    /* ---------------- 房间 ---------------- */

    async create() {
      if (!this.available()) {
        MU.island.notify('一起听需要桌面版', 'error');
        return false;
      }
      if (this.busy) return false;
      if (this.active) {
        MU.island.notify('已经在房间里了', 'info');
        return false;
      }
      this.busy = true;
      this.error = '';
      MU.bus.emit('party:changed', this.snapshot());
      try {
        const name = (this.account.nickname || '我') + ' 的房间';
        // 建房时就把「现在在放什么」带上，对面一进来不用等第一轮轮询。
        // 非酷狗音源推不进 song_info，改走 meta 通道（建完房立刻发一条）。
        const sid = (MU.sources && MU.sources.activeId ? MU.sources.activeId() : '') || '';
        const cur = MU.player.current;
        const queue = (MU.player.queue || []).filter((t) => t && t.isRemote);
        const start =
          sid === 'kugou' && cur && cur.isRemote
            ? {
                hash: KugouRoom.rawHash(cur),
                albumAudioId: (cur.raw && cur.raw.albumAudioId) || cur.albumAudioId || 0,
                progressMs: Math.round((MU.player.audio.currentTime || 0) * 1000),
                playing: !!MU.player.playing,
                playMode: MU.player.mode === 'shuffle' ? 3 : MU.player.mode === 'repeat-one' ? 2 : 1,
                songs: queue.length ? queue : [cur],
              }
            : null;
        const res = await api.kgParty.create(name, start);
        if (!res || !res.ok) {
          this.error = (res && res.error) || '建房失败';
          // 1012 双人房不要实名；万一哪天平台又加门槛，把原话透出来
          if (res && res.code === 'NEED_VERIFY') {
            MU.island.notify(this.error + '  → 到酷狗 App 完成验证后再试', 'error');
          } else {
            MU.island.notify(this.error, 'error');
          }
          return false;
        }
        this.roomId = res.roomId;
        this.role = 'host';
        this.roomName = res.name || name;
        this.invite = res.invite || `kugou:1012:${res.roomId}`;
        this.state = null;
        this.messages = [];
        this.beginPolling();
        // 当前音源不是酷狗：房间里的「在放什么」靠 meta 传
        if (!start) this.pushMeta(true);
        MU.island.notify('一起听房间已开好，把邀请码发给对面', 'done');
        MU.bus.emit('party:changed', this.snapshot());
        return true;
      } finally {
        this.busy = false;
        MU.bus.emit('party:changed', this.snapshot());
      }
    }

    async join(invite) {
      if (!this.available()) return false;
      if (this.busy) return false;
      this.busy = true;
      this.error = '';
      MU.bus.emit('party:changed', this.snapshot());
      try {
        const res = await api.kgParty.join(invite);
        if (!res || !res.ok) {
          this.error = (res && res.error) || '加入失败';
          MU.island.notify(this.error, 'error');
          return false;
        }
        this.roomId = res.roomId;
        this.role = 'guest';
        this.invite = res.invite || '';
        this.roomName = '';
        this.messages = [];
        this.beginPolling();
        MU.island.notify('已加入房间，正在跟随房主', 'done');
        MU.bus.emit('party:changed', this.snapshot());
        return true;
      } finally {
        this.busy = false;
        MU.bus.emit('party:changed', this.snapshot());
      }
    }

    async leave() {
      if (!this.available() || !this.active) return;
      this.stopPolling();
      const wasHost = this.isHost;
      this.roomId = '';
      this.role = '';
      this.roomName = '';
      this.invite = '';
      this.state = null;
      this.members = [];
      this.messages = [];
      try {
        await api.kgParty.leave();
      } catch {}
      MU.island.notify(wasHost ? '房间已解散' : '已离开房间', 'info');
      MU.bus.emit('party:changed', this.snapshot());
    }

    beginPolling() {
      this.stopPolling();
      const tick = async () => {
        if (!this.active) return;
        await this.pull();
        this._timer = setTimeout(tick, KG_POLL_MS);
      };
      tick();
    }

    stopPolling() {
      if (this._timer) clearTimeout(this._timer);
      this._timer = null;
    }

    /* ---------------- 同步 ---------------- */

    async pull() {
      if (!this.available() || !this.active) return;
      let res;
      try {
        res = await api.kgParty.state();
      } catch {
        return;
      }
      if (!res || !res.ok || !res.state) return;
      const state = res.state;
      const now = Date.now();
      this.state = Object.assign({}, state, { at: now });
      if (state.roomName) this.roomName = state.roomName;
      if (state.closed) {
        MU.island.notify('房间已结束', 'info');
        this.leave();
        return;
      }
      if (this.isHost) {
        // 房主：只顺手刷成员
        if (now - this._lastMembers > 5000) {
          this._lastMembers = now;
          api.kgParty.members().then((r) => {
            if (r && r.ok) {
              this.members = r.list || [];
              MU.bus.emit('party:changed', this.snapshot());
            }
          });
        }
      } else {
        // 房主用的是别的音源时，房间里只有聊天里的 meta 是准的
        let meta = null;
        try {
          meta = await api.kgParty.lastMeta();
        } catch {}
        if (meta && now - meta.at < 60000) await this.applyMeta(meta);
        else this.applyRemote(state, now);
        if (now - this._lastMembers > 5000) {
          this._lastMembers = now;
          api.kgParty.members().then((r) => {
            if (r && r.ok) {
              this.members = r.list || [];
              MU.bus.emit('party:changed', this.snapshot());
            }
          });
        }
      }
      if (now - this._lastChat > 3500) {
        this._lastChat = now;
        api.kgParty.history().then((r) => {
          if (r && r.ok) {
            const changed = JSON.stringify(r.list) !== JSON.stringify(this.messages);
            this.messages = r.list || [];
            if (changed) MU.bus.emit('party:changed', this.snapshot());
          }
        });
      }
    }

    /** 房客跟随：曲目、进度、暂停状态 */
    applyRemote(state, now) {
      if (!state.hash) return;
      const want = String(state.hash).toLowerCase();
      const target = (state.progress || 0) / 1000 + (state.playing ? (now - (this._stateAt || now)) / 1000 : 0);
      this._stateAt = now;

      const current = MU.player.current;
      if (current && KugouRoom.rawHash(current) === want) {
        if (Number.isFinite(target) && Math.abs((MU.player.audio.currentTime || 0) - target) > 2.2) MU.player.seek(target);
        if (state.playing && !MU.player.playing) MU.player.play();
        if (!state.playing && MU.player.playing) MU.player.pause();
        return;
      }

      // 队列里有就原地跳，没有就按 hash 现造一条（音源会自己去取流）
      const queue = MU.player.queue || [];
      const index = queue.findIndex((t) => t && KugouRoom.rawHash(t) === want);
      if (index >= 0) {
        MU.player.index = index;
        MU.player.load(queue[index], state.playing, target);
        MU.bus.emit('party:remote', { title: queue[index].title, artist: queue[index].artist });
        return;
      }

      const song = {
        sourceId: 'kugou',
        id: want,
        title: state.title || '房间里的歌',
        artist: state.artist || '',
        raw: { hash: want, mixsongid: state.mixsongid || '', songname: state.title, author_name: state.artist },
      };
      let track = song;
      try {
        track = MU.sources && MU.sources.toTrack ? MU.sources.toTrack(song) : song;
        MU.player.setQueue([track], 0);
        MU.player.load(track, state.playing, target);
      } catch {}
      MU.bus.emit('party:remote', { title: track.title, artist: track.artist });
    }

    /** 在线曲目的 id 是 'src:音源:hash'，房间那边只认 hash */
    static rawHash(track) {
      if (!track) return '';
      const raw = track.raw && (track.raw.hash || track.raw.id);
      if (raw) return String(raw).toLowerCase();
      const id = String(track.id || '');
      const m = /^src:[^:]+:(.+)$/.exec(id);
      return (m ? m[1] : id).toLowerCase();
    }

    /* ---------- 跨音源：房间当管道，歌走各自的音源 ----------
       酷狗房间只认酷狗 hash。房主用网易云/QQ 时，把「歌名+歌手+进度」
       写进房间聊天（⟪mu⟫ 前缀），对面在自己音源里找同一首对齐。 */

    pushMeta(immediate) {
      if (!this.active || !this.isHost) return;
      const sid = MU.sources && MU.sources.activeId ? MU.sources.activeId() : '';
      if (sid === 'kugou') return; // 酷狗曲目走原生 sync，别刷聊天
      const cur = MU.player.current;
      if (!cur || !cur.title) return;
      const now = performance.now();
      if (!immediate && now - (this._lastMeta || 0) < 15000) return;
      this._lastMeta = now;
      const meta = {
        s: sid || '',
        t: cur.title,
        a: cur.artist || '',
        d: Math.round(MU.player.audio.duration || cur.duration || 0),
        p: Math.round((MU.player.audio.currentTime || 0) * 1000),
        g: MU.player.playing ? 1 : 0,
      };
      api.kgParty.sendMeta(meta).catch(() => {});
    }

    /** 房客：按对面发来的歌名在自己音源里找同一首，并对齐进度 */
    async applyMeta(meta) {
      if (!meta || !meta.t) return;
      if (this._metaSeen === meta.at) return;
      this._metaSeen = meta.at;
      const target = (Number(meta.p) || 0) / 1000 + (meta.g ? (Date.now() - meta.at) / 1000 : 0);

      const cur = MU.player.current;
      if (cur && (cur.title || '') === meta.t && (cur.artist || '') === (meta.a || '')) {
        if (meta.g && !MU.player.playing) MU.player.play();
        if (!meta.g && MU.player.playing) MU.player.pause();
        if (Number.isFinite(target) && Math.abs((MU.player.audio.currentTime || 0) - target) > 2.5) MU.player.seek(target);
        return;
      }

      const song = await this.findSong(meta);
      if (!song) {
        MU.island.notify('对面在放：' + meta.t + (meta.a ? ' · ' + meta.a : ''), 'info');
        return;
      }
      try {
        const track = MU.sources.toTrack(song);
        await MU.sources.resolve(track);
        MU.player.setQueue([track], 0);
        MU.player.load(track, !!meta.g, target);
        MU.bus.emit('party:remote', { title: track.title, artist: track.artist });
      } catch (err) {
        MU.island.notify('跟播失败：' + ((err && err.message) || '取流出错'), 'error');
      }
    }

    /** 在当前音源里按「歌名 + 歌手」找同一首，结果缓存，别每次轮询都搜 */
    async findSong(meta) {
      const key = (meta.t || '') + '|' + (meta.a || '');
      if (this._songCache && this._songCache.has(key)) return this._songCache.get(key);
      if (!MU.sources || !MU.sources.search) return null;
      let list = [];
      try {
        list = await MU.sources.search(((meta.t || '') + ' ' + (meta.a || '')).trim());
      } catch {
        list = [];
      }
      if (!list || !list.length) {
        try {
          list = await MU.sources.search(meta.t);
        } catch {
          list = [];
        }
      }
      const hit = (list || [])[0] || null;
      if (!this._songCache) this._songCache = new Map();
      // 缓存别无限长
      if (this._songCache.size > 40) this._songCache.clear();
      this._songCache.set(key, hit);
      return hit;
    }

    pushSong() {
      if (!this.active || !this.isHost || this._applying) return;
      const sid = MU.sources && MU.sources.activeId ? MU.sources.activeId() : '';
      if (sid !== 'kugou') return; // 非酷狗曲目推不进 song_info，交给 pushMeta
      const cur = MU.player.current;
      if (!cur || !cur.isRemote) return;
      const hash = KugouRoom.rawHash(cur);
      if (!hash) return;
      const song = {
        id: hash,
        sourceId: cur.sourceId || 'kugou',
        albumAudioId: (cur.raw && cur.raw.albumAudioId) || cur.albumAudioId || 0,
      };
      api.kgParty
        .switch(song)
        .then((r) => {
          if (r && !r.ok) MU.island.notify('切歌同步失败：' + (r.error || '未知'), 'error');
        })
        .catch(() => {});
    }

    pushPlayState() {
      if (!this.active || !this.isHost) return;
      api.kgParty.playstate(MU.player.playing).catch(() => {});
    }

    async send(text) {
      const body = String(text || '').trim();
      if (!body || !this.active) return;
      const res = await api.kgParty.chat(body).catch(() => null);
      if (res && !res.ok) MU.island.notify('发送失败：' + (res.error || '未知'), 'error');
      await this.pull();
    }

    async square(page) {
      if (!this.available()) return [];
      const res = await api.kgParty.square(page || 1).catch(() => null);
      return res && res.ok ? res.list || [] : [];
    }
  }

  /* ============================================================
     NeteaseRoom — 房间开在网易云，播放状态走 listen/together/*
     房主推歌单/切歌/暂停/进度，房客轮询 playCommand 跟播。
     不依赖酷狗账号，只依赖双方本来就要登录的网易云账号。
     ============================================================ */

  const NE_POLL_MS = 1500;
  const NE_SEEK_MS = 5000;
  const NE_HEARTBEAT_MS = 20000;
  const NE_QUEUE_MS = 3000;

  class NeteaseRoom {
    constructor() {
      this.roomId = '';
      this.role = ''; // 'host' | 'guest'
      this.roomName = '';
      this.invite = '';
      this.shareUrl = '';
      this.state = null;
      this.members = [];
      this.busy = false;
      this.error = '';
      this.account = { loggedIn: false, nickname: '' };
      this._timer = null;
      this._lastSeek = 0;
      this._lastHeartbeat = 0;
      this._lastQueue = 0;
      this._lastQueueKey = '';
      this._lastSongId = 0;
      this._cmdSeq = 0;
      this._cmdAt = 0;
      this._cmdProgress = 0;
      this._cmdPlayStatus = '';
      this._details = new Map();
      this.bindPlayer();
    }

    get active() {
      return !!this.roomId;
    }

    get isHost() {
      return this.role === 'host';
    }

    available() {
      return !!(api && api.neParty && api.neParty.available !== false);
    }

    async refreshAccount() {
      if (!this.available()) return this.account;
      try {
        const res = await api.neParty.status();
        this.account = {
          loggedIn: !!(res && res.loggedIn),
          nickname: (res && res.nickname) || '',
        };
        if (res && res.inRoom && !this.active) {
          this.roomId = res.roomId || '';
          this.role = res.role || '';
          this.roomName = res.roomName || '';
          this.invite = res.invite || '';
          this.shareUrl = res.shareUrl || '';
          this.beginPolling();
        }
      } catch {
        this.account = { loggedIn: false, nickname: '' };
      }
      MU.bus.emit('party:changed', this.snapshot());
      return this.account;
    }

    maybeRefreshAccount() {
      const now = performance.now();
      if (now - (this._accountAt || 0) < 6000) return;
      this._accountAt = now;
      this.refreshAccount();
    }

    snapshot() {
      return {
        active: this.active,
        role: this.role,
        roomId: this.roomId,
        roomName: this.roomName,
        invite: this.invite,
        shareUrl: this.shareUrl,
        state: this.state,
        members: this.members,
        busy: this.busy,
        error: this.error,
        account: this.account,
        now: MU.player && MU.player.current
          ? { title: MU.player.current.title, artist: MU.player.current.artist }
          : null,
      };
    }

    /* ---------------- 网易云曲目识别 ---------------- */

    static songId(track) {
      if (!track) return 0;
      if (track.sourceId && track.sourceId !== 'netease') return 0;
      const raw = track.raw || {};
      const id = Number(raw.id || (raw.songInfo && raw.songInfo.id) || String(track.id || '').split(':').pop());
      return Number.isFinite(id) ? id : 0;
    }

    queueIds() {
      const ids = [];
      for (const track of MU.player.queue || []) {
        const id = NeteaseRoom.songId(track);
        if (id) ids.push(id);
        if (ids.length >= 100) break;
      }
      return ids;
    }

    findBySongId(id) {
      const want = Number(id);
      if (!want) return null;
      for (const track of MU.player.queue || []) {
        if (NeteaseRoom.songId(track) === want) return track;
      }
      return null;
    }

    async trackFor(id) {
      const want = Number(id);
      if (!want) return null;
      if (this._details.has(want)) return this._details.get(want);
      try {
        const res = await api.neParty.details([want]);
        const song = res && res.ok && res.songs && res.songs[0];
        if (!song) return null;
        const track = MU.sources.toTrack(Object.assign({}, song, { sourceId: 'netease' }));
        this._details.set(want, track);
        return track;
      } catch {
        return null;
      }
    }

    /* ---------------- 房主推送 ---------------- */

    bindPlayer() {
      MU.bus.on('player:track', () => {
        if (!this.active || !this.isHost) return;
        this.pushGoto();
        this.pushQueue(true);
      });
      MU.bus.on('player:playstate', () => {
        if (!this.active || !this.isHost) return;
        this.pushPlayState();
      });
      MU.bus.on('player:queue', () => {
        if (!this.active || !this.isHost) return;
        this.pushQueue(false);
      });
      MU.bus.on('player:time', () => {
        if (!this.active || !this.isHost) return;
        this.pushProgress();
        this.pushQueue(false);
      });
    }

    progressMs() {
      const audio = MU.player && MU.player.audio;
      return Math.max(0, Math.round(((audio && audio.currentTime) || 0) * 1000));
    }

    pushGoto() {
      const id = NeteaseRoom.songId(MU.player.current);
      if (!id) return;
      api.neParty
        .command({
          type: 'GOTO',
          progress: this.progressMs(),
          playing: !!MU.player.playing,
          formerSongId: this._lastSongId || 0,
          targetSongId: id,
        })
        .then((res) => {
          if (res && res.ok) this._lastSongId = id;
        })
        .catch(() => {});
    }

    pushPlayState() {
      const id = NeteaseRoom.songId(MU.player.current);
      if (!id) return;
      api.neParty
        .command({
          type: MU.player.playing ? 'PLAY' : 'PAUSE',
          progress: this.progressMs(),
          playing: !!MU.player.playing,
          formerSongId: id,
          targetSongId: id,
        })
        .catch(() => {});
    }

    pushProgress() {
      const id = NeteaseRoom.songId(MU.player.current);
      if (!id) return;
      const now = performance.now();
      if (MU.player.playing && now - this._lastSeek > NE_SEEK_MS) {
        this._lastSeek = now;
        api.neParty
          .command({
            type: 'SEEK',
            progress: this.progressMs(),
            playing: true,
            formerSongId: id,
            targetSongId: id,
          })
          .catch(() => {});
      }
      if (now - this._lastHeartbeat > NE_HEARTBEAT_MS) {
        this._lastHeartbeat = now;
        api.neParty
          .heartbeat({ songId: id, progress: this.progressMs(), playing: !!MU.player.playing })
          .catch(() => {});
      }
    }

    pushQueue(force) {
      if (!this.active || !this.isHost) return;
      const now = performance.now();
      if (!force && now - this._lastQueue < NE_QUEUE_MS) return;
      const ids = this.queueIds();
      if (!ids.length) return;
      const key = ids.join(',');
      if (!force && key === this._lastQueueKey) return;
      this._lastQueue = now;
      this._lastQueueKey = key;
      api.neParty.sync(ids).catch(() => {});
    }

    /* ---------------- 房间 ---------------- */

    async create() {
      if (!this.available()) {
        MU.island.notify('一起听需要桌面版', 'error');
        return false;
      }
      if (this.busy) return false;
      if (this.active) {
        MU.island.notify('已经在房间里了', 'info');
        return false;
      }
      const sid = MU.sources && MU.sources.activeId ? MU.sources.activeId() : '';
      if (sid && sid !== 'netease') {
        MU.island.notify('先把音源切到网易云，再开网易云一起听', 'info');
        return false;
      }
      this.busy = true;
      this.error = '';
      MU.bus.emit('party:changed', this.snapshot());
      try {
        const cur = MU.player.current;
        const songId = NeteaseRoom.songId(cur);
        let songs = this.queueIds();
        if (!songs.length && songId) songs = [songId];
        const res = await api.neParty.create({
          name: (this.account.nickname || '我') + ' 的房间',
          songs,
          songId,
          progress: this.progressMs(),
          playing: !!MU.player.playing,
        });
        if (!res || !res.ok) {
          this.error = (res && res.error) || '建房失败';
          MU.island.notify(this.error, 'error');
          return false;
        }
        this.roomId = res.roomId;
        this.role = 'host';
        this.roomName = res.name || '一起听房间';
        this.invite = res.invite || '';
        this.shareUrl = res.shareUrl || '';
        this.state = null;
        this.members = [];
        this._lastSongId = songId || 0;
        this._lastQueueKey = songs.join(',');
        this._cmdAt = 0;
        this._cmdSeq = 0;
        this.beginPolling();
        MU.island.notify('网易云一起听房间已开好，把邀请码发给对面', 'done');
        MU.bus.emit('party:changed', this.snapshot());
        return true;
      } finally {
        this.busy = false;
        MU.bus.emit('party:changed', this.snapshot());
      }
    }

    async join(invite) {
      if (!this.available()) return false;
      if (this.busy) return false;
      this.busy = true;
      this.error = '';
      MU.bus.emit('party:changed', this.snapshot());
      try {
        const res = await api.neParty.join(invite);
        if (!res || !res.ok) {
          this.error = (res && res.error) || '加入失败';
          MU.island.notify(this.error, 'error');
          return false;
        }
        this.roomId = res.roomId;
        this.role = 'guest';
        this.roomName = '一起听房间';
        this.invite = res.invite || '';
        this.shareUrl = res.shareUrl || '';
        this.state = res.state || null;
        this.members = (res.state && res.state.members) || [];
        this.beginPolling();
        MU.island.notify('已加入网易云一起听，正在跟随房主', 'done');
        MU.bus.emit('party:changed', this.snapshot());
        return true;
      } finally {
        this.busy = false;
        MU.bus.emit('party:changed', this.snapshot());
      }
    }

    async leave() {
      if (!this.available() || !this.active) return;
      this.stopPolling();
      const wasHost = this.isHost;
      this.roomId = '';
      this.role = '';
      this.roomName = '';
      this.invite = '';
      this.shareUrl = '';
      this.state = null;
      this.members = [];
      try {
        await api.neParty.leave();
      } catch {}
      MU.island.notify(wasHost ? '房间已解散' : '已离开房间', 'info');
      MU.bus.emit('party:changed', this.snapshot());
    }

    beginPolling() {
      this.stopPolling();
      const tick = async () => {
        if (!this.active) return;
        await this.pull();
        this._timer = setTimeout(tick, NE_POLL_MS);
      };
      tick();
    }

    stopPolling() {
      if (this._timer) clearTimeout(this._timer);
      this._timer = null;
    }

    async pull() {
      if (!this.available() || !this.active) return;
      let res;
      try {
        res = await api.neParty.state();
      } catch {
        return;
      }
      if (!res || !res.ok) return;
      if (!res.inRoom) {
        this.stopPolling();
        this.roomId = '';
        this.role = '';
        this.members = [];
        MU.island.notify('网易云房间已结束', 'info');
        MU.bus.emit('party:changed', this.snapshot());
        return;
      }
      const before = JSON.stringify(this.members);
      this.members = res.members || [];
      this.state = res;
      if (this.isHost) {
        if (JSON.stringify(this.members) !== before) MU.bus.emit('party:changed', this.snapshot());
        return;
      }
      if (res.playCommand) await this.applyRemote(res.playCommand);
      MU.bus.emit('party:changed', this.snapshot());
    }

    async applyRemote(cmd) {
      const id = Number(cmd && cmd.targetSongId);
      if (!id) return;
      const playing = cmd.playStatus === 'PLAY';
      const seq = Number(cmd.serverSeq) || 0;
      const progress = Number(cmd.progress) || 0;
      // serverSeq 缺失时也要能重新对时，否则 _cmdAt 会一直是 0，
      // 房客会把 target 算成 1970 年到现在。
      if (
        !this._cmdAt ||
        (seq && seq !== this._cmdSeq) ||
        (!seq && (progress !== this._cmdProgress || cmd.playStatus !== this._cmdPlayStatus))
      ) {
        this._cmdSeq = seq;
        this._cmdAt = Date.now();
        this._cmdProgress = progress;
        this._cmdPlayStatus = cmd.playStatus;
      }
      const base = this._cmdProgress || 0;
      const target = base / 1000 + (playing ? (Date.now() - this._cmdAt) / 1000 : 0);

      const currentId = NeteaseRoom.songId(MU.player.current);
      if (currentId === id) {
        if (Number.isFinite(target) && Math.abs((MU.player.audio.currentTime || 0) - target) > 2.2) {
          MU.player.seek(target);
        }
        if (playing && !MU.player.playing) MU.player.play();
        if (!playing && MU.player.playing) MU.player.pause();
        return;
      }

      let track = this.findBySongId(id) || (await this.trackFor(id));
      if (!track) return;
      let queue = (MU.player.queue || []).filter((t) => NeteaseRoom.songId(t));
      let index = queue.findIndex((t) => NeteaseRoom.songId(t) === id);
      if (index < 0) {
        queue = [track];
        index = 0;
      }
      try {
        MU.player.setQueue(queue, index);
        MU.player.load(queue[index], playing, target);
      } catch {}
      MU.bus.emit('party:remote', { title: track.title, artist: track.artist });
    }
  }

  window.addEventListener('DOMContentLoaded', () => {
    // instantiate after library/player exist
    setTimeout(() => {
      MU.party = new Party();
      MU.kgParty = new KugouRoom();
      MU.kgParty.refreshAccount();
      MU.neParty = new NeteaseRoom();
      MU.neParty.refreshAccount();
    }, 0);
  });
})();
