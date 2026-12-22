/* ============================================================
   rhythm-view.js — 纯音乐歌词页的四轨节奏画面（观看型）
   只借节奏游戏的「透视跑道 + 音符下落」摆放方式，不做判定与计分
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;

  const LANES = 4;
  const TOP_W_RATIO = 0.52;   // 梯形顶部总宽（占舞台宽）
  const JUDGE_Y = 0.92;       // 判定线高度比例
  const TRAVEL_MS = 1350;     // 音符从顶部到判定线的飞行时间
  const SPAWN_GAP = 160;      // 两次生成的最小间隔（毫秒，假频谱接口用）
  const ONSET_GAP = 0.2;      // 秒：真实节拍下两次音符的最小间隔
  const MAX_NOTES = 24;
  const AUTO_DELAY = 5000;    // 纯音乐歌词显示后自动进入的等待
  const MIN_RMS = 0.006;      // 极安静段落的下限，防止把底噪当鼓点

  function isInstrumental(track, doc) {
    if (!track) return false;
    const lines = (doc && doc.lines) || [];
    // 歌词本身已经解析出多行真实歌词 → 一定不是纯音乐。
    // 酷狗给不少有歌词的歌 language 也标「纯音乐」，之前按标签先判定，结果一进歌词页
    // 就被自动切到节奏画面、歌词被虚化盖住（用户看到的就是「词云特效没出来」）。
    if (lines.length > 2) return false;
    // 音源 / LRCLIB 已经确认是纯音乐（instrumental），不再要求歌词文本里出现「纯音乐」
    if (track.instrumental) return true;
    if (String(track.language || '').indexOf('纯音乐') >= 0) return true;
    const text = lines.map((l) => (l && l.text) || '').join(' ');
    return /纯音乐|请欣赏|instrumental/i.test(text);
  }

  function autoEnabled() {
    if (!MU.state || MU.state.rhythmAuto === false) return false;
    if (MU.state.reduceMotion) return false;
    try {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
    } catch {}
    return true;
  }

  /* #rrggbb + alpha -> rgba()。主题色可能是 hex，统一走这里。 */
  function hexA(hex, alpha) {
    const h = String(hex || '').replace('#', '').trim();
    if (h.length !== 6) return 'rgba(244,244,245,' + alpha + ')';
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
  }

  function roundPath(g, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    g.beginPath();
    g.moveTo(x + rr, y);
    g.arcTo(x + w, y, x + w, y + h, rr);
    g.arcTo(x + w, y + h, x, y + h, rr);
    g.arcTo(x, y + h, x, y, rr);
    g.arcTo(x, y, x + w, y, rr);
    g.closePath();
  }

  class RhythmView {
    constructor() {
      this.root = null;
      this.canvas = null;
      this.g = null;
      this.stage = null;
      this.btn = null;
      this.active = false;
      this.track = null;
      this.doc = null;
      this.notes = [];
      this.ripples = [];
      this._raf = 0;
      this._timer = 0;
      this._lastTime = 0;
      this._lastSpawn = 0;
      this._avg = 0;
      this._lastLane = -1;
      this._w = 0;
      this._h = 0;
      this._dpr = 1;
      this._paused = false;
      this._fallbackAt = 0;
      this._grid = null;
      this._gridCursor = 0;
      this._gridToken = 0;
      this._resetAudioState();
      this._bind();
    }

    isInstrumental(track, doc) {
      return isInstrumental(track || this.track, doc || this.doc);
    }

    _resetAudioState() {
      this._prevRms = 0;
      this._rmsAvg = 0;
      this._lowAvg = 0;
      this._spec = null;
      this._prevSpec = null;
      this._fluxAvg = 0;
      this._flux = 0;
      this._onsets = [];
      this._period = 0;
      this._tempoR = 0;
      this._beatCount = 0;
      this._nextBeat = 0;
      this._beatAt = 0;
      this._strongAt = 0;
      this._climaxAt = 0;
      this._tickAt = 0;
      this._shakeAt = 0;
      this._shakeAmp = 0;
      this._lastAudioAt = 0;
    }

    _bind() {
      this.root = U.$('#rhythm');
      this.canvas = U.$('#rhythm-canvas');
      this.g = this.canvas ? this.canvas.getContext('2d') : null;
      this.stage = U.$('#lyr-stage');
      this.btn = U.$('#lyr-rhythm-btn');
      if (this.btn) this.btn.addEventListener('click', () => (this.active ? this.exit() : this.enter(true)));
      // 画面里不再放「退出节奏」按钮：顶栏那颗音符按钮就是开关，
      // 再加 ESC 兜底，免得进了节奏模式不知道往哪退。
      this._onKey = (e) => {
        if (!this.active) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          this.exit();
        }
      };
      window.addEventListener('keydown', this._onKey);
      let flash = document.getElementById('rhythm-flash');
      if (!flash) {
        flash = document.createElement('div');
        flash.id = 'rhythm-flash';
        flash.className = 'rhythm-flash';
        document.body.appendChild(flash);
      }
      this._flashEl = flash;
      MU.bus.on('player:playstate', () => this._syncLoop());
      if (this.stage && window.ResizeObserver) {
        this._ro = new ResizeObserver(() => { if (this.active) this._resize(); });
        this._ro.observe(this.stage);
      }
      window.addEventListener('resize', () => { if (this.active) this._resize(); });
    }

    onTrack(track) {
      this._clearTimer();
      this._gridToken++;
      this._grid = null;
      if (MU.beatGrid) MU.beatGrid.cancel();
      if (this.active) this.exit();
      this.track = track || null;
      this.doc = null;
    }

    onLyrics(track, doc) {
      this.track = track || this.track;
      this.doc = doc || null;
      this._clearTimer();
      if (this.active) return;
      if (!this.isInstrumental() || !autoEnabled()) return;
      if (!MU.lyricsView || !MU.lyricsView.open) return;
      this._timer = setTimeout(() => this.enter(false), AUTO_DELAY);
    }

    onOpen() {
      if (this.active) return;
      if (!this.isInstrumental() || !autoEnabled()) return;
      this._clearTimer();
      this._timer = setTimeout(() => this.enter(false), AUTO_DELAY);
    }

    onClose() {
      this._clearTimer();
      if (this.active) this.exit();
    }

    _clearTimer() {
      if (this._timer) { clearTimeout(this._timer); this._timer = 0; }
    }

    enter(manual) {
      if (this.active) return;
      if (!this.root) this._bind();
      if (!this.root) return;
      this.active = true;
      this._paused = false;
      this._fallbackAt = 0;
      this._lastSpawn = 0;
      this._avg = 0;
      this._lastLane = -1;
      this._resetAudioState();
      this._lastFrameAt = 0;
      this._refreshTheme();
      this.root.hidden = false;
      requestAnimationFrame(() => this.root.classList.add('is-on'));
      this.stage.classList.add('is-rhythm');
      if (MU.lyricsView && MU.lyricsView.root) MU.lyricsView.root.classList.add('is-rhythm');
      if (this.btn) { this.btn.classList.add('is-on'); this.btn.title = '退出节奏'; }
      this._clearTimer();
      this._resize();
      this._startLoop();
      this._loadGrid();
    }

    exit() {
      if (!this.active) return;
      this.active = false;
      this.root.classList.remove('is-on');
      this.root.hidden = true;
      this.stage.classList.remove('is-rhythm');
      if (MU.lyricsView && MU.lyricsView.root) MU.lyricsView.root.classList.remove('is-rhythm');
      if (this.btn) { this.btn.classList.remove('is-on'); this.btn.title = '节奏画面'; }
      this._stopLoop();
      this._gridToken++;
      if (MU.beatGrid) MU.beatGrid.cancel();
      this._grid = null;
      this.notes = [];
      this.ripples = [];
      this._lastTime = 0;
    }

    _syncLoop() {
      if (!this.active) return;
      if (MU.player && MU.player.playing) this._startLoop();
      else this._stopLoop();
    }

    _startLoop() {
      if (this._raf) return;
      const tick = (ts) => {
        if (!this.active) { this._raf = 0; return; }
        this._frame(ts);
        this._raf = requestAnimationFrame(tick);
      };
      this._raf = requestAnimationFrame(tick);
    }

    _stopLoop() {
      if (this._raf) cancelAnimationFrame(this._raf);
      this._raf = 0;
    }

    _resize() {
      if (!this.canvas || !this.stage) return;
      const r = this.stage.getBoundingClientRect();
      this._w = Math.max(1, Math.round(r.width));
      this._h = Math.max(1, Math.round(r.height));
      this._dpr = Math.min(2, window.devicePixelRatio || 1);
      this.canvas.width = Math.round(this._w * this._dpr);
      this.canvas.height = Math.round(this._h * this._dpr);
      this.canvas.style.width = this._w + 'px';
      this.canvas.style.height = this._h + 'px';
      if (this.g) this.g.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
      this._draw(0);
    }

    /* 音符在进度 p 处的中心/宽高（透视插值） */
    _project(lane, p) {
      const W = this._w;
      const topW = TOP_W_RATIO * W;
      const laneTopW = topW / LANES;
      const topLeft = (W - topW) / 2;
      const xTop = topLeft + lane * laneTopW + laneTopW / 2;
      const laneBotW = W / LANES;
      const xBot = lane * laneBotW + laneBotW / 2;
      const y = JUDGE_Y * this._h * p;
      return {
        x: xTop + (xBot - xTop) * p,
        y,
        w: (laneTopW + (laneBotW - laneTopW) * p) * 0.88,
        h: 7 + 6 * p,
      };
    }

    /* 轨道边界线（k = 0..LANES）在顶部与底部的 x 坐标 */
    _laneEdge(k) {
      const W = this._w;
      const topW = TOP_W_RATIO * W;
      return {
        xTop: (W - topW) / 2 + k * (topW / LANES),
        xBot: k * (W / LANES),
      };
    }

    _lanePath(g, lane) {
      const L = this._laneEdge(lane);
      const R = this._laneEdge(lane + 1);
      g.beginPath();
      g.moveTo(L.xTop, 0);
      g.lineTo(R.xTop, 0);
      g.lineTo(R.xBot, JUDGE_Y * this._h);
      g.lineTo(L.xBot, JUDGE_Y * this._h);
      g.closePath();
    }

    _refreshTheme() {
      const cs = getComputedStyle(document.documentElement);
      this._c1 = (cs.getPropertyValue('--accent') || '').trim() || '#f4f4f5';
      this._c2 = (cs.getPropertyValue('--accent-3') || '').trim() || '#737373';
      this._trailSprites = {};
    }

    /* 预渲染拖尾贴图：纵向渐隐 + 横向柔边，避免逐帧模糊出现条纹 */
    _trailSprite(c) {
      if (!this._trailSprites) this._trailSprites = {};
      if (this._trailSprites[c]) return this._trailSprites[c];
      const w = 64;
      const h = 256;
      const cv = document.createElement('canvas');
      cv.width = w;
      cv.height = h;
      const g2 = cv.getContext('2d');
      if (!g2) return null;
      const vg = g2.createLinearGradient(0, 0, 0, h);
      vg.addColorStop(0, hexA(c, 0));
      vg.addColorStop(0.42, hexA(c, 0.16));
      vg.addColorStop(0.78, hexA(c, 0.5));
      vg.addColorStop(1, hexA(c, 0.9));
      g2.fillStyle = vg;
      g2.fillRect(0, 0, w, h);
      const hg = g2.createLinearGradient(0, 0, w, 0);
      hg.addColorStop(0, 'rgba(255,255,255,0)');
      hg.addColorStop(0.16, 'rgba(255,255,255,0.65)');
      hg.addColorStop(0.5, 'rgba(255,255,255,1)');
      hg.addColorStop(0.84, 'rgba(255,255,255,0.65)');
      hg.addColorStop(1, 'rgba(255,255,255,0)');
      g2.globalCompositeOperation = 'destination-in';
      g2.fillStyle = hg;
      g2.fillRect(0, 0, w, h);
      this._trailSprites[c] = cv;
      return cv;
    }

    /* 背景保持完全透明，只画跑道、音符与落点光，虚化的封面从下面透上来 */
    _draw(now) {
      const g = this.g;
      if (!g) return;
      const W = this._w, H = this._h;
      const judgeY = JUDGE_Y * H;
      g.clearRect(0, 0, W, H);
      // 重音/高潮时画面轻微震动
      const shake = (this._shakeAt && !(MU.state && MU.state.reduceMotion))
        ? Math.min(1, Math.max(0, 1 - (now - this._shakeAt) / 0.24))
        : 0;
      if (shake > 0) {
        g.save();
        const amp = (this._shakeAmp || 3) * shake;
        g.translate((Math.random() * 2 - 1) * amp, (Math.random() * 2 - 1) * amp);
      }

      // 跑道整体的一层主题色氛围光：顶部淡、底部在判定线前聚一点
      const glow = g.createLinearGradient(0, 0, 0, judgeY);
      glow.addColorStop(0, hexA(this._c1, 0.10));
      glow.addColorStop(0.5, hexA(this._c1, 0.015));
      glow.addColorStop(0.86, hexA(this._c1, 0.03));
      glow.addColorStop(1, hexA(this._c2, 0.09));
      g.fillStyle = glow;
      g.fillRect(0, 0, W, judgeY);

      // 轨道面：靠近判定线逐渐亮一点，仍然是半透明的玻璃跑道
      for (let lane = 0; lane < LANES; lane++) {
        const tint = lane % 2 === 0 ? this._c1 : this._c2;
        const lg = g.createLinearGradient(0, 0, 0, judgeY);
        lg.addColorStop(0, hexA(tint, 0.012));
        lg.addColorStop(0.62, hexA(tint, 0.035));
        lg.addColorStop(1, hexA(tint, 0.11));
        this._lanePath(g, lane);
        g.fillStyle = lg;
        g.fill();
        // 中段一条很淡的竖向高光，让轨道看起来是「面」而不是线
        const sheet = g.createLinearGradient(0, judgeY * 0.42, 0, judgeY);
        sheet.addColorStop(0, hexA('#ffffff', 0));
        sheet.addColorStop(1, hexA('#ffffff', 0.045));
        this._lanePath(g, lane);
        g.fillStyle = sheet;
        g.fill();
      }

      // 车道分隔线：不画顶边，避免出现「相框」
      g.save();
      g.lineWidth = 1;
      for (let k = 1; k < LANES; k++) {
        const e = this._laneEdge(k);
        const sep = g.createLinearGradient(0, 0, 0, judgeY);
        sep.addColorStop(0, hexA('#ffffff', 0));
        sep.addColorStop(0.25, hexA('#ffffff', 0.06));
        sep.addColorStop(1, hexA('#ffffff', 0.14));
        g.strokeStyle = sep;
        g.beginPath();
        g.moveTo(e.xTop, 0);
        g.lineTo(e.xBot, judgeY);
        g.stroke();
      }
      // 外侧边：主题色描边，往下更亮
      for (let i = 0; i < 2; i++) {
        const k = i === 0 ? 0 : LANES;
        const e = this._laneEdge(k);
        const edge = g.createLinearGradient(0, 0, 0, judgeY);
        edge.addColorStop(0, hexA(this._c1, 0));
        edge.addColorStop(0.35, hexA(this._c1, 0.16));
        edge.addColorStop(1, hexA(this._c1, 0.5));
        g.strokeStyle = edge;
        g.lineWidth = 1.6;
        g.beginPath();
        g.moveTo(e.xTop, 0);
        g.lineTo(e.xBot, judgeY);
        g.stroke();
      }
      g.restore();

      this._drawRipples(g, now);
      this._drawNotes(g, now);
      this._drawJudge(g, now);
      if (shake > 0) g.restore();
    }

    _drawNotes(g, now) {
      const keep = [];
      for (const n of this.notes) {
        const p = (now - n.t0) / (n.travel || TRAVEL_MS / 1000);
        if (p >= 1) {
          const lv = n.level || (n.strong ? 2 : 1);
          this.ripples.push({ lane: n.lane, at: now, strong: lv >= 2, level: lv });
          this._beatAt = now;   // 落线即拍点：判定线跟着音乐呼吸
          if (lv >= 2) this._strongAt = now;
          if (lv >= 3) {
            if (now - (this._climaxAt || 0) > 0.3) {
              this._climaxAt = now;
              this._shakeAt = now;
              this._shakeAmp = 5;
              this._flash(3);
              this._tick(3);
            }
          } else if (lv === 2 && now - (this._tickAt || 0) > 0.1) {
            this._tickAt = now;
            this._shakeAt = now;
            this._shakeAmp = 2.5;
            this._flash(2);
            this._tick(2);
          }
          continue;
        }
        if (p < 0) { keep.push(n); continue; }
        const q = this._project(n.lane, p);
        const fadeIn = Math.min(1, Math.max(0, (now - (n.born || n.t0)) / 0.16));
        const alpha = fadeIn * (p > 0.95 ? (1 - p) / 0.05 : 1);
        const c = n.lane % 2 === 0 ? this._c1 : this._c2;
        const x = q.x - q.w / 2;
        const y = q.y - q.h;
        g.save();
        g.globalAlpha = Math.max(0, Math.min(1, alpha));

        // 拖尾：预渲染的竖直残影贴图，横向盖满胶囊、纵向平滑渐隐
        const tailH = 110 + 90 * p;
        const ty = y + q.h / 2;
        const sprite = this._trailSprite(c);
        if (sprite) {
          g.save();
          g.globalCompositeOperation = 'lighter';
          g.drawImage(sprite, q.x - q.w * 0.47, ty - tailH, q.w * 0.94, tailH + q.h * 0.45);
          g.globalAlpha = 0.35;
          g.drawImage(sprite, q.x - q.w * 0.2, ty - tailH * 0.74, q.w * 0.4, tailH * 0.74 + q.h * 0.35);
          g.restore();
        }

        // 胶囊本体：主体用主题色，顶部一条玻璃高光
        const body = g.createLinearGradient(0, y, 0, y + q.h);
        body.addColorStop(0, hexA(c, 1));
        body.addColorStop(0.55, hexA(c, 0.9));
        body.addColorStop(1, hexA(c, 0.62));
        g.fillStyle = body;
        g.shadowColor = hexA(c, 0.85);
        g.shadowBlur = 16;
        roundPath(g, x, y, q.w, q.h, q.h / 2);
        g.fill();
        g.shadowBlur = 0;
        g.fillStyle = hexA('#ffffff', 0.34);
        g.fillRect(x + q.w * 0.12, y + 1.1, q.w * 0.76, 1);
        g.strokeStyle = hexA('#ffffff', 0.26);
        g.lineWidth = 1;
        g.stroke();
        g.restore();
        keep.push(n);
      }
      this.notes = keep;
    }

    /* 音符落到判定线：按普通/重音/高潮三档给不同强度的反馈 */
    _drawRipples(g, now) {
      if (!this.ripples.length) return;
      const keep = [];
      for (const r of this.ripples) {
        const t = (now - r.at) / 0.55;
        if (t < 0 || t >= 1) continue;
        const lv = r.level || (r.strong ? 2 : 1);
        const k = lv === 3 ? 1.28 : lv === 2 ? 1.12 : 1;
        const q = this._project(r.lane, 1);
        const c = r.lane % 2 === 0 ? this._c1 : this._c2;
        // 轨道内的竖向闪光：沿轨道梯形铺开，命中瞬间最亮
        const flash = Math.max(0, 1 - t / 0.45);
        if (flash > 0) {
          const h = this._h * 0.2 * (0.6 + 0.4 * flash) * k;
          const yTop = q.y - h;
          const judgeY = JUDGE_Y * this._h;
          const L = this._laneEdge(r.lane);
          const R = this._laneEdge(r.lane + 1);
          const xAt = (e, yy) => e.xTop + (e.xBot - e.xTop) * (yy / judgeY);
          const vg = g.createLinearGradient(0, yTop, 0, q.y);
          vg.addColorStop(0, hexA(c, 0));
          vg.addColorStop(0.65, hexA(c, 0.16 * flash * k));
          vg.addColorStop(1, hexA(c, 0.62 * flash * k));
          g.fillStyle = vg;
          g.save();
          g.globalCompositeOperation = 'lighter';
          g.beginPath();
          g.moveTo(xAt(L, yTop), yTop);
          g.lineTo(xAt(R, yTop), yTop);
          g.lineTo(R.xBot, q.y);
          g.lineTo(L.xBot, q.y);
          g.closePath();
          g.fill();
          g.restore();
        }
        // 沿判定线扩散的光环：档位越高环越多越大
        const rings = lv === 3 ? 3 : lv === 2 ? 2 : 1;
        for (let i = 0; i < rings; i++) {
          const ti = t - i * 0.1;
          if (ti <= 0) continue;
          g.save();
          g.globalCompositeOperation = 'lighter';
          g.globalAlpha = (1 - ti) * (i === 0 ? 0.95 : 0.5);
          g.strokeStyle = hexA(c, 0.95);
          g.lineWidth = i === 0 ? 2.5 : 1.6;
          g.shadowColor = hexA(c, 1);
          g.shadowBlur = i === 0 ? 34 : 22;
          g.beginPath();
          g.ellipse(q.x, q.y - 2, q.w * (0.16 + 0.62 * ti) * k, (4 + 15 * ti) * k, 0, 0, Math.PI * 2);
          g.stroke();
          g.restore();
        }
        // 中心的一点白光，高潮时更大更亮
        g.save();
        g.globalCompositeOperation = 'lighter';
        g.globalAlpha = Math.max(0, 1 - t / 0.5) * (lv === 3 ? 1 : 0.85);
        g.fillStyle = hexA('#ffffff', 0.55);
        g.shadowColor = hexA(c, 1);
        g.shadowBlur = lv === 3 ? 30 : 22;
        g.beginPath();
        g.ellipse(q.x, q.y - 2, q.w * 0.14 * k, 4.5 * k, 0, 0, Math.PI * 2);
        g.fill();
        g.restore();
        keep.push(r);
      }
      this.ripples = keep;
    }

    _drawJudge(g, now) {
      const W = this._w;
      const y = JUDGE_Y * this._h;
      const x0 = W * 0.04;
      const x1 = W * 0.96;
      // 每次音符落线给判定线一下明显的呼吸，跟鼓点同步
      const pulse = this._beatAt ? Math.min(1, Math.max(0, 1 - (now - this._beatAt) / 0.32)) : 0;
      const strongPulse = this._strongAt ? Math.min(1, Math.max(0, 1 - (now - this._strongAt) / 0.26)) : 0;
      const climaxPulse = this._climaxAt ? Math.min(1, Math.max(0, 1 - (now - this._climaxAt) / 0.42)) : 0;
      // 判定线上方的柔光带
      const band = g.createLinearGradient(0, y - 40, 0, y);
      band.addColorStop(0, hexA(this._c1, 0));
      band.addColorStop(1, hexA(this._c1, 0.09 + 0.16 * pulse + 0.1 * strongPulse + 0.18 * climaxPulse));
      g.fillStyle = band;
      g.fillRect(x0, y - 40, x1 - x0, 40);
      // 主线
      const grad = g.createLinearGradient(x0, 0, x1, 0);
      grad.addColorStop(0, hexA(this._c1, 0));
      grad.addColorStop(0.5, hexA(this._c1, 0.78 + 0.22 * pulse));
      grad.addColorStop(1, hexA(this._c1, 0));
      g.save();
      g.fillStyle = grad;
      g.fillRect(x0, y - 1.75, x1 - x0, 3.5);
      g.globalAlpha = 0.4 + 0.5 * pulse + 0.3 * climaxPulse;
      g.shadowColor = hexA(this._c1, 1);
      g.shadowBlur = 18 + 26 * pulse + 20 * climaxPulse;
      g.fillRect(x0, y - 1.75, x1 - x0, 3.5);
      g.restore();
      // 一条白芯，让判定线在亮背景上也不会糊掉
      g.fillStyle = hexA('#ffffff', 0.3 + 0.3 * pulse + 0.25 * climaxPulse);
      g.fillRect(x0 + 12, y - 0.5, x1 - x0 - 24, 1);
      // 重拍/高潮：整条判定线闪一下
      const lineFlash = 0.42 * strongPulse + 0.25 * climaxPulse;
      if (lineFlash > 0) {
        g.save();
        g.globalAlpha = lineFlash;
        g.fillStyle = hexA('#ffffff', 0.9);
        g.shadowColor = hexA(this._c1, 1);
        g.shadowBlur = 22;
        g.fillRect(x0, y - 2, x1 - x0, 4);
        g.restore();
      }
      // 线下余晖，把判定线锚在舞台底部
      const under = g.createLinearGradient(0, y, 0, y + 28);
      under.addColorStop(0, hexA(this._c1, 0.12 + 0.16 * pulse + 0.12 * climaxPulse));
      under.addColorStop(1, hexA(this._c1, 0));
      g.fillStyle = under;
      g.fillRect(0, y, W, 28);
    }

    /* 全屏反馈：重音/高潮时整窗一层主题色光晕 */
    _flash(level) {
      if (MU.state && MU.state.reduceMotion) return;
      const el = this._flashEl;
      if (!el) return;
      el.style.setProperty('--rhythm-flash-color', this._c1);
      el.style.setProperty('--rhythm-flash-a', level >= 3 ? '0.3' : '0.15');
      el.classList.remove('is-hit');
      void el.offsetWidth;
      el.classList.add('is-hit');
    }

    /* 轻量踩点音效：高通噪声短促一击，音量很低，跟随静音 */
    _tick(level) {
      const P = MU.player;
      if (!P || !P.ctx || P.ctx.state !== 'running' || P.muted || !(P.volume > 0)) return;
      try {
        const ctx = P.ctx;
        if (!this._sfxBuf) {
          const len = Math.max(1, Math.floor(ctx.sampleRate * 0.045));
          const buf = ctx.createBuffer(1, len, ctx.sampleRate);
          const d = buf.getChannelData(0);
          for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 4);
          this._sfxBuf = buf;
        }
        const src = ctx.createBufferSource();
        src.buffer = this._sfxBuf;
        const hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.value = level >= 3 ? 5200 : 4200;
        const gain = ctx.createGain();
        gain.gain.value = (level >= 3 ? 0.05 : 0.028) * Math.min(1, P.volume);
        src.connect(hp);
        hp.connect(gain);
        gain.connect(ctx.destination);
        src.start();
      } catch {}
    }

    /* 注入一帧频谱（0-255）。now 单位为秒，与 audio.currentTime 对齐 */
    _feedLevels(levels, now) {
      if (this._paused) return;
      let sum = 0;
      for (let i = 1; i <= 6; i++) sum += levels[i] || 0;
      const e = sum / 6 / 255;
      this._avg = this._avg * 0.92 + e * 0.08;
      const peak = e > Math.max(0.10, this._avg * 1.35);
      if (peak && now - this._lastSpawn >= SPAWN_GAP / 1000 && this.notes.length < MAX_NOTES) {
        this._spawn(now, e > this._avg * 2.2);
        this._lastSpawn = now;
      }
    }

    _spawn(t0, strong, born, travel, level) {
      this.notes.push({
        lane: this._pickLane(strong),
        t0,
        born: born || t0,
        travel: travel || this._travelSec(),
        strong: !!strong,
        level: level || (strong ? 2 : 1),
      });
    }

    _spawnLane(t0, lane, travel, level) {
      this.notes.push({ lane, t0, born: t0, travel, strong: level >= 2, level });
    }

    /* 飞行时间凑成节拍周期的整数倍：音符落线的那一刻也正好踩在拍上 */
    _travelSec() {
      const base = TRAVEL_MS / 1000;
      const p = this._period;
      if (!p) return base;
      const k = Math.max(1, Math.round(base / p));
      return Math.min(2.0, Math.max(0.65, k * p));
    }

    _pickLane(strong) {
      const base = (this._lastLane + 1) % LANES;
      const lane = strong ? (base % 2 === 0 ? 0 : 3) : base;
      this._lastLane = lane;
      return lane;
    }

    /* t0 是音符在时间轴上的起点（可能是预测拍的 spawn 时刻，略早于 now） */
    _emit(t0, strong, fromOnset) {
      if (this._paused) return;
      if (this.notes.length >= MAX_NOTES) return;
      const now = this._now || t0;
      if (now - this._lastSpawn < (fromOnset ? ONSET_GAP : 0.09)) return;
      this._spawn(t0, strong, now);
      this._lastSpawn = now;
    }

    /* ---------- 离线节拍网格 ---------- */
    _loadGrid() {
      const track = this.track || (MU.player && MU.player.current);
      if (!track || !MU.beatGrid) return;
      const token = ++this._gridToken;
      const alive = () => this.active && token === this._gridToken;
      this._grid = null;
      MU.beatGrid
        .get(track)
        .then((cached) => {
          if (!alive()) return;
          if (cached) {
            this._applyGrid(cached);
            return;
          }
          // 没有缓存就异步分析；期间实时引擎先顶着
          MU.beatGrid.analyze(track).then((grid) => {
            if (alive() && grid) this._applyGrid(grid);
          });
        })
        .catch(() => {});
    }

    _applyGrid(grid) {
      if (!grid || !Array.isArray(grid.beats) || grid.beats.length < 4) return;
      this._grid = grid;
      this._period = grid.bpm ? 60 / grid.bpm : 0;
      this._nextBeat = 0;
      const audio = MU.player && MU.player.audio;
      const now = (audio && audio.currentTime) || 0;
      this._gridCursor = this._gridCursorAt(now);
      this._beatCount = this._gridCursor % 8;
    }

    _gridCursorAt(t) {
      const beats = (this._grid && this._grid.beats) || [];
      let lo = 0;
      let hi = beats.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (beats[mid] < t) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    }

    /* 按真实拍点生成：只处理落在「飞行时间」窗口内的拍，错过的直接跳过 */
    _scheduleGrid(now) {
      const beats = this._grid && this._grid.beats;
      if (!beats || !beats.length) return;
      const base = this._travelSec();
      let guard = 0;
      while (this._gridCursor < beats.length && guard++ < 8) {
        const t = beats[this._gridCursor];
        if (t < now - 0.08) { this._gridCursor++; continue; }
        if (t - now > base) break;
        if (t - now < 0.14) { this._gridCursor++; continue; }
        if (this.notes.length + 4 > MAX_NOTES) break;
        const travel = t - now;
        this._beatCount = (this._beatCount + 1) % 8;
        const level = this._beatCount === 0 ? 3 : this._beatCount % 4 === 0 ? 2 : 1;
        if (level === 3) {
          for (let lane = 0; lane < LANES; lane++) this._spawnLane(now, lane, travel, 3);
        } else if (level === 2) {
          this._spawnLane(now, 0, travel, 2);
          this._spawnLane(now, LANES - 1, travel, 2);
        } else {
          this._spawn(now, false, now, travel, 1);
        }
        this._lastSpawn = now;
        this._gridCursor++;
      }
    }

    /* 真实播放：用短时能量的相对抬升做鼓点检测，阈值跟着歌曲自身响度走，
       安静的歌也能踩上点；再从连续重音里估出速度，空拍按网格补音符 */
    _feedSpectrum(rms, now) {
      if (this._paused) return;
      const spec = this._spec;
      const n = spec ? spec.length : 0;
      const dt = this._lastAudioAt ? Math.min(0.1, Math.max(0.001, now - this._lastAudioAt)) : 1 / 60;
      this._lastAudioAt = now;
      const aRms = 1 - Math.exp(-dt / 0.18);
      this._rmsAvg = this._rmsAvg ? this._rmsAvg + (rms - this._rmsAvg) * aRms : rms;
      const audible = rms > Math.max(MIN_RMS, this._rmsAvg * 0.6);
      let flux = 0;
      let low = 0;
      if (n) {
        if (!this._prevSpec || this._prevSpec.length !== n) this._prevSpec = new Uint8Array(n);
        const hi = Math.min(n, 150);
        for (let i = 1; i < hi; i++) {
          const v = spec[i];
          const d = v - this._prevSpec[i];
          if (d > 0) flux += d;
          this._prevSpec[i] = v;
          if (i <= 12) low += v;
        }
        flux /= (hi - 1);
        low = low / 12 / 255;
      }
      this._flux = flux;
      if (this._fluxAvg) this._fluxAvg += (flux - this._fluxAvg) * (1 - Math.exp(-dt / 0.5));
      else this._fluxAvg = flux;

      // 有离线网格就以网格为准；实时检测只负责首段过渡和失败兜底
      if (this._grid) {
        this._scheduleGrid(now);
        return;
      }

      const rise = rms - this._rmsAvg;
      const gate = Math.max(0.0035, this._rmsAvg * 0.22);

      // 1) 全频重音：锁速前用来即时出音符；锁速后交给预测拍
      if (rise > gate && rms > 0.010 && !this._period) {
        const strong = rise > gate * 2 || low > 0.45 || flux > this._fluxAvg * 1.8;
        this._emit(now, strong, true);
      }

      // 2) 低频重音（底鼓/贝斯）才是真正的拍点：用它估速和对拍
      const lowGate = Math.max(0.02, this._lowAvg * 0.12);
      const lowRise = low - this._lowAvg;
      if (this._lowAvg) this._lowAvg += lowRise * (1 - Math.exp(-dt / 0.22));
      else this._lowAvg = low;
      if (lowRise > lowGate && low > 0.05) {
        if (!this._period) this._emit(now, lowRise > lowGate * 2, true);
        this._trackBeat(now);
      }

      // 3) 锁速后按预测拍生成：赶不上就从顶部加速落下，绝不在半路或尽头凭空出现
      if (this._period) {
        if (!this._nextBeat) this._nextBeat = now + this._period;
        const base = this._travelSec();
        let guard = 0;
        while (this._nextBeat - now <= base && guard++ < 6) {
          const remain = this._nextBeat - now;
          if (remain >= 0.35 && this.notes.length + 4 <= MAX_NOTES) {
            const travel = Math.min(base, remain);
            this._beatCount = (this._beatCount + 1) % 8;
            const level = this._beatCount === 0 ? 3 : this._beatCount % 4 === 0 ? 2 : 1;
            if (level === 3) {
              for (let lane = 0; lane < LANES; lane++) this._spawnLane(now, lane, travel, 3);
            } else if (level === 2) {
              this._spawnLane(now, 0, travel, 2);
              this._spawnLane(now, LANES - 1, travel, 2);
            } else {
              this._spawn(now, false, now, travel, 1);
            }
            this._lastSpawn = now;
          }
          this._nextBeat += this._period;
        }
      } else if (audible && now - this._lastSpawn > 1.1) {
        // 4) 完全听不出鼓点的段落：慢脉冲兜底，避免长时间空屏
        this._emit(now, false, false);
      }
    }

    _trackBeat(now) {
      const arr = this._onsets;
      const last = arr.length ? arr[arr.length - 1] : 0;
      if (last && now - last < 0.2) return;    // 同一次重音，不重复记
      arr.push(now);
      if (arr.length > 24) arr.shift();
      this._fitTempo(now);
    }

    /* 周期直方图：对最近的重音做相位集中度搜索，取最占优的拍网格。
       单个重音可能落在切分/人声上，但整体相位最集中的周期就是拍 */
    _fitTempo(now) {
      const times = this._onsets;
      if (times.length < 7) return;
      let bestP = 0;
      let bestR = 0;
      for (let p = 0.3; p <= 1.05; p += 0.0025) {
        let sx = 0;
        let sy = 0;
        for (let i = 0; i < times.length; i++) {
          const ph = times[i] * (Math.PI * 2 / p);
          sx += Math.cos(ph);
          sy += Math.sin(ph);
        }
        const r = Math.sqrt(sx * sx + sy * sy) / times.length;
        if (r > bestR) { bestR = r; bestP = p; }
      }
      const prevR = this._tempoR || 0;
      this._tempoR = bestR;
      if (!bestP || bestR < 0.6) return;
      // 圆形均值给出网格相位
      let sx = 0;
      let sy = 0;
      for (let i = 0; i < times.length; i++) {
        const ph = times[i] * (Math.PI * 2 / bestP);
        sx += Math.cos(ph);
        sy += Math.sin(ph);
      }
      let phase = (Math.atan2(sy, sx) / (Math.PI * 2)) * bestP;
      if (phase < 0) phase += bestP;
      if (!this._period) {
        this._period = bestP;
        const k = Math.ceil((now - phase) / bestP);
        this._nextBeat = phase + k * bestP;
        return;
      }
      // 早期样本少可能锁错拍：等样本够了、集中度明显更高时纠正一次
      if (times.length >= 12 && bestR >= 0.65 && bestR > prevR + 0.08
        && Math.abs(bestP - this._period) > this._period * 0.08) {
        this._period = bestP;
        const k = Math.ceil((now - phase) / bestP);
        this._nextBeat = phase + k * bestP;
        return;
      }
      // 其余时候只让周期慢慢收敛，不再重排网格，避免把在飞音符甩离拍点
      const maxDelta = this._period * 0.015;
      this._period += Math.max(-maxDelta, Math.min(maxDelta, bestP - this._period));
    }

    _frame(ts) {
      if (!this.active) return;
      // 高刷屏上不必跑满 165Hz，60fps 足够，也省电
      if (ts && this._lastFrameAt && ts - this._lastFrameAt < 15) return;
      this._lastFrameAt = ts || 0;
      const audio = MU.player && MU.player.audio;
      const now = (audio && audio.currentTime) || 0;
      if (this._lastTime && Math.abs(now - this._lastTime) > 0.8) {
        // 拖动进度：这一帧只清空，不生成新音符，避免旧位置残留
        this.notes = [];
        this.ripples = [];
        this._prevSpec = null;
        this._lastSpawn = 0;
        this._nextBeat = 0;
        this._lastAudioAt = 0;
        if (this._grid) {
          this._gridCursor = this._gridCursorAt(now);
          this._beatCount = this._gridCursor % 8;
        }
        this._lastTime = now;
        this._draw(now);
        return;
      }
      this._lastTime = now;
      this._now = now;
      if (MU.player && MU.player.playing) {
        const an = MU.player.analyser;
        if (an) {
          const bins = an.frequencyBinCount;
          if (!this._spec || this._spec.length !== bins) this._spec = new Uint8Array(bins);
          an.getByteFrequencyData(this._spec);
          const size = an.fftSize;
          if (!this._timeBuf || this._timeBuf.length !== size) this._timeBuf = new Uint8Array(size);
          an.getByteTimeDomainData(this._timeBuf);
          let sum = 0;
          for (let i = 0; i < size; i += 2) {
            const v = (this._timeBuf[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.sqrt(sum / (size / 2));
          this._prevRms = rms;
          this._feedSpectrum(rms, now);
        } else if (!this._fallbackAt || now - this._fallbackAt > 0.32) {
          this._fallbackAt = now;
          this._spawn(now, false);
        }
      }
      this._draw(now);
    }
  }

  MU.RhythmView = RhythmView;
  MU.rhythm = new RhythmView();
})();
