/* ============================================================
   wave.js — 波形进度条
   真波形：fetch 整段音频 → decodeAudioData → 分桶 RMS
   音频走 media:// 自定义协议，主进程代理远端流；渲染层要能 fetch
   还需要 CSP 的 connect-src 放行 media:（index.html 已加）。
   解不出来就退回「有段落感」的合成波形，拖动和进度一样可用。
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;

  const BAR_STEP = 5.4;    // 柱宽 1.8 + 间隙 3.6，柱子之间必须留得出来
  const BAR_W = 1.8;
  const BAR_MIN_H = 2;
  const MAX_CACHE = 16;
  const SEEK_THROTTLE = 90;
  const MAX_BYTES = 48 * 1024 * 1024;

  const cache = new Map();

  /* ---------------- 合成波形（没有真数据时的兜底） ---------------- */

  function seedOf(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function rng(seed) {
    let s = seed || 1;
    return () => {
      s ^= s << 13; s >>>= 0;
      s ^= s >> 17;
      s ^= s << 5; s >>>= 0;
      return s / 4294967296;
    };
  }

  function synthetic(key, n) {
    const r = rng(seedOf(String(key || 'muonium')));
    const out = new Array(n);
    let level = 0.3;
    for (let i = 0; i < n; i++) {
      const t = i / n;
      // 前奏轻、主歌起伏、副歌抬高，让它看起来像一首歌而不是噪声
      const env =
        0.42 +
        0.30 * Math.sin(Math.PI * Math.min(1, t * 1.08)) +
        (t > 0.26 && t < 0.5 ? 0.14 : 0) +
        (t > 0.56 && t < 0.84 ? 0.2 : 0);
      level += (r() - 0.5) * 0.36;
      level = Math.max(0.06, Math.min(1, level * 0.84 + 0.13));
      out[i] = Math.max(0.04, Math.min(1, level * env * 1.42));
    }
    return out;
  }

  /* ---------------- 真波形 ---------------- */

  function peaksFrom(buffer, n) {
    const ch0 = buffer.getChannelData(0);
    const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
    const per = Math.max(1, Math.floor(ch0.length / n));
    const stride = Math.max(1, Math.floor(per / 240));
    const out = new Array(n);

    for (let i = 0; i < n; i++) {
      const start = i * per;
      const end = Math.min(ch0.length, start + per);
      let sum = 0;
      let cnt = 0;
      let peak = 0;
      for (let k = start; k < end; k += stride) {
        const a = Math.abs(ch0[k]);
        const b = ch1 ? Math.abs(ch1[k]) : 0;
        sum += a * a + b * b;
        if (a > peak) peak = a;
        if (b > peak) peak = b;
        cnt++;
      }
      const rms = cnt ? Math.sqrt(sum / (cnt * (ch1 ? 2 : 1))) : 0;
      // 只用 RMS 每根柱都差不多高，看起来像一条均匀的带子；
      // 掺一点峰值才有起伏
      out[i] = rms * 0.6 + peak * 0.4;
    }

    // 用 98 分位做归一化：别让某一秒的爆音把所有柱子压扁
    const sorted = out.slice().sort((a, b) => a - b);
    const ref = sorted[Math.floor(n * 0.98)] || sorted[n - 1] || 1;
    for (let i = 0; i < n; i++) out[i] = Math.max(0.03, Math.min(1, out[i] / ref));
    return out;
  }

  let sharedCtx = null;
  function ctx() {
    if (!sharedCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) throw new Error('no AudioContext');
      sharedCtx = new Ctx();
    }
    return sharedCtx;
  }

  // 主题色可能是封面取出来的任意色相，只做明度偏移，避免两根柱子两个色系
  function lighten(color, amount) {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(color).trim());
    if (!m) return color;
    let hex = m[1];
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
    const n = parseInt(hex, 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    const mix = (c) => Math.round(c + (255 - c) * amount);
    return `rgb(${mix(r)}, ${mix(g)}, ${mix(b)})`;
  }

  /* ---------------- 组件 ---------------- */

  /* 柱色 / 播放头色是 draw() 里按 data-theme 现算的（canvas 不跟 CSS 变量走），
     换主题后 CSS 立刻变、波形还停在旧主题的颜色：浅色下留下白柱白线。
     用一个属性观察把活着的实例全部重绘一次。 */
  const liveWaves = new Set();
  if (typeof MutationObserver !== 'undefined' && document.documentElement) {
    new MutationObserver(() => {
      for (const w of liveWaves) {
        try { w.draw(); } catch {}
      }
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  class WaveSeek {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.host = canvas.parentElement;
      this.g = canvas && canvas.getContext ? canvas.getContext('2d') : null;
      this.opts = opts || {};
      this.peaks = [];
      this.source = 'none';
      this.ratio = 0;
      this.duration = 0;
      this.hoverX = -1;
      this.dragging = false;
      this.key = '';
      this.track = null;
      this.w = 0;
      this.h = 0;
      this._lastEmit = 0;
      this._bars = 0;
      this.tip = this.host ? this.host.querySelector('.wave__tip') : null;
      if (!this.g) return;
      liveWaves.add(this);
      this.bind();
      this.resize();
    }

    urlOf(track) {
      if (!track) return '';
      if (track.url) return track.url;
      if (track.playUrl) return track.playUrl;
      if (track.path && window.muonium && window.muonium.mediaUrl) return window.muonium.mediaUrl(track.path);
      return '';
    }

    async setTrack(track) {
      const key = track ? String(track.id || track.url || track.name || '') : '';
      this.duration = (track && track.duration) || this.duration || 0;
      if (key === this.key) return;
      this.key = key;
      this.track = track;
      this.ratio = 0;
      this._bars = 0;

      const cached = cache.get(key);
      if (cached) {
        this.peaks = cached;
        this.source = 'decoded';
        this.draw();
        return;
      }

      // 先给一个能看的波形，解码回来再替换
      this.peaks = synthetic(key, 160);
      this.source = 'synthetic';
      this.draw();
      if (!key) return;
      // 面板被版式藏起来时没必要去下整首歌（display:none 的祖先进来 offsetParent 就是 null）
      if (this.host && this.host.offsetParent === null) return;

      const url = this.urlOf(track);
      if (!url) return;
      try {
        const peaks = await this.decode(url);
        cache.set(key, peaks);
        if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
        if (this.key !== key) return;   // 解码期间切歌了
        this.peaks = peaks;
        this.source = 'decoded';
        this.draw();
        if (this.opts.onPeaks) this.opts.onPeaks(this);
      } catch (err) {
        // 解不出来就留着合成波形：进度、拖动、时间都不受影响
        this.source = 'synthetic';
        this.draw();
      }
    }

    async decode(url) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`http ${res.status}`);
      const len = Number(res.headers.get('content-length') || 0);
      if (len > MAX_BYTES) throw new Error('too large');
      const buf = await res.arrayBuffer();
      const audio = await ctx().decodeAudioData(buf);
      const peaks = peaksFrom(audio, 180);
      return peaks;
    }

    /**
     * 打开歌词页/切回经典版式时再试一次真波形。
     * 首次 onTrack 时整个歌词层还是 display:none，只能给合成波形。
     */
    async retryPeaks() {
      const key = this.key;
      if (!key || this.source === 'decoded') return;
      if (this.host && this.host.offsetParent === null) return;
      if (cache.has(key)) {
        this.peaks = cache.get(key);
        this.source = 'decoded';
        this.draw();
        return;
      }
      const url = this.urlOf(this.track);
      if (!url) return;
      try {
        const peaks = await this.decode(url);
        cache.set(key, peaks);
        if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
        if (this.key !== key) return;
        this.peaks = peaks;
        this.source = 'decoded';
        this.draw();
        if (this.opts.onPeaks) this.opts.onPeaks(this);
      } catch {}
    }

    setDuration(sec) {
      const n = Number(sec);
      if (Number.isFinite(n) && n > 0) this.duration = n;
    }

    setProgress(ratio) {
      if (this.dragging) return;
      const n = Math.max(0, Math.min(1, Number(ratio) || 0));
      if (Math.abs(n - this.ratio) < 0.0008) return;
      this.ratio = n;
      this.draw();
    }

    resize() {
      if (!this.g || !this.canvas) return;
      const rect = this.canvas.getBoundingClientRect();
      const dpr = Math.min(3, window.devicePixelRatio || 1);
      this.w = Math.max(40, Math.round(rect.width));
      this.h = Math.max(20, Math.round(rect.height));
      if (this.canvas.width !== Math.round(this.w * dpr)) {
        this.canvas.width = Math.round(this.w * dpr);
        this.canvas.height = Math.round(this.h * dpr);
      }
      this.g.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.draw();
    }

    colors() {
      // 歌词层两种主题共用深色视觉（#lyr 内单独覆盖了一套 token）：
      // 画在歌词页里的波形要从 #lyr 取色，不能读根节点的浅色 accent（黑条画在黑底上）
      const host = this.canvas && this.canvas.closest && this.canvas.closest('#lyr');
      const cs = getComputedStyle(host || document.documentElement);
      const accent = (cs.getPropertyValue('--accent') || '').trim() || '#f4f4f5';
      const accent2 = (cs.getPropertyValue('--accent-2') || '').trim() || '#a3a3a3';
      return { accent, accent2 };
    }

    draw() {
      const g = this.g;
      if (!g || !this.w || !this.h) return;
      const w = this.w;
      const h = this.h;
      g.clearRect(0, 0, w, h);

      const n = Math.max(20, Math.floor(w / BAR_STEP));
      const step = w / n;
      const bw = Math.max(1.5, Math.min(2, step - 3));
      const mid = h / 2;
      // 原来柱高几乎撑满整个画布，看起来是一整块涂抹；压到七成左右
      const cap = Math.round(h * 0.7);
      const { accent } = this.colors();
      // 歌词层两种主题都用深色底，波形要跟着用白色系（桌面 1.6.9 同款修正）；
      // 主界面播放条仍按当前主题取色
      const onDarkLyrics = !!(this.canvas && this.canvas.closest && this.canvas.closest('#lyr'));
      const light = document.documentElement.dataset.theme === 'light' && !onDarkLyrics;
      const dimBar = light ? 'rgba(10, 10, 12, 0.18)' : 'rgba(255, 255, 255, 0.17)';
      const knob = light ? '#121212' : '#ffffff';
      const playedBars = Math.round(this.ratio * n);
      const peaks = this.peaks && this.peaks.length ? this.peaks : synthetic('x', n);

      const fill = g.createLinearGradient(0, mid - cap / 2, 0, mid + cap / 2);
      fill.addColorStop(0, lighten(accent, 0.26));
      fill.addColorStop(0.5, accent);
      fill.addColorStop(1, accent);

      for (let i = 0; i < n; i++) {
        const p = peaks[Math.min(peaks.length - 1, Math.floor((i / n) * peaks.length))];
        // 已经有了峰值对比，别再额外抬高压平起伏
        const amp = Math.max(BAR_MIN_H, cap * Math.pow(p, 1.02));
        const x = i * step + (step - bw) / 2;
        const y = mid - amp / 2;
        g.beginPath();
        if (g.roundRect) g.roundRect(x, y, bw, amp, bw / 2);
        else g.rect(x, y, bw, amp);
        g.fillStyle = i < playedBars ? fill : dimBar;
        g.fill();
      }

      // 悬停指示
      const lineH = cap + 6;
      const lineY = mid - lineH / 2;
      if (this.hoverX >= 0 && !this.dragging) {
        g.fillStyle = light ? 'rgba(10, 10, 12, 0.3)' : 'rgba(255, 255, 255, 0.26)';
        g.fillRect(Math.round(this.hoverX), lineY, 1, lineH);
      }

      // 播放头：一根竖线 + 一颗实心点，位置一眼就能找到
      const px = Math.max(1, Math.min(w - 1, this.ratio * w));
      const glow = g.createRadialGradient(px, mid, 0, px, mid, 9);
      glow.addColorStop(0, light ? 'rgba(10, 10, 12, 0.28)' : 'rgba(255, 255, 255, 0.5)');
      glow.addColorStop(1, 'rgba(255, 255, 255, 0)');
      g.fillStyle = glow;
      g.fillRect(px - 9, mid - 9, 18, 18);

      g.fillStyle = light ? 'rgba(10, 10, 12, 0.75)' : 'rgba(255, 255, 255, 0.92)';
      g.fillRect(px - 1, lineY, 2, lineH);
      g.beginPath();
      g.arc(px, mid, 3.2, 0, Math.PI * 2);
      g.fillStyle = knob;
      g.fill();

      this._bars = n;
      this.canvas.dataset.bars = String(n);
      this.canvas.dataset.ratio = this.ratio.toFixed(3);
      this.canvas.dataset.source = this.source;
      this.canvas.setAttribute('aria-valuenow', String(Math.round(this.ratio * 1000)));
      if (this.duration > 0) {
        this.canvas.setAttribute('aria-valuetext', `${MU.util.fmtTime(this.ratio * this.duration)} / ${MU.util.fmtTime(this.duration)}`);
      }
    }

    showTip(e, ratio) {
      if (!this.tip) return;
      if (!this.duration) {
        this.tip.hidden = true;
        return;
      }
      const rect = this.canvas.getBoundingClientRect();
      const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
      this.tip.hidden = false;
      this.tip.textContent = MU.util.fmtTime(ratio * this.duration);
      this.tip.style.left = `${Math.round((x / rect.width) * 100)}%`;
    }

    seekTo(ratio, commit) {
      const n = Math.max(0, Math.min(1, ratio));
      this.ratio = n;
      this.draw();
      if (commit && this.opts.onSeek) this.opts.onSeek(n);
    }

    bind() {
      const ratioOf = (e) => {
        const rect = this.canvas.getBoundingClientRect();
        if (!rect.width) return 0;
        return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      };

      this.host.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        e.preventDefault();
        this.dragging = true;
        try {
          this.host.setPointerCapture(e.pointerId);
        } catch {}
        this.seekTo(ratioOf(e), true);
        if (this.canvas.focus) this.canvas.focus({ preventScroll: true });
      });

      this.host.addEventListener('pointermove', (e) => {
        const rect = this.canvas.getBoundingClientRect();
        this.hoverX = e.clientX - rect.left;
        const r = ratioOf(e);
        if (this.dragging) {
          this.ratio = r;
          this.draw();
          const now = performance.now();
          if (now - this._lastEmit > SEEK_THROTTLE) {
            this._lastEmit = now;
            if (this.opts.onSeek) this.opts.onSeek(r);
          }
        }
        this.showTip(e, r);
        this.draw();
      });

      const end = (e) => {
        if (!this.dragging) return;
        this.dragging = false;
        this.ratio = ratioOf(e);
        this.draw();
        if (this.opts.onSeek) this.opts.onSeek(this.ratio);
      };
      this.host.addEventListener('pointerup', end);
      this.host.addEventListener('pointercancel', end);
      this.host.addEventListener('pointerleave', () => {
        if (this.dragging) return;
        this.hoverX = -1;
        if (this.tip) this.tip.hidden = true;
        this.draw();
      });

      this.canvas.addEventListener('keydown', (e) => {
        const step = 5;
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const d = (this.duration ? step / this.duration : 0.02) * (e.key === 'ArrowRight' ? 1 : -1);
          this.seekTo(this.ratio + d, true);
        } else if (e.key === 'Home') {
          e.preventDefault();
          this.seekTo(0, true);
        } else if (e.key === 'End') {
          e.preventDefault();
          this.seekTo(1, true);
        }
      });

      if (window.ResizeObserver) {
        new ResizeObserver(() => this.resize()).observe(this.canvas);
      }
    }
  }

  MU.WaveSeek = WaveSeek;
})();
