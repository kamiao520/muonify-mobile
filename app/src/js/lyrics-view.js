/* ============================================================
   lyrics-view.js — word-by-word renderer + fullscreen stage
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;

  // 五种版式，各自换的是「排版机制」而不是字号：
  // 经典=左对齐堆叠 / 影院=衬线小写居中 / 提词=只留当前+下一句 /
  // 瀑布=带时间码的左侧轨道 / 词云=散点
  const STYLES = [
    { id: 'classic', label: '经典', desc: '大字居中' },
    { id: 'cinema', label: '影院', desc: '景深舞台' },
    { id: 'tele', label: '提词', desc: '一行看清' },
    { id: 'cascade', label: '瀑布', desc: '逐拍下落' },
    { id: 'cloud', label: '词云', desc: '散落四周' },
  ];

  const hasStyle = (id) => STYLES.some((s) => s.id === id);
  const labelOf = (id) => (STYLES.find((s) => s.id === id) || STYLES[0]).label;

  // 歌词页姿态。auto=跟着手机转；其余两种在进入歌词页时锁定方向。
  const ORIENTS = ['auto', 'landscape', 'portrait'];
  const hasOrient = (id) => ORIENTS.indexOf(id) >= 0;

  // 触摸设备没有 hover，工具条改成「轻点唤出、闲置后自己收」
  const TOUCH_IDLE = 3000;
  const isCoarse = () =>
    !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);

  class LyricsView {
    constructor() {
      this.root = U.$('#lyr');
      this.npEl = U.$('#lyr-np');
      this.stage = U.$('#lyr-stage');
      this.bg = U.$('#lyr-bg');
      this.cover = U.$('#lyr-cover');
      // 封面地址（本地 relay / 外部链接）拉不到时换 1×1 透明位图并挂 data-noart，
      // 交给 CSS 的无图占位；只 removeAttribute('src') 的话 WebView 里
      // 破图的内部状态还在，横屏左卡上会一直顶着一个碎图标。
      this.cover.addEventListener('error', () => {
        if (this.cover.dataset.noart) return;
        this.cover.dataset.noart = '1';
        this.cover.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
      });
      this.titleEl = U.$('#lyr-title');
      this.artistEl = U.$('#lyr-artist');
      this.factsEl = U.$('#lyr-facts');
      this.curEl = U.$('#lyr-cur');
      this.durEl = U.$('#lyr-dur');
      this.rail = U.$('#lyr-rail');
      this.railFill = U.$('#lyr-rail-fill');
      this.tCurEl = U.$('#lyr-t-cur');
      this.tDurEl = U.$('#lyr-t-dur');
      this.sheet = U.$('#lyr-style-sheet');
      this.styleGrid = U.$('#lyr-style-grid');
      this.sheetOpen = false;
      this.scroller = null;
      this.scrollBox = null;

      this.doc = null;
      this.track = null;
      this.lineEls = [];
      this.wordEls = [];      // per line: array of {el, t, d}
      this.active = -2;
      this.open = false;
      this.style = hasStyle(MU.state.lyricStyle) ? MU.state.lyricStyle : 'classic';
      this.orient = hasOrient(MU.state.lyrOrient) ? MU.state.lyrOrient : 'landscape';
      this._lastPaint = 0;
      this._curLine = -1;
      this._scrollSeq = 0;
      this._settleTimer = null;
      // 第十一轮：横竖屏转场 / 返回栈 / 逐帧高亮时钟
      this._cameFromPortrait = false;
      /* 第十四轮：打开歌词时按偏好锁方向会产生一次「系统转屏」，那不算用户从竖屏切横屏。
         标记在这里为 true 时，resize 里那一次翻转不写 _cameFromPortrait ——
         否则从播放页封面进横屏歌词后，返回会先回竖屏歌词而不是回封面页。 */
      this._openingFlip = false;
      this._lastLand = !!(window.matchMedia && window.matchMedia('(orientation: landscape)').matches);
      this._clockRaf = 0;
      this._clockOn = false;
      this._orientEndT = 0;
      this._orientFallback = 0;

      // 波形进度条：拖动、点击、方向键都在组件里，这里只接一次 seek
      this.wave = MU.WaveSeek
        ? new MU.WaveSeek(U.$('#lyr-wave'), { onSeek: (r) => MU.player.seekRatio(r) })
        : null;

      this.buildStyleBar();
      this.buildBgPicker();
      this.applyBg();
      this.bind();
      this._syncMode(MU.player && MU.player.mode);
      this.stage.dataset.style = this.style;
      this.root.dataset.style = this.style;
      this.applyOrientMark();
      // 瀑布版式的打击轨道（桌面 1.6.9）：只挂一次，版式 / 开合由它自己判断
      if (MU.lyricsFx && this.stage) {
        MU.lyricsFx.attach(this.stage);
        MU.lyricsFx.setStyle(this.style);
      }
    }

    /** 新的样式面板（第八轮）：顶栏「Aa」图标 + 底部滑出的卡片面板。
        替代原来「经典 ∨」胶囊下拉 —— 5 种版式直接画成缩略图，点一下立刻生效，
        面板不关也能看到背后的歌词变化。节奏画面入口也收进这里。 */
    buildStyleBar() {
      if (!this.sheet || !this.styleGrid) return;
      const grid = this.styleGrid;
      grid.replaceChildren();
      for (const s of STYLES) {
        const b = U.el('button', { class: 'lyr-st__card', type: 'button', title: '歌词样式：' + s.label });
        b.dataset.style = s.id;
        const th = U.el('span', { class: 'lyr-st__thumb', 'aria-hidden': 'true' }, [
          U.el('i', { class: 'lyr-st__ln lyr-st__ln--a' }),
          U.el('i', { class: 'lyr-st__ln lyr-st__ln--b' }),
          U.el('i', { class: 'lyr-st__ln lyr-st__ln--c' }),
        ]);
        th.dataset.variant = s.id;
        const nm = U.el('span', { class: 'lyr-st__nm', text: s.label });
        const ds = U.el('span', { class: 'lyr-st__ds', text: s.desc });
        b.append(th, nm, ds);
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          this.setStyle(s.id);
        });
        grid.appendChild(b);
      }
      /* 节奏画面入口：原来顶栏那枚音符（手机档隐藏了顶栏那枚），收进面板最后一张卡 */
      const rb = U.el('button', { class: 'lyr-st__card lyr-st__card--rhythm', type: 'button', title: '节奏画面' });
      const rth = U.el('span', { class: 'lyr-st__thumb lyr-st__thumb--rhythm', 'aria-hidden': 'true' }, [
        U.el('i', { class: 'lyr-st__bar' }),
        U.el('i', { class: 'lyr-st__bar' }),
        U.el('i', { class: 'lyr-st__bar' }),
        U.el('i', { class: 'lyr-st__bar' }),
      ]);
      rb.append(rth, U.el('span', { class: 'lyr-st__nm', text: '节奏画面' }), U.el('span', { class: 'lyr-st__ds', text: '跟着节拍闪' }));
      rb.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!MU.rhythm) return;
        if (MU.rhythm.active) {
          MU.rhythm.exit();
        } else {
          // 节奏画面是整块舞台，面板留着会挡住它：进去就把面板收了
          MU.rhythm.enter(true);
          this.closeStyleSheet();
        }
        this._syncSheet();
      });
      grid.appendChild(rb);
      this._syncSheet();
    }

    _syncSheet() {
      if (!this.styleGrid) return;
      for (const b of this.styleGrid.querySelectorAll('.lyr-st__card')) {
        if (b.dataset.style) {
          const on = b.dataset.style === this.style;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        } else {
          const on = !!(MU.rhythm && MU.rhythm.active);
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
      }
    }

    isStyleSheetOpen() {
      return !!this.sheetOpen;
    }

    openStyleSheet() {
      if (!this.sheet) return;
      this._syncSheet();
      this.sheetOpen = true;
      this.sheet.hidden = false;
      const btn = U.$('#lyr-style-btn');
      if (btn) btn.setAttribute('aria-expanded', 'true');
      requestAnimationFrame(() => this.sheet.classList.add('is-open'));
    }

    closeStyleSheet() {
      if (!this.sheet || !this.sheetOpen) return;
      this.sheetOpen = false;
      this.sheet.classList.remove('is-open');
      const btn = U.$('#lyr-style-btn');
      if (btn) btn.setAttribute('aria-expanded', 'false');
      clearTimeout(this._sheetHideTimer);
      this._sheetHideTimer = setTimeout(() => {
        if (!this.sheetOpen) this.sheet.hidden = true;
      }, 240);
    }

    toggleStyleSheet() {
      if (this.sheetOpen) this.closeStyleSheet();
      else this.openStyleSheet();
    }

    /* 旧名字留作别名：别处（关闭歌词页、切歌等）还在调 */
    toggleStyleMenu() { this.toggleStyleSheet(); }
    closeStyleMenu() { this.closeStyleSheet(); }

    setStyle(id) {
      const next = hasStyle(id) ? id : 'classic';
      this.style = next;
      this.stage.dataset.style = next;
      // 背景层不在 stage 里，用根节点上的同一个标记去调各版式的底子
      this.root.dataset.style = next;
      // 提词版式会给当前句写内联 font-size（长句缩小）；切到别的版式必须清掉，
      // 否则内联字号会盖过新版的 CSS，经典/瀑布/词云会一直停在 13px 小字。
      for (const m of this.stage.querySelectorAll('.lyr-line__main')) m.style.fontSize = '';
      MU.store.set('lyricStyle', next, true);
      this._syncSheet();
      if (MU.lyricsFx) MU.lyricsFx.setStyle(next);
      // 从隐藏面板的版式切回经典时，波形可能还停在合成态
      if (this.wave && next === 'classic') this.wave.retryPeaks();
      // re-center after layout shift
      requestAnimationFrame(() => {
        if (this._phoneFit()) this.fitAllLines();
        this.scrollToActive(true);
        if (next === 'tele') this.fitTeleLine(this._curLine >= 0 ? this._curLine : 0);
      });
    }

    /* ---------------- 姿态：横屏 / 竖屏 / 跟随手机 ---------------- */

    /** 把当前画面方向写到根节点上，CSS 用 [data-orient] 分组排版。
        媒体查询也能判方向，但锁屏旋转是异步的：刚锁完那一下视口还没转，
        靠这个标记可以先切好分组，等旋转完成再重算一次。 */
    applyOrientMark() {
      const land = !!(window.matchMedia && window.matchMedia('(orientation: landscape)').matches);
      this.root.dataset.orient = land ? 'landscape' : 'portrait';
    }

    _isLand() {
      return !!(window.matchMedia && window.matchMedia('(orientation: landscape)').matches);
    }

    /** 第十一轮：横竖屏转场「收 140ms → 换方向 → 放 240ms」，只动 opacity / transform */
    _beginOrient() {
      if (!this.open) return;
      const r = this.root;
      r.classList.remove('is-orienting-in');
      r.classList.add('is-orienting');
      this._orientAt = performance.now();
      clearTimeout(this._orientFallback);
      clearTimeout(this._orientEndT);
      this._orientFallback = setTimeout(() => this._endOrient(), 360);
    }

    _endOrient() {
      // 「收」那段至少放满 140ms，再切「放」；否则锁定方向一返回就切，前半段看不到
      const wait = Math.max(0, 140 - (performance.now() - (this._orientAt || 0)));
      if (wait > 0) {
        clearTimeout(this._orientFallback);
        this._orientFallback = setTimeout(() => this._endOrient(), wait);
        return;
      }
      clearTimeout(this._orientFallback);
      const r = this.root;
      if (!r.classList.contains('is-orienting')) return;
      r.classList.remove('is-orienting');
      void r.offsetWidth;
      r.classList.add('is-orienting-in');
      clearTimeout(this._orientEndT);
      this._orientEndT = setTimeout(() => r.classList.remove('is-orienting-in'), 280);
    }

    _playOrientIn() {
      if (!this.open) return;
      const r = this.root;
      r.classList.remove('is-orienting');
      r.classList.remove('is-orienting-in');
      void r.offsetWidth;
      r.classList.add('is-orienting-in');
      clearTimeout(this._orientEndT);
      this._orientEndT = setTimeout(() => r.classList.remove('is-orienting-in'), 280);
    }

    /** 返回栈（2.1）：从竖屏切到横屏歌词后，按返回先回竖屏歌词，再按一次才退出 */
    canBackToPortrait() {
      return !!(this.open && this._cameFromPortrait && this._isLand());
    }

    backToPortrait() {
      if (!this.open) return false;
      this._cameFromPortrait = false;
      this.setOrient('portrait');
      return true;
    }

    /** 进入/退出歌词页时锁方向 + 沉浸式。
        主界面固定竖屏（第十一轮删了横屏主界面），退出时一律还回竖屏。 */
    applyOrient(on) {
      const api = window.muonium;
      if (api) {
        if (on) {
          if (api.orientationLock) api.orientationLock(this.orient === 'auto' ? 'auto' : this.orient);
          if (api.orientationImmersive) api.orientationImmersive(true);
        } else {
          /* 退出歌词页的方向：手机固定竖屏；平板还给重力（sensor），保留三栏横屏 */
          const rest = MU.tablet && MU.tablet.restOrient ? MU.tablet.restOrient() : 'portrait';
          if (api.orientationImmersive) api.orientationImmersive(false);
          if (api.orientationLock) api.orientationLock(rest);
          // 转回去之后再把方向交还一次，防止系统在旋转过程中把旧方向留住
          clearTimeout(this._orientHandBack);
          this._orientHandBack = setTimeout(() => {
            if (!this.open && api.orientationLock) api.orientationLock(rest);
          }, 900);
        }
      }
      this.applyOrientMark();
      // 旋转要 200~400ms 才落地，落地后再按新视口重算一次分组
      clearTimeout(this._orientTimer);
      this._orientTimer = setTimeout(() => this.applyOrientMark(), 420);
    }

    /** 设置里切换姿态：记偏好，开着歌词页就立刻生效（带转场 + 返回栈标记） */
    setOrient(id) {
      const next = hasOrient(id) ? id : 'landscape';
      const wasLand = this._isLand();
      const nextLand = next === 'landscape' ? true : next === 'portrait' ? false : wasLand;
      this._openingFlip = false; // 用户主动切方向，不走「打开锁向」的豁免
      if (this.open && nextLand !== wasLand) {
        // 竖→横 记下「从竖屏来的」；横→竖 清掉标记
        this._cameFromPortrait = nextLand;
        // 转场前收起样式面板与队列，避免浮层在方向切换时错位
        if (this.isStyleSheetOpen && this.isStyleSheetOpen()) this.closeStyleSheet();
        if (MU.closeQueue) {
          try { MU.closeQueue(); } catch (e) {}
        }
        this._beginOrient();
      }
      this.orient = next;
      MU.store.set('lyrOrient', next, true);
      if (this.open) this.applyOrient(true);
      else this.applyOrientMark();
    }

    /* ---------------- 背景：跟随封面 / 本地文件 / 壁纸引擎 ---------------- */

    buildBgPicker() {
      const host = U.$('#lyr-bgpick');
      if (!host) return;
      const isAndroid = document.documentElement.dataset.shell === 'android';
      const api = window.muonium;

      const trigger = U.el('button', { class: 'icon-btn', title: '歌词背景' });
      trigger.setAttribute('aria-haspopup', 'true');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.appendChild(U.icon('image'));
      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        const open = host.classList.toggle('is-open');
        trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (this.bgNote) this.bgNote.textContent = '';
      });

      const menu = U.el('div', { class: 'lyr__bgpick-menu' });
      const note = U.el('div', { class: 'lyr__bgpick-note' });
      const item = (key, label, hint) => {
        const b = U.el('button', { class: 'lyr__bgpick-item' });
        b.dataset.mode = key;
        b.appendChild(U.el('span', { class: 'lyr__bgpick-item-label', text: label }));
        b.appendChild(U.el('small', { text: hint }));
        return b;
      };

      const coverItem = item('cover', '跟随封面', '把封面糊成一层底图');
      coverItem.addEventListener('click', () => {
        this.setBg({ mode: 'cover', path: null });
        this.closeBgPicker();
      });

      const fileItem = item(
        'file',
        isAndroid ? '相册图片 / 视频…' : '本地图片 / 视频…',
        isAndroid ? '选图片或视频，导入后归 Muonify 管' : 'jpg · png · gif · mp4 · webm'
      );
      fileItem.addEventListener('click', async () => {
        const r = api && api.lyricsPickBg ? await api.lyricsPickBg() : { ok: false };
        if (!r || !r.ok) {
          if (!r || !r.canceled) note.textContent = '没读到这个文件';
          return;
        }
        this.setBg({ mode: 'file', path: r.path });
        this.closeBgPicker();
      });

      const libItem = item(
        'lib',
        isAndroid ? '我的背景…' : '背景库…',
        isAndroid ? '从相册导入、管理已导入的背景' : '从壁纸引擎或本机导入，导入后归 Muonify 管'
      );
      libItem.addEventListener('click', () => {
        this.closeBgPicker();
        if (MU.BgLibUI) {
          MU.BgLibUI.open({
            current: () => MU.state.lyricBg,
            onPick: (cfg) => this.setBg(cfg),
          });
        }
      });

      menu.append(coverItem, fileItem, libItem, note);
      host.append(trigger, menu);
      this.bgTrigger = trigger;
      this.bgMenu = menu;
      this.bgNote = note;
      document.addEventListener('click', () => this.closeBgPicker());
      this.updateBgMenu();
    }

    updateBgMenu() {
      if (!this.bgMenu) return;
      const mode = (MU.state.lyricBg && MU.state.lyricBg.mode) || 'cover';
      for (const b of this.bgMenu.children) {
        if (b.dataset && b.dataset.mode) b.classList.toggle('is-active', b.dataset.mode === mode);
      }
    }

    closeBgPicker() {
      const host = U.$('#lyr-bgpick');
      if (!host || !host.classList.contains('is-open')) return;
      host.classList.remove('is-open');
      if (this.bgTrigger) this.bgTrigger.setAttribute('aria-expanded', 'false');
    }

    setBg(next) {
      const cfg = Object.assign({ mode: 'cover', path: null }, next || {});
      MU.state.lyricBg = cfg;
      MU.store.set('lyricBg', cfg, true);
      this._bgKey = '';
      this.applyBg();
      this.updateBgMenu();
    }

    applyBg() {
      const host = U.$('#lyr-media');
      if (!host) return;
      const cfg = MU.state.lyricBg || {};
      const path = MU.BgLayer.pathOf(cfg);
      this.root.classList.toggle('has-media', !!path);
      if (!path) {
        MU.BgLayer.apply(host, cfg);
        this.root.classList.remove('has-video-bg');
        return;
      }
      // 视频背景只在音乐播放、页面可见、未开启「减少动态效果」时才放
      const reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      const playing = !!(this.open && MU.player && MU.player.playing && !document.hidden && !reduced);
      const el = MU.BgLayer.apply(host, cfg, {
        autoplay: playing,
        onError: () => {
          if (this.bgNote) this.bgNote.textContent = '这段视频解不了码，换 mp4(H.264) 或 webm 试试';
          this.root.classList.remove('has-media');
        },
      });
      const isVideo = !!(el && el.tagName === 'VIDEO');
      if (isVideo) el.autoplay = false;
      this.root.classList.toggle('has-video-bg', isVideo);
    }

    setBgVideo(playing) {
      const host = U.$('#lyr-media');
      const v = host && host.querySelector('video');
      const reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      if (v && (reduced || document.hidden)) {
        try { v.pause(); } catch (e) {}
        return;
      }
      MU.BgLayer.play(host, !!playing && !document.hidden && !reduced);
    }

    bind() {
      U.$('#lyr-close').addEventListener('click', () => this.close());
      U.$('#lyr-play').addEventListener('click', () => MU.player.toggle());
      U.$('#lyr-prev').addEventListener('click', () => MU.player.prev());
      U.$('#lyr-next').addEventListener('click', () => MU.player.next());
      // 模式 / 队列：无底座纯图标（图标形状代表档位，不放文字）
      for (const id of ['lyr-mode', 'lyr-t-mode']) {
        const b = U.$('#' + id);
        if (b) b.addEventListener('click', () => MU.player.cycleMode());
      }
      const openQueue = () => {
        const q = document.getElementById('pb-queue');
        if (q) q.click();
      };
      for (const id of ['lyr-queue', 'lyr-queue-side', 'lyr-t-queue']) {
        const b = U.$('#' + id);
        if (b) b.addEventListener('click', openQueue);
      }
      MU.bus.on('player:mode', (mode) => this._syncMode(mode));
      // 主题：和主界面同一套主题切换入口（图标也统一成水滴 / 尺寸一致）
      U.$('#lyr-theme').addEventListener('click', () => {
        const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
        MU.bus.emit('ui:theme', next);
      });

      /* 歌词样式面板：顶栏 Aa 开合，点空白 / 关闭键收起 */
      const styleBtn = U.$('#lyr-style-btn');
      if (styleBtn) styleBtn.addEventListener('click', (e) => { e.stopPropagation(); this.toggleStyleSheet(); });
      const sheetX = U.$('#lyr-sheet-close');
      if (sheetX) sheetX.addEventListener('click', () => this.closeStyleSheet());
      if (this.sheet) {
        this.sheet.addEventListener('click', (e) => {
          if (e.target === this.sheet) this.closeStyleSheet();
        });
      }

      /* 翻译开关（默认开）：有译文才显示这枚「译」键；关掉后只看原文。
         开关状态存本地，下次打开沿用。 */
      const trBtn = U.$('#lyr-trans');
      if (trBtn) {
        trBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const next = MU.state.showTranslation === false;
          MU.state.showTranslation = next;
          MU.store.set('showTranslation', next, true);
          this._syncTransBtn();
          if (this.track && this.track.lyricsRaw) {
            this.setDoc(this.track.lyricsRaw);
            requestAnimationFrame(() => this.scrollToActive(true));
          }
        });
      }

      /* 顶部条上那枚全屏键：全屏进/出都走同一个入口（和标题栏那枚是同一套逻辑）。
         主界面全屏时右下角有个「退出全屏」浮标，但它在歌词层下面被盖住了，
         所以歌词页必须自带一个。 */
      const fullBtn = U.$('#lyr-full');
      if (fullBtn) {
        const paintFull = (on) => {
          fullBtn.replaceChildren(U.icon(on ? 'collapse' : 'expand'));
          fullBtn.title = on ? '退出全屏（Esc）' : '全屏（F11）';
        };
        fullBtn.addEventListener('click', () => {
          if (MU.fullscreen) MU.fullscreen.toggle();
        });
        paintFull(!!(MU.fullscreen && MU.fullscreen.isOn()));
        MU.bus.on('ui:fullscreen', paintFull);
      }

      /* 顶部条平时藏起来（Folia 那样）：鼠标贴到上缘才浮出，移开歇一会再收。
         只做淡入淡出、不改布局，所以歌词不会跟着上下跳。 */
      this.bindTopChrome();
      // 底部迷你控件：除了经典，其余版式都靠这一组
      const tPlay = U.$('#lyr-t-play');
      const tPrev = U.$('#lyr-t-prev');
      const tNext = U.$('#lyr-t-next');
      if (tPrev) tPrev.addEventListener('click', () => MU.player.prev());
      if (tPlay) tPlay.addEventListener('click', () => MU.player.toggle());
      if (tNext) tNext.addEventListener('click', () => MU.player.next());

      // 底部细进度：点一下、按住拖都能跳
      if (this.rail) {
        const seekAt = (e) => {
          const r = this.rail.getBoundingClientRect();
          if (!r.width) return;
          MU.player.seekRatio(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
        };
        this.rail.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          this._railDrag = true;
          try {
            this.rail.setPointerCapture(e.pointerId);
          } catch {}
          seekAt(e);
        });
        this.rail.addEventListener('pointermove', (e) => {
          if (this._railDrag) seekAt(e);
        });
        this.rail.addEventListener('pointerup', () => {
          this._railDrag = false;
        });
      }

      window.addEventListener('resize', () => {
        const land = this._isLand();
        const flipped = land !== this._lastLand;
        this._lastLand = land;
        if (flipped && this.open) {
          // 打开歌词那一下由锁方向引起的转屏不记「从竖屏来的」（第十四轮）
          if (this._openingFlip) this._openingFlip = false;
          else this._cameFromPortrait = land;
          if (this.root.classList.contains('is-orienting')) this._endOrient();
          else this._playOrientIn();
        }
        // 转屏后立刻重算姿态分组，别等那 420ms 的兜底定时器
        this.applyOrientMark();
        if (this.open) {
          if (this._phoneFit()) this.fitAllLines();
          else if (this.style === 'tele') this.fitTeleLine(this._curLine >= 0 ? this._curLine : 0);
        }
        // 视口/方向变了：锚点、舞台高度都变 —— 重算留白并重新对齐当前句
        if (this.open) {
          this._padTop = -1;
          this._padBot = -1;
          requestAnimationFrame(() => {
            if (!this.open) return;
            if (this._phoneFit()) this.fitAllLines();
            this.scrollToActive(true);
          });
        }
      });

      /* 手机档原生滚动：用户自己滑歌词时立即停掉切句的滚动动画与待执行的兜底对齐，不跟手势抢 */
      this.stage.addEventListener('touchstart', () => this._stopScrollAnim(), { passive: true });
      this.stage.addEventListener('wheel', () => this._stopScrollAnim(), { passive: true });

      MU.bus.on('player:track', (t) => this.onTrack(t));
      // 在线歌词是异步取的，比 player:track 晚到；到了要补渲染一次
      MU.bus.on('player:lyric', (t) => this.onLyric(t));
      MU.bus.on('player:time', ({ current, duration }) => this.onTime(current, duration));
      // 暂停音乐时背景视频也停下；恢复播放再继续，别让视频自己空转
      MU.bus.on('player:playstate', (playing) => {
        if (this.open) this.setBgVideo(!!playing);
      });
      MU.bus.on('ui:openLyrics', () => this.openStage());
    }

    /* 播放模式图标同步：形状代表档位，非顺序档用强调色 */
    _syncMode(mode) {
      const all = {
        sequential: { icon: 'sequential', label: '顺序播放' },
        'repeat-all': { icon: 'repeat', label: '列表循环' },
        'repeat-one': { icon: 'repeat-one', label: '单曲循环' },
        shuffle: { icon: 'shuffle', label: '随机播放' },
      };
      const m = all[mode] ? mode : 'sequential';
      const meta = all[m];
      for (const b of document.querySelectorAll('#lyr .lyr__modebtn')) {
        b.replaceChildren(U.icon(meta.icon));
        b.title = '播放模式：' + meta.label;
        b.setAttribute('aria-label', '播放模式：' + meta.label);
        b.classList.toggle('is-on', m !== 'sequential');
        b.dataset.mode = m;
      }
    }

    /* 悬浮控件统一一套规则（顶部工具条 / 底部播放条）：
       鼠标贴到上缘或下缘 96px 才浮出，移开 900ms 后收；
       顶部菜单还开着、或者指针还在那条热区里，就不收。
       只切 class、靠 CSS 淡入淡出，布局不动，歌词不会跟着跳。 */
    bindTopChrome() {
      const ZONE = 96;
      const IDLE_MS = 900;
      const parts = [
        { cls: 'is-chrome', timer: 0, near: (y) => y <= ZONE },
        { cls: 'is-hover-foot', timer: 0, near: (y) => y >= window.innerHeight - ZONE },
      ];

      const menuOpen = () =>
        !!(
          this.sheetOpen ||
          (this.bgPick && this.bgPick.classList.contains('is-open')) ||
          document.querySelector('.bglib-layer') ||
          document.querySelector('.modal.is-open')
        );

      const show = (part) => {
        clearTimeout(part.timer);
        part.timer = 0;
        this.root.classList.add(part.cls);
      };

      const hideSoon = (part, ms) => {
        clearTimeout(part.timer);
        part.timer = setTimeout(() => {
          part.timer = 0;
          if (menuOpen()) return;
          if (typeof this._ptrY === 'number' && part.near(this._ptrY)) return;
          this.root.classList.remove(part.cls);
        }, ms || IDLE_MS);
      };

      const hideNow = () => {
        for (const p of parts) {
          clearTimeout(p.timer);
          p.timer = 0;
          this.root.classList.remove(p.cls);
        }
      };

      const top = parts[0];
      const foot = parts[1];
      this._showTop = () => show(top);
      this._hideTopSoon = (ms) => hideSoon(top, ms);
      this._showFoot = () => show(foot);
      this._hideFootSoon = (ms) => hideSoon(foot, ms);

      this.root.addEventListener('mousemove', (e) => {
        if (!this.open) return;
        this._ptrY = e.clientY;
        for (const p of parts) {
          if (p.near(e.clientY)) show(p);
          else if (this.root.classList.contains(p.cls)) hideSoon(p);
        }
      });

      this.root.addEventListener('mouseleave', () => {
        this._ptrY = null;
        hideNow();
      });

      /* 触摸设备没有 hover，工具条改成「轻点画面切换显隐」：
         点一下唤出，3 秒没动作自己收；再点一下立刻收。
         拖动（滚动歌词、拖进度）不算轻点；手指落在控件自己身上也不切换，
         否则点播放键会顺手把控件藏掉，连点两下就找不到了。 */
      const TOGGLE_SKIP = '.lyr__top, .lyr__transport, #lyr-rail, .lyr__side, .lyr__style-menu, .lyr__bgpick-menu';
      let tap = null;
      this.root.addEventListener('pointerdown', (e) => {
        if (!this.open || e.pointerType === 'mouse') return;
        tap = { x: e.clientX, y: e.clientY, t: Date.now() };
      });
      this.root.addEventListener('pointerup', (e) => {
        if (!this.open || e.pointerType === 'mouse') return;
        const start = tap;
        tap = null;
        if (!start) return;
        // 位移超过 12px 或按住超过 600ms 都当拖动/长按，不切显隐
        if (Math.abs(e.clientX - start.x) > 12 || Math.abs(e.clientY - start.y) > 12) return;
        if (Date.now() - start.t > 600) return;
        const hit = e.target;
        if (hit && hit.closest && hit.closest(TOGGLE_SKIP)) return;

        if (this.root.classList.contains('is-chrome')) {
          hideNow();
        } else {
          show(top);
          show(foot);
          hideSoon(top, TOUCH_IDLE);
          hideSoon(foot, TOUCH_IDLE);
        }
      });
    }

    /** 歌词取回来了（或者确认没有）：只认当前这首 */
    onLyric(track) {
      if (!track || !this.track || this.track.id !== track.id) return;
      this.renderFacts(track);
      const d = MU.lyricParser.parse(track.lyricsRaw || '');
      if (!d.synced && !track.instrumental) this.tryNetLyric(track);
      this.setDoc(track.lyricsRaw || '');
    }

    /** 本地/音源都没有同步歌词时，去在线歌词库补一份（LRCLIB） */
    tryNetLyric(track) {
      if (!MU.lyricNet || !track || track.instrumental) return;
      if (track.lyricNetPending) return;
      // 失败退避：第一次 30 秒后可再试，连续失败两次后拉长到 2 分钟；有结果才长期记住
      const fails = Number(track._lyricNetFails || 0);
      const wait = fails >= 2 ? 120000 : 30000;
      if (track.lyricNetDone && Date.now() - (track._lyricNetAt || 0) < wait) return;
      track.lyricNetPending = true;
      MU.lyricNet
        .enrich(track)
        .then((ok) => {
          track.lyricNetPending = false;
          track._lyricNetAt = Date.now();
          track._lyricNetFails = ok || track.instrumental ? 0 : fails + 1;
          if (track.instrumental) track.lyricNetDone = true;
          if (!ok || this.track !== track) {
            // 未命中也要把「正在查找」改成「未收录」，否则一直转圈
            if (this.track === track && !track.instrumental) this.setDoc(track.lyricsRaw || '');
            return;
          }
          this.renderFacts(track);
          this.setDoc(track.lyricsRaw || '');
        })
        .catch(() => {
          track.lyricNetPending = false;
          track._lyricNetAt = Date.now();
          if (this.track === track) this.setDoc(track.lyricsRaw || '');
        });
    }

    /** 点「重新找歌词」：清掉失败缓存，再问一次音源 + 在线歌词库 */
    async retryLyric() {
      const track = this.track;
      if (!track || !track.isRemote) return;
      track.lyricFailed = false;
      track.lyricNetDone = false;
      track._lyricNetAt = 0;
      track.__transTrying = false;
      track.instrumental = false;
      this.renderEmpty('正在重新查找歌词…', '正在问音源和在线歌词库', 'loading');
      try {
        if (MU.sources && MU.sources.retryLyrics) await MU.sources.retryLyrics(track);
        else await (MU.lyricNet ? MU.lyricNet.enrich(track) : Promise.resolve(false));
      } catch {}
      if (this.track !== track) return;
      this.setDoc(track.lyricsRaw || '');
    }

    openStage() {
      if (!this.track) {
        MU.island.notify('先播放一首歌吧', 'info');
        return;
      }
      this.open = true;
      this._cameFromPortrait = false;
      {
        // 这次打开会把屏幕从当前方向锁到偏好方向：先记下会不会翻转，交给 resize 消费
        const isLand = !!(window.matchMedia && window.matchMedia('(orientation: landscape)').matches);
        const wantLand = this.orient === 'landscape' ? true : this.orient === 'portrait' ? false : isLand;
        this._openingFlip = wantLand !== isLand;
      }
      this.root.classList.remove('is-orienting');
      this.root.classList.remove('is-orienting-in');
      this.root.classList.remove('is-ready');
      clearTimeout(this._readyTimer);
      this._readyTimer = setTimeout(() => {
        if (this.open) this.root.classList.add('is-ready');
      }, 1000);
      this.root.classList.add('is-open');
      document.body.classList.add('lyr-open');
      // 按偏好锁方向并进沉浸式；这一步在 class 之后，
      // 免得系统栏先收起、页面还是竖的，中间闪一帧
      this.applyOrient(true);
      // 打开时先把上下两条悬浮控件亮一会儿，让人知道入口在哪，随后自己收起来
      // 触摸设备上没有 hover，这一下就是唯一的「说明书」，给足 3 秒
      this._ptrY = null;
      if (this._showTop) this._showTop();
      if (this._showFoot) this._showFoot();
      if (this._hideTopSoon) {
        const hold = isCoarse() ? TOUCH_IDLE : 1800;
        this._hideTopSoon(hold);
        this._hideFootSoon(hold);
      }
      // 视频背景在隐藏状态会被浏览器挂起，打开时补一次播放
      this.applyBg();
      this.setBgVideo(!!(MU.player && MU.player.playing));
      // 首次拿到歌曲时这一层还是隐藏的，解码波形要等真正打开再补
      if (this.wave) this.wave.retryPeaks();
      requestAnimationFrame(() => {
        // 背景取景（横屏里的竖图）要等歌词页真正可见、尺寸可量之后再判一次
        if (MU.BgLayer && MU.BgLayer.refitAll) MU.BgLayer.refitAll();
        if (this._phoneFit()) this.fitAllLines();
        this.scrollToActive(true);
      });
      if (MU.lyricsFx) MU.lyricsFx.onOpen();
      if (MU.rhythm) MU.rhythm.onOpen();
      this._startSync();
      if (MU.bus) MU.bus.emit('ui:lyricsOpen', true);
    }

    close() {
      if (!this.open) return; // 没开着就别再触发 applyOrient(false)：会拿旧的 _orientBefore 把主界面方向锁歪
      this.open = false;
      this.root.classList.remove('is-open');
      this.root.classList.remove('is-chrome');
      this.root.classList.remove('is-hover-foot');
      document.body.classList.remove('lyr-open');
      this._stopSync();
      this._cameFromPortrait = false;
      this._openingFlip = false;
      clearTimeout(this._orientFallback);
      clearTimeout(this._orientEndT);
      this.root.classList.remove('is-orienting');
      this.root.classList.remove('is-orienting-in');
      this.root.classList.remove('is-ready');
      clearTimeout(this._readyTimer);
      // 无条件还原：方向还回竖屏主界面、状态栏回来
      this.applyOrient(false);
      if (MU.bus) MU.bus.emit('ui:lyricsOpen', false);
      // 收起后别让视频还在后台解码
      this.setBgVideo(false);
      this._stopScrollAnim();
      if (MU.lyricsFx) MU.lyricsFx.onClose();
      if (MU.rhythm) MU.rhythm.onClose();
    }

    toggle() {
      if (this.open) this.close();
      else this.openStage();
    }

    async onTrack(track) {
      if (MU.rhythm) MU.rhythm.onTrack(track);
      if (MU.lyricsFx) MU.lyricsFx.onTrack(track);
      this.track = track;
      this.active = -2;
      this._curLine = -2;
      if (this.wave) this.wave.setTrack(track);

      if (!track) {
        this.renderEmpty('没有正在播放的歌曲', '从音乐库里挑一首开始');
        if (this.factsEl) this.factsEl.replaceChildren();
        return;
      }

      // MediaStore 轻量导入只拿到基本信息，内嵌歌词和封面要在这里补一次
      if (MU.library && MU.library.ensureDetail) {
        await MU.library.ensureDetail(track);
        if (this.track !== track) return;
      }

      this.titleEl.textContent = track.title || '未知歌曲';
      this.artistEl.textContent = track.artist || '未知歌手';
      if (this.npEl) this.npEl.textContent = track.title || '';
      this.renderFacts(track);
      const art = MU.tags.coverUrl(track);
      if (art) {
        delete this.cover.dataset.noart;
        this.cover.src = art;
        this.bg.style.backgroundImage = `url("${art}")`;
      } else {
        this.cover.removeAttribute('src');
        this.cover.dataset.noart = '1';
        this.bg.style.backgroundImage = 'none';
      }

      // lyrics: embedded / sidecar already collected by library
      let raw = track.lyricsRaw || '';
      if (!raw && track.lyricsPath) raw = track.lyricsPath;
      clearTimeout(this._staleTimer);
      // 纯音乐：不显示「没有歌词」，显示「纯音乐 · 请欣赏」
      if (!raw && track.instrumental) {
        this.renderEmpty('纯音乐', '请欣赏', 'instrumental');
        return;
      }
      // 在线歌的歌词要等取流之后才有，先给等待态，别急着说「没有歌词」
      if (!raw && track.isRemote && !track.lyricFailed) {
        // 切歌瞬间保留上一屏歌词（最多 1.2s），别每次都闪一下「正在加载」；
        // 预取做足之后通常等不到这个定时器，新歌词已经先到了。
        if (this.open && this.doc && this.doc.lines && this.doc.lines.length) {
          this.stage.classList.add('is-stale');
          this._staleTimer = setTimeout(() => {
            if (this.track === track && !String(track.lyricsRaw || '').trim() && !track.instrumental) {
              this.stage.classList.remove('is-stale');
              this.renderEmpty('正在获取歌词…', '歌词会随音频一起到达', 'loading');
            }
          }, 1200);
          return;
        }
        this.renderEmpty('正在获取歌词…', '歌词会随音频一起到达', 'loading');
        return;
      }
      const doc = MU.lyricParser.parse(raw);
      if (!doc.synced) {
        // try to lazily fetch a sidecar file (electron)
        if (!raw && window.muonium && window.muonium.readText) {
          await this.trySidecar(track);
          if (this.track !== track) return;
        }
        if (!raw && !track.instrumental) this.tryNetLyric(track);
      }
      this.setDoc(track.lyricsRaw || '');
    }

    /** 专辑 / 作词 / 作曲 / 音质 / 音源 / 语言 —— 带标签，缺的项自动省略 */
    renderFacts(track) {
      const host = this.factsEl;
      if (!host) return;
      if (!track) {
        host.replaceChildren();
        return;
      }

      const rows = [];
      if (track.album) rows.push(['专辑', track.album]);

      // 制作信息来自音源解析（酷狗 KRC 里的「作词：X」这类行）
      const credits = Array.isArray(track.credits) ? track.credits.slice(0, 4) : [];
      for (const c of credits) rows.push([c.role, c.name]);

      const q = MU.util.qualityOf(track);
      if (q) rows.push(['音质', q.text, q.kind === 'lossless' ? 'lossless' : 'quality']);

      let sourceName = '本地';
      if (track.isRemote) {
        const src = MU.sources && MU.sources.state ? MU.sources.state.list.find((s) => s.id === track.sourceId) : null;
        sourceName = src ? src.name : track.sourceId;
      }
      rows.push(['音源', sourceName]);

      if (track.language) rows.push(['语言', track.language]);

      const frag = document.createDocumentFragment();
      for (const [key, value, kind] of rows) {
        frag.appendChild(U.el('span', { class: 'lyr-fact__k', text: key }));
        const val = U.el('span', { class: 'lyr-fact__v', text: value });
        if (kind) val.dataset.kind = kind;
        val.title = value;
        frag.appendChild(val);
      }
      host.replaceChildren(frag);
    }

    async trySidecar(track) {
      if (!track || !track.path || !track.name || !track.ext) return;
      const sep = track.path.includes('\\') ? '\\' : '/';
      const base = track.path.slice(0, track.path.lastIndexOf(sep) + 1);
      const stem = track.name.slice(0, track.name.length - track.ext.length);
      for (const c of [base + stem + '.lrc', base + stem + '.LRC']) {
        try {
          const text = await window.muonium.readText(c);
          if (text && text.trim()) {
            track.lyricsRaw = text;
            track.lyricsSource = 'lrc';
            return;
          }
        } catch {}
      }
    }

    /** 「译」键：有译文才出现；状态跟随 MU.state.showTranslation（默认开） */
    _syncTransBtn() {
      const btn = U.$('#lyr-trans');
      if (!btn) return;
      const doc = this.doc;
      const has = !!(doc && doc.lines && doc.lines.some((l) => l.translation));
      const on = MU.state.showTranslation !== false;
      btn.hidden = !has;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.title = on ? '隐藏翻译' : '显示翻译';
    }

    setDoc(raw) {
      clearTimeout(this._staleTimer);
      if (this.stage) this.stage.classList.remove('is-stale');
      const track = this.track;
      const text = String(raw || '').trim();
      const doc = MU.lyricParser.parse(text);
      this.doc = doc;
      // 桌面歌词等订阅方靠这个事件知道「当前歌词换了一份」
      if (MU.bus) MU.bus.emit('lyrics:doc', doc);
      // 已同步歌词没有译文：兜底触发译文补查（任何路径写进来的歌词都覆盖到）
      if (doc.synced && track && track.isRemote && track.lyricsRaw &&
          !doc.lines.some((l) => l.translation) &&
          MU.sources && MU.sources.ensureTranslation) {
        MU.sources.ensureTranslation(track);
      }
      this._syncTransBtn();
      // 很多音源对纯音乐只给一句「纯音乐，请欣赏」或留空：识别成纯音乐而不是「没有歌词」
      const bare = text.replace(/^(\[[^\]]*\]\s*)+/, '').trim();
      const pureText =
        /^(纯音乐|请欣赏|此歌曲为没有填词的纯音乐|instrumental)/i.test(bare) ||
        /没有填词的纯音乐|纯音乐.*请欣赏/.test(bare);
      if (!doc.synced || !doc.lines.length) {
        if (pureText || (track && track.instrumental)) {
          if (track) track.instrumental = true;
          this.renderEmpty('纯音乐', '请欣赏', 'instrumental');
          return;
        }
        if (track && track.lyricNetPending) {
          this.renderEmpty('正在查找歌词…', '音源没有返回歌词，正在问在线歌词库');
          return;
        }
        // 本地歌可以放 .lrc 文件补救，在线歌可以重新查一次
        const remote = track && track.isRemote;
        this.renderEmpty(
          remote ? '还没找到这首歌的歌词' : '这首歌还没有歌词',
          remote
            ? '可能是纯音乐，也可能暂时没收录。点下面可以重新找一次。'
            : '在歌曲旁边放一个同名 .lrc 文件，或把歌词写进标签',
          remote ? 'failed' : ''
        );
        return;
      }
      this.renderLines(this.doc);
      if (MU.lyricsFx) MU.lyricsFx.setLyrics(this.doc, this.track);
      if (MU.rhythm) MU.rhythm.onLyrics(this.track, this.doc);
      // 打开时先按当前播放位置把高亮定好，否则暂停状态下没有「当前句」，
      // 行高也全是缩小版，滚动位置会按错的尺寸算。
      const lead = MU.player && MU.player.audioLead ? MU.player.audioLead() : 0.05;
      const t = (MU.player.audio.currentTime || 0) + lead - (MU.state.lyricOffset || 0) / 1000;
      const idx = MU.lyricParser.activeIndex(this.doc.lines, t);
      this.updateLineStates(idx);
      this._curLine = idx;
      if (MU.lyricsFx) MU.lyricsFx.setActiveLine(this.lineEls[idx]);
      requestAnimationFrame(() => this.scrollToActive(true));
    }

    /* 清空歌词时保留节奏覆盖层与瀑布特效层：它们常驻在 stage 里，不能跟着歌词一起删 */
    clearStage() {
      this._stopScrollAnim();
      this._padTop = -1;
      this._padBot = -1;
      if (this.scrollBox) this.scrollBox.scrollTop = 0;
      this.scrollBox = null;
      for (const child of Array.from(this.stage.children)) {
        if (child.id !== 'rhythm' && child.id !== 'lyr-fx') child.remove();
      }
    }

    renderEmpty(title, desc, kind) {
      this.clearStage();
      this.doc = null;
      if (MU.bus) MU.bus.emit('lyrics:doc', null);
      if (MU.lyricsFx) MU.lyricsFx.setLyrics(null, this.track);
      this._syncTransBtn();
      // 第十一轮：去掉圆底玻璃卡片 —— 纯音乐用「左竖线 + 粗体纯音乐 + 大字距请欣赏」，
      // loading / failed 只留文字（failed 给带下划线的文字按钮），直接浮在虚化封面上
      const card = U.el('div', { class: 'lyr__none-card' });
      if (kind === 'instrumental') {
        card.dataset.kind = 'instrumental';
        card.appendChild(
          U.el('div', { class: 'lyr__none-inst' }, [
            U.el('i', { class: 'lyr__none-bar', 'aria-hidden': 'true' }),
            U.el('div', { class: 'lyr__none-inst-txt' }, [
              U.el('strong', { class: 'lyr__none-inst-t', text: title }),
              U.el('div', { class: 'lyr__none-inst-s', text: desc || '请欣赏' }),
            ]),
          ])
        );
        if (MU.rhythm && MU.state.rhythmAuto !== false) {
          card.appendChild(U.el('div', { class: 'lyr__none-hint', text: '即将进入节奏画面…' }));
        }
      } else {
        card.dataset.kind = kind || 'empty';
        card.appendChild(U.el('strong', { class: 'lyr__none-title', text: title }));
        if (desc) card.appendChild(U.el('div', { class: 'lyr__none-sub', text: desc }));
        if (kind === 'loading') {
          card.appendChild(U.el('div', { class: 'lyr__none-dots' }, [U.el('i'), U.el('i'), U.el('i')]));
        }
        if (kind === 'failed') {
          const btn = U.el('button', { class: 'lyr__none-btn', type: 'button', text: '重新找一次' });
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.retryLyric();
          });
          card.appendChild(btn);
        }
      }
      this.stage.appendChild(U.el('div', { class: 'lyr__none lyr__none--plain' }, [card]));
      this.scroller = null;
      this.lineEls = [];
      this.wordEls = [];
      // 纯音乐：告诉节奏画面「可以自动进来了」（原来只在有歌词文本时才触发）
      if (kind === 'instrumental' && MU.rhythm) {
        try { MU.rhythm.onLyrics(this.track, null); } catch (e) {}
      }
    }

    renderLines(doc) {
      this.clearStage();
      const scroller = U.el('div', { class: 'lyr__scroller' });
      this.lineEls = [];
      this.wordEls = [];

      doc.lines.forEach((line, i) => {
        const row = U.el('div', {
          class: 'lyr-line',
          // 时间码给「瀑布」版式用，::before 通过 attr() 取，不额外加节点
          dataset: { state: 'future', time: U.fmtTime(line.time || 0) },
        });
        const main = U.el('div', { class: 'lyr-line__main' });
        const words = [];

        if (line.words && line.words.length) {
          line.words.forEach((w, k) => {
            const span = U.el('span', { class: 'lyr-w' });
            span.dataset.ch = w.text;
            span.textContent = w.text;
            span.style.setProperty('--p', '0');
            span.style.setProperty('--i', String(k));
            main.appendChild(span);
            words.push({ el: span, t: w.t, d: w.d || 0.3, end: w.end != null ? w.end : null });
          });
        } else {
          // 没有逐词时间轴：按「英文单词 / 中文单字 / 标点」切块，
          // 不再按字符切 —— 按字符切时换行会把 dreamer 拆成 dre / amer。
          const text = String(line.text || '');
          const chars = Array.from(text);
          const per = Math.max(0.03, (line.end - line.time) / Math.max(1, chars.length));
          const tokens =
            text.match(/[A-Za-z0-9\u00C0-\u024F'’\-]+[ \t]*|[\u4e00-\u9fff]|[^\s]/gu) || chars;
          let cursor = 0;
          tokens.forEach((tk, k) => {
            const span = U.el('span', { class: 'lyr-w' });
            span.dataset.ch = tk;
            span.textContent = tk;
            span.style.setProperty('--p', '0');
            // 逐字入场动画按这个序号排延迟
            span.style.setProperty('--i', String(k));
            main.appendChild(span);
            const len = Math.max(1, Array.from(tk).length);
            words.push({ el: span, t: line.time + cursor * per, d: Math.max(0.03, len * per) });
            cursor += len;
          });
        }

        row.appendChild(main);

        if (line.translation && MU.state.showTranslation !== false) {
          const sub = U.el('div', { class: 'lyr-line__sub', text: line.translation });
          row.appendChild(sub);
        } else if (line.roman && MU.state.showRoman !== false) {
          // 没有译文时给音译留一行（日文/英文歌的假名或罗马音）
          const sub = U.el('div', { class: 'lyr-line__sub lyr-line__roman', text: line.roman });
          row.appendChild(sub);
        }

        row.dataset.index = String(i);
        row.addEventListener('click', () => {
          /* 触摸设备上「点歌词」是唤出工具条的手势（见 bindTopChrome），
             这里再跳一转就会一碰就跳歌。桌面保留点句子跳转。 */
          if (isCoarse()) return;
          MU.player.seek(line.time + (MU.state.lyricOffset || 0));
          if (!MU.player.playing) MU.player.play();
        });

        scroller.appendChild(row);
        this.lineEls.push(row);
        this.wordEls.push(words);
      });

      /* 包一层滚动盒子 .lyr__scroll：手机档由它负责纵向滚动（见 mobile.css §31.3）。
         舞台 .lyr__stage 的上下渐隐 mask 必须留在外层不滚动的元素上 —— mask 和滚动容器
         放在同一个元素上时，每滚动一帧都要把遮罩后的整个视口重新栅格化，
         实测 23 秒切句仍报 8 次 tile memory 超限；拆开后（或去掉 mask）归零。
         桌面档 .lyr__scroll 是普通 static div，不改变绝对定位 scroller 的包含块。 */
      const box = U.el('div', { class: 'lyr__scroll' });
      box.appendChild(scroller);
      this.stage.appendChild(box);
      this.scroller = scroller;
      this.scrollBox = box;
    }

    /* 第十一轮：歌词页开着时改 rAF 逐帧读 currentTime + 输出延迟补偿，
       切句/逐字不再等 45ms 的 player:time（平均晚 20~30ms，叠加 200ms 颜色过渡就是「追不上」）。
       onTime 只负责时间数字/进度条，开着时钟时不再重复做一遍高亮。 */
    _startSync() {
      if (this._clockOn) return;
      this._clockOn = true;
      const tick = () => {
        if (!this._clockOn) return;
        this._syncTick();
        this._clockRaf = requestAnimationFrame(tick);
      };
      this._clockRaf = requestAnimationFrame(tick);
    }

    _stopSync() {
      this._clockOn = false;
      if (this._clockRaf) cancelAnimationFrame(this._clockRaf);
      this._clockRaf = 0;
    }

    _syncTick() {
      if (!this.open || !this.doc || !this.doc.synced) return;
      const P = MU.player;
      if (!P || !P.audio) return;
      const lead = P.audioLead ? P.audioLead() : 0.05;
      const t = (P.audio.currentTime || 0) + lead - (MU.state.lyricOffset || 0) / 1000;
      const idx = MU.lyricParser.activeIndex(this.doc.lines, t);
      if (idx !== this._curLine) {
        this.updateLineStates(idx);
        this._curLine = idx;
        if (MU.lyricsFx) MU.lyricsFx.setActiveLine(this.lineEls[idx]);
        this.scrollToActive(false, idx);
      }
      if (idx >= 0) this.paintWords(idx, t);
    }

    onTime(current, duration) {
      if (duration > 0) {
        this.curEl.textContent = U.fmtTime(current);
        this.durEl.textContent = U.fmtTime(duration);
        if (this.tCurEl) this.tCurEl.textContent = U.fmtTime(current);
        if (this.tDurEl) this.tDurEl.textContent = U.fmtTime(duration);
        if (this.railFill) this.railFill.style.width = `${((current / duration) * 100).toFixed(2)}%`;
        if (this.wave) {
          this.wave.setDuration(duration);
          this.wave.setProgress(current / duration);
        }
      }
      if (this._clockOn) return;
      if (!this.doc || !this.doc.synced) return;
      // 加输出延迟提前量：耳机/扬声器出声比 currentTime 晚几十毫秒，
      // 不补的话高亮和滚动总是慢半拍（真机实测切句晚 70~130ms）
      const lead = MU.player && MU.player.audioLead ? MU.player.audioLead() : 0.05;
      const t = current + lead - (MU.state.lyricOffset || 0) / 1000;
      const idx = MU.lyricParser.activeIndex(this.doc.lines, t);

      if (idx !== this._curLine) {
        this.updateLineStates(idx);
        // 索引必须先落位再滚动：scrollToActive 读的是 this._curLine，
        // 先滚后写会让每一次切句都按「上一句」定位，整块歌词永久低一行。
        this._curLine = idx;
        if (MU.lyricsFx) MU.lyricsFx.setActiveLine(this.lineEls[idx]);
        this.scrollToActive(false, idx);
      }
      if (idx >= 0) this.paintWords(idx, t);
    }

    updateLineStates(idx) {
      // before the first stamp, still give the opening line focus
      const visual = idx < 0 ? 0 : idx;
      // 还没唱到第一句时算「开场」，各版式据此把整块歌词往下压一点
      this.stage.classList.toggle('is-intro', visual === 0);
      this.lineEls.forEach((row, i) => {
        let state;
        if (i === visual) state = 'current';
        else if (i < visual) state = 'past';
        else state = 'future';
        row.dataset.state = state;
        // 3D 深度用的距离：--lyr-d 是有符号行距（当前句 0，上下 ±6），
        // --lyr-ad 是它的绝对值，负责近大远小。transform 全在 CSS 里算，JS 只给数。
        const dist = Math.max(-6, Math.min(6, i - visual));
        if (row._lyrDist !== dist) {
          row._lyrDist = dist;
          row.style.setProperty('--lyr-d', String(dist));
          row.style.setProperty('--lyr-ad', String(Math.abs(dist)));
        }
        // 「提词」版式只留当前句和下一句，靠这个标记找到下一句
        row.classList.toggle('is-next', i === visual + 1);
      });
      // clear fills on future lines so replay looks right
      for (let i = idx + 1; i < this.wordEls.length; i++) {
        for (const w of this.wordEls[i]) {
          if (w._st != null && w._st !== 0) {
            w.el.style.setProperty('--p', '0');
            w._p = 0;
            w._st = 0;
            w._bumped = false;
            w.el.classList.remove('is-singing');
            w.el.classList.remove('is-sung');
          }
        }
      }
      // 手机档所有版式都做单行自适应：长句不再折成两行，按容器宽等比缩字号
      // （提词桌面的逐句缩小逻辑仍保留在 fitTeleLine）
      if (this._phoneFit()) {
        this.fitAllLines();
      } else if (this.style === 'tele') {
        // 提词：这句要是太长就缩字号，保证「一句就是一行」。
        // 必须等下一帧：这一行刚拿到 data-state，display:none 还没撤，现在量宽度是 0
        this.lineEls.forEach((row, i) => {
          if (i === visual) return;
          const m = row.querySelector('.lyr-line__main');
          if (m && m.style.fontSize) m.style.fontSize = '';
        });
        requestAnimationFrame(() => this.fitTeleLine(visual));
      }
    }

    _phoneFit() {
      try {
        return window.matchMedia(
          '(max-width: 600px), (pointer: coarse) and (max-width: 820px), (pointer: coarse) and (max-height: 500px)'
        ).matches;
      } catch {
        return false;
      }
    }

    /** 手机档：每句歌词单行显示，过长就按可用宽度缩字号（最低 8px，保证完整显示）。
        切句时只应该动「当前句/上一句」这两行 —— 以前每切一句都把所有行清空字号再量一遍，
        30 行同时改样式+强制布局，整列文字重新栅格化，3.5 倍屏上 WebView 来不及画就会
        先出半句、几百毫秒后才补齐（影院模式最明显）。这里按行缓存测量结果：
        行没换状态 / 屏宽没变就不碰它的样式。 */
    fitAllLines() {
      const landscape = window.innerWidth > window.innerHeight;
      const vw = window.innerWidth;
      for (const row of this.lineEls) {
        const m = row && row.querySelector && row.querySelector('.lyr-line__main');
        if (!m) continue;
        const cw = m.clientWidth;
        if (!cw) continue; // 提词里被隐藏的行量不到，等它成为当前句再量
        const state = row.dataset.state || 'future';
        // 词云当前句会被 CSS 放大（竖 1.22 / 横 1.3），可用宽度得先除回去
        const scale = this.style === 'cloud' && state === 'current' ? (landscape ? 1.3 : 1.22) : 1;
        const avail = cw / scale;
        const key = this.style + '|' + vw + '|' + landscape + '|' + state + '|' + Math.round(avail);
        let need = row._fitW;
        let base = row._fitBase;
        if (row._fitKey !== key || need == null) {
          // 只有状态/宽度变了的那一行才清空并重新量（每切一句只影响 2~3 行）
          m.style.fontSize = '';
          base = parseFloat(getComputedStyle(m).fontSize) || 20;
          need = m.scrollWidth;
          row._fitKey = key;
          row._fitBase = base;
          row._fitW = need;
          if (need <= avail + 1) continue;
        }
        if (need > avail + 1) {
          const s = Math.max(8, Math.floor((base * avail) / need * 100) / 100) + 'px';
          if (m.style.fontSize !== s) m.style.fontSize = s;
        } else if (m.style.fontSize) {
          m.style.fontSize = '';
        }
      }
    }

    /* 提词版式的字号自适应。
       固定字号时，长句会被容器切成两段；换到下一句行高又变回去，
       整块跟着上下跳 —— 所以按「一行放得下」反算字号：
       量出这句在基准字号下的自然宽度，按容器宽等比缩，留一个下限。 */
    fitTeleLine(idx) {
      const row = this.lineEls[idx];
      if (!row) return;
      const el = row.querySelector('.lyr-line__main');
      if (!el) return;
      if (!row.clientWidth) return; // 这行还没显示（提词里非当前行是 display:none）

      // 主行本来带 font-size 的弹簧过渡，量之前必须关掉，否则量到的是过渡中间值
      el.style.transition = 'none';
      el.style.fontSize = '';
      void el.offsetWidth; // 强制布局，拿到基准字号下的真实宽度
      const base = parseFloat(getComputedStyle(el).fontSize) || 92;
      const avail = Math.max(260, row.clientWidth - 6);
      const need = el.scrollWidth;
      if (need > avail) {
        // 手机窄屏长英文句需要比桌面更强的缩小幅度：以前下限 22px，
        // 354px 宽的长句即使缩到 22px 仍会超出容器被裁掉（实测 sw 509 > cw 326）。
        const phone = !!(window.matchMedia && window.matchMedia('(max-width: 600px), (pointer: coarse)').matches);
        const minFs = phone ? 12 : 22;
        el.style.fontSize = Math.max(minFs, Math.floor((base * avail) / need)) + 'px';
      }
      // 下一帧把过渡还回去，别影响别的版式复用这个元素
      requestAnimationFrame(() => {
        el.style.transition = '';
      });
    }

    /** 唱到这个字：轻轻上浮再落回。
        只做位移、不做缩放 —— scale 会让字形被光栅化后再缩放，边缘发虚，
        同时挤压相邻字，看起来像在「抖」。两段缓动：上去快、回落慢，
        比一条 overshoot 曲线更像自然的弹起。 */
    _bumpWord(el) {
      if (!el || typeof el.animate !== 'function') return;
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      /* 触屏（安卓 WebView）：逐字 transform 跳动会让每个字在 380ms 里变成独立合成层，
         切句/逐字时旧层销毁新层重栅格，真机实测当前句会先缺半句再补齐（影院最明显）。
         发光仍由 .is-singing 的 color / text-shadow 过渡承担；仅桌面指针设备保留跳动。 */
      if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return;
      try {
        if (el._bump) el._bump.cancel();
      } catch {}
      // 幅度收在 0.05em（第十四轮：原来 0.09em/260ms 像弹球，用户觉得生硬）：
      // 62px 的影院行约 3px，24px 的词云约 1.2px；380ms、上去柔和回落更缓，只像轻轻「浮一下」。
      el._bump = el.animate(
        [
          { transform: 'translateY(0)', offset: 0, easing: 'cubic-bezier(0.25, 0.6, 0.35, 1)' },
          { transform: 'translateY(-0.05em)', offset: 0.32, easing: 'cubic-bezier(0.4, 0, 0.25, 1)' },
          { transform: 'translateY(0)', offset: 1 },
        ],
        { duration: 380, fill: 'none' }
      );
    }

    paintWords(idx, t) {
      const words = this.wordEls[idx];
      if (!words) return;
      const line = this.doc.lines[idx];
      let singingMarked = -1;

      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const next = words[i + 1];
        // 有逐词时间戳（TTML/YRC/QRC）就按词自己的时长填完；
        // 只有行级时间的旧 LRC 才用「下一词起点」兜底。词后留白不拖长填色。
        const ownEnd = w.end != null ? w.end : w.t + (w.d || 0.3);
        const end = next ? Math.min(next.t, Math.max(ownEnd, w.t + 0.03)) : ownEnd;
        let p;
        if (t >= end) p = 1;
        else if (t <= w.t) p = 0;
        else p = (t - w.t) / Math.max(0.02, end - w.t);

        // 三态：0 未唱 / 1 正在唱（亮起 + 光晕）/ 2 已唱（.is-sung）
        // 不再写 --p：字内渐变裁切（background-clip:text）在合成状态下会整字丢掉，
        // 现在 CSS 只用颜色切状态（见 lyrics.css 的 .is-sung / .is-singing 注释）。
        const st = p >= 1 ? 2 : p > 0 ? 1 : 0;
        if (w._st !== st) {
          w._st = st;
          w.el.classList.toggle('is-sung', st === 2);
          w.el.classList.toggle('is-singing', st === 1);
        }

        // 唱到这个字的瞬间：往上跳一下（只跳一次，--p 回到 0 才允许再跳）。
        // 阈值取 0.2 而不是刚跨过 0：字要先亮起来再弹，否则看到的是「暗字往上蹦」，
        // 因果断了就显得生硬；0.2 大约是该字唱完 1/5，视觉上已经明显变亮。
        if (st === 0) w._bumped = false;
        else if (st === 1 && p >= 0.2 && !w._bumped) {
          w._bumped = true;
          this._bumpWord(w.el);
        }
        if (st === 1) singingMarked = i;
      }
      // 之前唱过的行补成已唱态（seek 跳转 / 切句后上一句）
      for (let i = 0; i < idx; i++) {
        const ws = this.wordEls[i];
        if (!ws || !ws.length || ws[0]._st === 2) continue;
        for (const w of ws) {
          w.el.style.setProperty('--p', '1');
          w._p = 1;
          w._st = 2;
          w.el.classList.remove('is-singing');
          w.el.classList.add('is-sung');
        }
      }
    }

    /** 手机档：滚动改交给 .lyr__stage 自己（原生 scrollTop），只栅格化视口内的几行。 */
    isPhoneScroll() {
      return !!(
        window.matchMedia &&
        window.matchMedia(
          '(max-width: 600px), (pointer: coarse) and (max-width: 820px), (pointer: coarse) and (max-height: 500px)'
        ).matches
      );
    }

    _scrollAnchor() {
      let a = parseFloat(getComputedStyle(this.stage).getPropertyValue('--lyr-anchor'));
      if (!isFinite(a) || a <= 0 || a >= 1) a = 0.5;
      return a;
    }

    _stopScrollAnim() {
      if (this._scrollRaf) cancelAnimationFrame(this._scrollRaf);
      this._scrollRaf = 0;
      this._scrolling = false;
      clearTimeout(this._settleTimer);
      this._scrollSeq++;
    }

    scrollToActive(instant, idxArg) {
      if (!this.scroller || !this.lineEls.length) return;
      const idx = Math.max(0, idxArg === undefined ? this._curLine : idxArg);
      const row = this.lineEls[idx];
      if (!row) return;
      if (this.isPhoneScroll()) {
        this._scrollPhone(idx, instant);
        return;
      }
      const offset = row.offsetTop + row.offsetHeight / 2;
      if (instant) this.scroller.style.transition = 'none';
      this.scroller.style.transform = `translate3d(0, ${-offset}px, 0)`;
      if (instant) requestAnimationFrame(() => {
        if (this.scroller) this.scroller.style.transition = '';
      });
      this.settleScroll(idx, instant);
    }

    /** 原生滚动版定位（手机档，见 mobile.css §31.3 的注释）。
        滚动容器是 .lyr__stage：当前行中心落在舞台高度 × --lyr-anchor 的锚点处。
        首尾用 scroller 的 padding 留出锚点空间，让第一句和最后一句也能停到锚点。
        切句时平滑滚 300ms（自写 rAF：ease-out cubic），instant/距离太远直接到位。
        整列不再是一个合成层 → 切句只重画视口内的行，避免 GPU tile 超限漏字。 */
    _scrollPhone(idx, instant) {
      const stage = this.stage;
      const box = this.scrollBox;
      const scroller = this.scroller;
      const row = this.lineEls[idx];
      const h = stage.clientHeight;
      if (!h || !row || !box) return;
      const anchor = this._scrollAnchor();
      const padTop = Math.round(h * anchor);
      const padBot = Math.round(h * (1 - anchor));
      if (this._padTop !== padTop || this._padBot !== padBot) {
        this._padTop = padTop;
        this._padBot = padBot;
        scroller.style.paddingTop = padTop + 'px';
        scroller.style.paddingBottom = padBot + 'px';
      }
      const target = Math.max(0, Math.round(row.offsetTop + row.offsetHeight / 2 - h * anchor));
      this._stopScrollAnim();
      const from = box.scrollTop;
      const finish = () => {
        this._scrolling = false;
        this._scrollRaf = 0;
        const r2 = this.lineEls[idx];
        if (!r2) return;
        const t2 = Math.max(0, Math.round(r2.offsetTop + r2.offsetHeight / 2 - stage.clientHeight * this._scrollAnchor()));
        if (Math.abs(t2 - box.scrollTop) > 2) box.scrollTop = t2;
      };
      const gap = Math.abs(target - from);
      if (instant || gap > h * 6) {
        box.scrollTop = target;
        finish();
      } else if (gap > 1 && gap <= h * 0.35) {
        /* 相邻一两句的短滚动直接落位：rAF 逐帧改 scrollTop 会让 WebView 在滚动中
           把刚露出的文字 tile 先画一半（真机实录：影院模式切句先出半句、几百毫秒补齐）。
           超过 0.35 屏的远距离跳转仍走下面的缓动，保持柔和感。 */
        box.scrollTop = target;
        finish();
      } else if (Math.abs(target - from) > 1) {
        const t0 = performance.now();
        /* 第十四轮：200ms ease-out-cubic 起步太冲（一下就蹿过去），切句显得硬。
           改「短距离 240ms、远距离最多 360ms，easeInOutCubic 两头软」：
           起步缓一点、收尾也软，高亮依然在切句当帧亮，滚动只是柔和地把当前句带到锚点。 */
        const dist = Math.abs(target - from);
        const dur = Math.min(360, Math.max(240, 190 + dist * 0.35));
        const tick = (now) => {
          const p = Math.min(1, (now - t0) / dur);
          const e = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
          box.scrollTop = from + (target - from) * e;
          if (p < 1) {
            this._scrollRaf = requestAnimationFrame(tick);
          } else {
            this._scrollRaf = 0;
            finish();
          }
        };
        this._scrolling = true;
        this._scrollRaf = requestAnimationFrame(tick);
      } else {
        finish();
      }
      this.settleScroll(idx, instant);
    }

    /**
     * 行高不再走 font-size 过渡（切句瞬时到位），scrollToActive 读到的 offset 就是最终位置。
     * 这里只留一次兜底重算：防字体 / 换行晚一拍落地导致位置差几像素。
     * 手机档按当前模式重算 stage.scrollTop；桌面档仍按 scroller 的 transform。
     */
    settleScroll(idx, instant) {
      clearTimeout(this._settleTimer);
      const token = ++this._scrollSeq;
      const run = () => {
        if (token !== this._scrollSeq || !this.scroller) return;
        const row = this.lineEls[idx];
        if (!row) return;
        if (this.isPhoneScroll()) {
          if (this._scrolling) return; // 平滑滚动还没结束，finish() 会再对齐
          const h = this.stage.clientHeight;
          const box = this.scrollBox;
          if (!h || !box) return;
          const target = Math.max(0, Math.round(row.offsetTop + row.offsetHeight / 2 - h * this._scrollAnchor()));
          if (Math.abs(target - box.scrollTop) <= 2) return;
          box.scrollTop = target;
          return;
        }
        const offset = row.offsetTop + row.offsetHeight / 2;
        const next = `translate3d(0, ${-offset}px, 0)`;
        if (this.scroller.style.transform === next) return;
        if (instant) this.scroller.style.transition = 'none';
        this.scroller.style.transform = next;
        if (instant) requestAnimationFrame(() => { if (this.scroller) this.scroller.style.transition = ''; });
      };
      this._settleTimer = setTimeout(run, instant ? 60 : 140);
    }
  }

  MU.LyricsView = LyricsView;
})();
