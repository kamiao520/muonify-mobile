/* ============================================================
   nowplay.js — 独立「正在播放」页（P7-3）+ 手势（P7-5）
   ------------------------------------------------------------
   - 点播放条左侧信息区 / 上滑播放条打开；下滑收起
   - 大封面 + 封面模糊底 + 波形进度（复用 wave.js）
   - 左右滑封面切歌；双击封面收藏；五个大圆钮
   - 队列沿用现有 #queue 抽屉（pb-queue 的 click 走同一入口）
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  let U = null;

  class NowPlay {
    constructor() {
      this.root = null;
      this.isOpen = false;
      this.wave = null;
      this.art = null;
      this._lastTap = 0;
      this._moved = false;
      this._gesture = null;
      this._switching = false;
    }

    init() {
      if (this.root) return;
      U = MU.util;
      const icon = (name) => U.icon(name);

      const closeBtn = U.el('button', { class: 'icon-btn np__x', id: 'np-close', title: '收起', 'aria-label': '收起播放页' }, [icon('chevron-down')]);
      this.eyebrow = U.el('div', { class: 'np__eyebrow', id: 'np-source', text: '正在播放' });
      /* 顶栏右上：竖屏一键切「横屏歌词」页（替换掉原来那个重复的队列键） */
      const rotateBtn = U.el('button', { class: 'icon-btn np__rot', id: 'np-rotate', title: '横屏歌词', 'aria-label': '横屏歌词' }, [icon('rotate')]);
      const top = U.el('header', { class: 'np__top' }, [closeBtn, this.eyebrow, rotateBtn]);

      const cover = U.el('img', { class: 'np__cover', id: 'np-cover', alt: '', draggable: 'false' });
      const fallback = U.el('span', { class: 'np__fallback', 'aria-hidden': 'true' });
      fallback.appendChild(icon('note'));
      this.art = U.el('div', { class: 'np__art', id: 'np-art' }, [cover, fallback]);
      this.artWrap = U.el('div', { class: 'np__art-wrap', id: 'np-art-wrap' }, [this.art]);
      this.coverImg = cover;

      /* 歌名行：歌名 + 喜欢（心从左边那排挪到歌名右边，按大厂播放页的排法） */
      this.titleEl = U.el('div', { class: 'np__title truncate', id: 'np-title', text: '没有正在播放的歌曲' });
      const likeBtn = U.el('button', { class: 'icon-btn np__like', id: 'np-like', title: '喜欢', 'aria-label': '喜欢' }, [icon('heart')]);
      this.likeBtn = likeBtn;
      const titleRow = U.el('div', { class: 'np__titlerow' }, [this.titleEl, likeBtn]);

      /* 歌手行：歌手 / 专辑 + 音质小标签（点一下打开音质菜单，复用播放条那个） */
      this.artistEl = U.el('div', { class: 'np__artist truncate', id: 'np-artist', text: '挑一首开始播放' });
      this.albumEl = U.el('div', { class: 'np__album truncate', id: 'np-album' });
      this.qBtn = U.el('button', { class: 'np__q', id: 'np-quality', type: 'button', title: '音质', hidden: '' });
      const byline = U.el('div', { class: 'np__byline' }, [this.artistEl, this.albumEl]);
      const subRow = U.el('div', { class: 'np__subrow' }, [byline, this.qBtn]);
      const meta = U.el('div', { class: 'np__meta' }, [titleRow, subRow]);

      const canvas = U.el('canvas', { class: 'wave__canvas', id: 'np-wave', role: 'slider', tabindex: '0', 'aria-label': '播放进度' });
      const tip = U.el('span', { class: 'wave__tip num', hidden: '' });
      const waveHost = U.el('div', { class: 'wave np__wave', id: 'np-wave-host' }, [canvas, tip]);
      this.curEl = U.el('span', { class: 'num', id: 'np-cur', text: '0:00' });
      this.durEl = U.el('span', { class: 'num', id: 'np-dur', text: '0:00' });
      const times = U.el('div', { class: 'np__times' }, [this.curEl, this.durEl]);

      const prevBtn = U.el('button', { class: 'icon-btn np__skip', id: 'np-prev', title: '上一首', 'aria-label': '上一首' }, [icon('prev')]);
      const playBtn = U.el(
        'button',
        { class: 'pb-play np__play', id: 'np-play', title: '播放 / 暂停', 'aria-label': '播放或暂停' },
        [U.icon('play', 'ic--play'), U.icon('pause', 'ic--pause')]
      );
      const nextBtn = U.el('button', { class: 'icon-btn np__skip', id: 'np-next', title: '下一首', 'aria-label': '下一首' }, [icon('next')]);

      /* 一排五个键：模式 · 上一首 · 播放 · 下一首 · 队列（左右对称）。
         原来的第二排（模式+队列）和底部说明小字整排删掉 —— 竖屏要瘦。 */
      const modeBtn = U.el('button', { class: 'icon-btn np__mode', id: 'np-mode', title: '播放模式', 'aria-label': '播放模式' }, [icon('sequential')]);
      const queueBtn = U.el('button', { class: 'icon-btn np__queue', id: 'np-queue', title: '播放队列', 'aria-label': '播放队列' }, [icon('queue')]);
      this.modeBtn = modeBtn;
      const controls = U.el('div', { class: 'np__controls' }, [modeBtn, prevBtn, playBtn, nextBtn, queueBtn]);

      this.bg = U.el('div', { class: 'np__bg', id: 'np-bg' });
      const veil = U.el('div', { class: 'np__veil' });

      this.root = U.el(
        'section',
        { class: 'np no-drag', id: 'nowplay', 'aria-hidden': 'true', 'aria-label': '正在播放' },
        [this.bg, veil, top, this.artWrap, meta, waveHost, times, controls]
      );
      document.body.appendChild(this.root);

      if (MU.WaveSeek) {
        try {
          this.wave = new MU.WaveSeek(canvas, { onSeek: (r) => MU.player.seekRatio(r) });
        } catch (e) {
          this.wave = null;
        }
      }

      closeBtn.addEventListener('click', () => this.close());
      playBtn.addEventListener('click', () => MU.player.toggle());
      prevBtn.addEventListener('click', () => MU.player.prev());
      nextBtn.addEventListener('click', () => MU.player.next());
      likeBtn.addEventListener('click', () => this._toggleLike());
      queueBtn.addEventListener('click', () => {
        const q = document.getElementById('pb-queue');
        if (q) q.click();
      });
      modeBtn.addEventListener('click', () => MU.player.cycleMode());
      /* 竖屏一键横屏歌词：把方向偏好设成横屏再开歌词舞台，退出歌词页还回竖屏 */
      rotateBtn.addEventListener('click', () => {
        if (!MU.lyricsView) return;
        MU.lyricsView.setOrient('landscape');
        MU.lyricsView.openStage();
      });
      if (this.qBtn) {
        this.qBtn.addEventListener('click', () => {
          const q = document.getElementById('pb-quality');
          if (q) q.click();
        });
      }

      this._bindGestures();
      this._bindBus();
      this._bindPlaybar();
      this._syncTrack(MU.player && MU.player.current);
      this._syncLike();
      this._syncMode(MU.player && MU.player.mode);
    }

    /* 播放模式图标：形状代表档位，非顺序档用强调色；不放文字，切完 island 会弹中文提示 */
    _syncMode(mode) {
      const all = {
        sequential: { icon: 'sequential', label: '顺序播放' },
        'repeat-all': { icon: 'repeat', label: '列表循环' },
        'repeat-one': { icon: 'repeat-one', label: '单曲循环' },
        shuffle: { icon: 'shuffle', label: '随机播放' },
      };
      const m = all[mode] ? mode : 'sequential';
      const meta = all[m];
      if (!this.modeBtn) return;
      this.modeBtn.replaceChildren(U.icon(meta.icon));
      this.modeBtn.title = '播放模式：' + meta.label;
      this.modeBtn.setAttribute('aria-label', '播放模式：' + meta.label);
      this.modeBtn.classList.toggle('is-on', m !== 'sequential');
      this.modeBtn.dataset.mode = m;
    }

    /* ---------------- data sync ---------------- */
    _bindBus() {
      MU.bus.on('player:track', (t) => this._syncTrack(t));
      MU.bus.on('player:time', ({ current, duration }) => this._syncTime(current, duration));
      MU.bus.on('player:playstate', () => this._syncLike());
      MU.bus.on('library:like', () => this._syncLike());
      MU.bus.on('source:like', () => this._syncLike());
      MU.bus.on('source:likedLoaded', () => this._syncLike());
      // 后台补齐封面后，开着的播放页同步换图
      MU.bus.on('cover:ready', ({ id, url }) => {
        const cur = MU.player && MU.player.current;
        if (!cur || !url || String(cur.id) !== String(id)) return;
        if (this.root) this._applyArt(url);
      });
      MU.bus.on('player:quality', (t) => {
        if (t && MU.player.current && t.id === MU.player.current.id) this._syncTrack(t);
      });
      MU.bus.on('player:mode', (mode) => this._syncMode(mode));
    }

    _sourceLabel(t) {
      // 顶栏只写「正在播放」：来源名太占地方，换源后还会写错（如「正在播放 · 酷狗音乐」其实在放网易云）
      return '正在播放';
    }

    /** 音质小标签：无损 / Hi-Res / 320k / 128k（点它仍能打开音质菜单换档） */
    _syncQuality(t) {
      const b = this.qBtn;
      if (!b) return;
      const q = t && MU.util.qualityOf ? MU.util.qualityOf(t) : null;
      if (!q || !t.isRemote) {
        b.hidden = true;
        return;
      }
      const raw = String(q.text || '');
      let label = raw;
      if (q.kind === 'lossless') label = /hi-?res/i.test(raw) ? 'Hi-Res' : '无损';
      else {
        const m = raw.match(/(\d{2,3})\s*k/i);
        label = m ? m[1] + 'k' : raw.replace(/^[^\d]+/, '');
      }
      b.hidden = false;
      b.textContent = label || '音质';
      b.dataset.kind = q.kind || '';
    }

    _syncTrack(t) {
      if (!this.root) return;
      if (!t) {
        this.titleEl.textContent = '没有正在播放的歌曲';
        this.artistEl.textContent = '挑一首开始播放';
        this.albumEl.textContent = '';
        this.eyebrow.textContent = '正在播放';
        if (this.qBtn) this.qBtn.hidden = true;
        this.coverImg.removeAttribute('src');
        this.art.classList.add('is-empty');
        this.bg.style.backgroundImage = 'none';
        if (this.wave) this.wave.setTrack(null);
        this._syncLike();
        return;
      }
      this.titleEl.textContent = t.title || t.name || '未知歌曲';
      this.artistEl.textContent = t.artist || U.subtitleOf(t) || '未知歌手';
      this.albumEl.textContent = t.album && t.album !== this.titleEl.textContent ? t.album : '';
      this.eyebrow.textContent = this._sourceLabel(t);
      this._syncQuality(t);

      const cover = (MU.sources && MU.sources.coverFor ? MU.sources.coverFor(t) : '') || MU.tags.coverUrl(t);
      const ph = MU.util.artPlaceholder ? MU.util.artPlaceholder(t, 720) : '';
      this.art.classList.remove('is-empty');
      this._applyArt(cover || ph);
      if (!cover && t.isRemote && t.sourceId && MU.sources && MU.sources.ensureCover) {
        MU.sources.ensureCover(t).then((u) => {
          if (!u || !MU.player.current || MU.player.current.id !== t.id) return;
          this._applyArt(u);
        });
      }
      if (this.wave) {
        this.wave.setTrack(t);
        if (t.duration) this.wave.setDuration(t.duration);
        if (this.isOpen) this.wave.retryPeaks();
      }
      this._syncLike();
      this._syncTime();
    }

    _applyArt(url) {
      if (!url) {
        this.coverImg.removeAttribute('src');
        this.art.classList.add('is-empty');
        this.bg.style.backgroundImage = 'none';
        return;
      }
      this.coverImg.onerror = () => {
        this.coverImg.onerror = null;
        const cur = MU.player.current;
        const ph = cur && MU.util.artPlaceholder ? MU.util.artPlaceholder(cur, 720) : '';
        if (ph && this.coverImg.src !== ph) this.coverImg.src = ph;
      };
      this.coverImg.src = url;
      this.art.classList.remove('is-empty');
      this.bg.style.backgroundImage = `url("${url}")`;
    }

    _syncTime(current, duration) {
      if (!this.root) return;
      const p = MU.player;
      const cur = current != null ? current : (p && p.audio ? p.audio.currentTime || 0 : 0);
      const dur = duration != null ? duration : (p && p.audio ? p.audio.duration || 0 : 0);
      if (this.curEl) this.curEl.textContent = U.fmtTime(cur);
      if (this.durEl) this.durEl.textContent = U.fmtTime(dur);
      if (this.wave && dur > 0) {
        this.wave.setDuration(dur);
        this.wave.setProgress(cur / dur);
      }
    }

    _isLiked() {
      const cur = MU.player && MU.player.current;
      if (!cur) return false;
      if (cur.isRemote && cur.sourceId && MU.sources && MU.sources.isLiked) return !!MU.sources.isLiked(cur);
      // 本地收藏表存的是 id；传整对象进去 includes 永远为 false
      return !!(MU.library && MU.library.isLiked && MU.library.isLiked(cur.id));
    }

    _syncLike(liked) {
      if (!this.likeBtn) return;
      const on = liked != null ? !!liked : this._isLiked();
      this.likeBtn.replaceChildren(U.icon(on ? 'heart-fill' : 'heart'));
      this.likeBtn.classList.toggle('is-liked', on);
    }

    _toggleLike() {
      const cur = MU.player && MU.player.current;
      if (!cur) return;
      if (cur.isRemote && cur.sourceId && MU.sources && MU.sources.likeSong) {
        MU.sources.likeSong(cur);
        // 平台侧异步，稍后按状态回刷一次；同时先给个即时反馈
        this._syncLike(!this._isLiked());
        setTimeout(() => this._syncLike(), 900);
        return;
      }
      const liked = MU.library.toggleLike(cur);
      this._syncLike(liked);
    }

    _heartPop() {
      if (!this.art || typeof this.art.animate !== 'function') return;
      try {
        this.art.animate(
          [
            { transform: 'scale(1)' },
            { transform: 'scale(0.955)', offset: 0.35 },
            { transform: 'scale(1)' },
          ],
          { duration: 280, easing: 'cubic-bezier(0.33, 1, 0.68, 1)' }
        );
      } catch (e) {}
    }

    /* ---------------- open / close ---------------- */
    open() {
      if (!this.root) this.init();
      if (this.isOpen) return;
      this.isOpen = true;
      this.root.style.transform = '';
      this.root.classList.add('is-open');
      this.root.setAttribute('aria-hidden', 'false');
      document.body.classList.add('np-open');
      this._resetArt();
      this._syncTrack(MU.player && MU.player.current);
      this._syncTime();
      if (this.wave) {
        try {
          this.wave.resize();
        } catch (e) {}
        this.wave.retryPeaks();
      }
      // 收起后不让底部播放条继续占着无障碍焦点
      const pb = document.getElementById('playbar');
      if (pb) pb.setAttribute('aria-hidden', 'true');
    }

    close() {
      if (!this.isOpen) return;
      this.isOpen = false;
      this.root.classList.remove('is-open');
      this.root.setAttribute('aria-hidden', 'true');
      this.root.style.transform = '';
      document.body.classList.remove('np-open');
      this._resetArt();
      const pb = document.getElementById('playbar');
      if (pb) pb.removeAttribute('aria-hidden');
    }

    toggle() {
      if (this.isOpen) this.close();
      else this.open();
    }

    _resetArt() {
      if (!this.art) return;
      this.art.style.transition = '';
      this.art.style.transform = '';
      this.art.style.opacity = '';
    }

    /* ---------------- gestures ---------------- */
    _bindGestures() {
      const root = this.root;
      const down = (e) => {
        if (!this.isOpen) return;
        if (e.target.closest && e.target.closest('button, canvas, .wave, .np__hint')) return;
        this._gesture = { x: e.clientX, y: e.clientY, t: Date.now(), mode: null };
        this._moved = false;
      };
      const move = (e) => {
        const g = this._gesture;
        if (!g) return;
        const dx = e.clientX - g.x;
        const dy = e.clientY - g.y;
        if (!g.mode) {
          if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
          g.mode = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y';
          this._moved = true;
          this.art.style.transition = 'none';
        }
        if (g.mode === 'y' && dy > 0) {
          root.style.transform = `translateY(${Math.min(dy * 0.85, window.innerHeight)}px)`;
        } else if (g.mode === 'x') {
          this.art.style.transform = `translateX(${dx}px) rotate(${dx * 0.012}deg)`;
          this.art.style.opacity = String(Math.max(0.35, 1 - Math.abs(dx) / 320));
        }
      };
      const up = (e) => {
        const g = this._gesture;
        if (!g) return;
        this._gesture = null;
        const dx = e.clientX - g.x;
        const dy = e.clientY - g.y;
        const dt = Math.max(1, Date.now() - g.t);
        root.style.transform = '';
        if (g.mode === 'y') {
          const dist = Math.max(0, dy);
          if (dist > 88 || (dist > 34 && dist / dt > 0.45)) {
            this.close();
            return;
          }
          this._resetArt();
          return;
        }
        if (g.mode === 'x') {
          if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.1) {
            this._swipeSwitch(dx < 0 ? 'next' : 'prev', dx);
          } else {
            this._resetArt();
          }
        }
      };
      root.addEventListener('pointerdown', down);
      root.addEventListener('pointermove', move);
      root.addEventListener('pointerup', up);
      root.addEventListener('pointercancel', () => {
        this._gesture = null;
        root.style.transform = '';
        this._resetArt();
      });

      // 封面：单击进歌词页，双击收藏（两次轻点间隔 < 320ms；拖动后不触发）
      this.artWrap.addEventListener('click', () => {
        if (!this.isOpen || this._moved) return;
        const now = Date.now();
        if (now - this._lastTap < 320) {
          clearTimeout(this._tapTimer);
          this._lastTap = 0;
          this._toggleLike();
          this._heartPop();
          return;
        }
        this._lastTap = now;
        clearTimeout(this._tapTimer);
        this._tapTimer = setTimeout(() => {
          this._lastTap = 0;
          if (!this.isOpen || this._moved) return;
          /* 第十四轮：不再先 close()。播放页留在歌词层下面（z 38 < 90），
             从横屏歌词返回时直接露出大封面页（与右上角横屏按钮同一返回路径），
             而不是掉回主界面。 */
          if (MU.lyricsView) MU.lyricsView.openStage();
        }, 320);
      });
    }

    _swipeSwitch(dir, dx) {
      if (this._switching) return;
      this._switching = true;
      const out = dx > 0 ? 150 : -150;
      const inFrom = dx > 0 ? -110 : 110;
      let fired = false;
      const done = () => {
        // 动画 onfinish 和兜底定时器都会走到这里，只能切一次歌
        if (fired) return;
        fired = true;
        try {
          if (dir === 'next') MU.player.next();
          else MU.player.prev();
        } catch (e) {}
        this._resetArt();
        try {
          const anim = this.art.animate(
            [
              { transform: `translateX(${inFrom}px)`, opacity: 0 },
              { transform: 'translateX(0)', opacity: 1 },
            ],
            { duration: 260, easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)' }
          );
          anim.onfinish = () => {
            this._switching = false;
          };
          setTimeout(() => {
            this._switching = false;
          }, 340);
        } catch (e) {
          this._switching = false;
        }
      };
      if (typeof this.art.animate === 'function') {
        try {
          const anim = this.art.animate(
            [
              { transform: `translateX(${dx}px)`, opacity: 0.35 },
              { transform: `translateX(${out}px)`, opacity: 0 },
            ],
            { duration: 150, easing: 'cubic-bezier(0.4, 0, 1, 1)' }
          );
          anim.onfinish = done;
          setTimeout(() => {
            done();
          }, 200);
        } catch (e) {
          done();
        }
      } else {
        done();
      }
    }

    /* ---------------- playbar entry ---------------- */
    _bindPlaybar() {
      const pbNow = document.querySelector('.playbar .pb-now');
      if (!pbNow) return;
      const isPhone = () => (U.isPhoneLayout ? U.isPhoneLayout() : false);
      pbNow.addEventListener('click', (e) => {
        if (!isPhone()) return;
        if (e.target.closest && e.target.closest('#pb-like, #pb-speed, #pb-quality')) return;
        if (document.body.classList.contains('lyr-open')) return;
        this.open();
      });
      // 上滑播放条也能打开
      let start = null;
      pbNow.addEventListener(
        'pointerdown',
        (e) => {
          if (!isPhone() || e.pointerType === 'mouse') return;
          if (e.target.closest && e.target.closest('#pb-like, #pb-speed, #pb-quality')) return;
          start = { x: e.clientX, y: e.clientY };
        },
        true
      );
      pbNow.addEventListener('pointerup', (e) => {
        if (!start) return;
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        start = null;
        if (dy < -44 && Math.abs(dx) < Math.abs(dy) * 1.2) this.open();
      });
      pbNow.addEventListener('pointercancel', () => {
        start = null;
      });
    }
  }

  MU.NowPlay = new NowPlay();
  MU.nowPlay = MU.NowPlay;
  if (document.body) MU.NowPlay.init();
  MU.bus.on('ui:nowPlay', () => MU.NowPlay.open());
})();
