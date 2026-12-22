/* ============================================================
   app.js — wiring
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;
  const $ = U.$;
  const api = window.muonium;

  /* ==================== 视图过渡 ====================
     原生 View Transitions（Chrome 111+，安卓 WebView 跟 Chrome 走）：
     切换前浏览器给旧内容拍一张快照，我们换完 DOM 再拍新的，中间由它做过渡。
     零依赖、不引库；不支持的浏览器直接执行，行为与改造前一致。

     为什么不选 motion / GSAP：项目现在是零依赖，那两个进来 30~50KB，
     而且它们做的是「元素动画」，做不了「整页快照交叉」—— 换页时旧内容还在，
     新内容已经建好，用 CSS transition 是拼不出来的。 */
  const VT = (function () {
    const supported = typeof document.startViewTransition === 'function';
    let running = false;

    /** 把一次同步 DOM 变更包进过渡；过渡进行中再调用就直接执行，避免互相打断 */
    function run(fn, opts) {
      /* 竖屏手机不做整页快照过渡：快照层会盖住固定底栏/播放条（切页瞬间卡片图标
         压在导航上），多层 backdrop-filter 一起栅格化还会掉帧。直接换页更跟手。 */
      const phonePortrait =
        window.matchMedia(
          '(orientation: portrait) and (max-width: 600px), ' +
            '(orientation: portrait) and (pointer: coarse) and (max-width: 820px)'
        ).matches;
      if (!supported || running || phonePortrait || (opts && opts.skip)) return fn();
      running = true;
      let out;
      try {
        const t = document.startViewTransition(() => {
          out = fn();
        });
        const done = () => {
          running = false;
        };
        t.finished.then(done, done);
        t.ready.catch(function () {});
        t.updateCallbackDone.catch(function () {});
      } catch (e) {
        running = false;
        return fn();
      }
      return out;
    }

    /** 主题切换：从点击点开始圆形扩散（Material You / Telegram 那套）
        手机档不走整页快照（View Transition 会把整页含玻璃模糊层重新栅格化 → 明显卡一下）。
        也不再创建 .theme-veil 全屏色块：它会把刚换好颜色的界面（包括歌词层）整块盖住 300ms，
        看起来就是「闪一下 / 白屏 / 黑屏」。现在立刻换色，只在点击处散开一圈很淡的柔光
        （不遮文字、不占布局，独立合成层只动 transform / opacity），散完自己消失。 */
    function theme(apply, origin) {
      const root = document.documentElement;
      const phoneLike =
        !supported ||
        (window.matchMedia &&
          window.matchMedia('(pointer: coarse), (max-width: 600px)').matches);
      const x0 = origin && origin.x != null ? origin.x : window.innerWidth - 46;
      const y0 = origin && origin.y != null ? origin.y : 46;
      if (phoneLike) {
        apply();
        /* 歌词页是全屏深底：任何盖在上面的光晕都会被看成「白屏闪一下」。
           这里直接换色，一个覆盖层都不建（2026-12-19 真机复测要求）。 */
        const inLyrics = !!(
          document.body.classList.contains('lyr-open') ||
          (document.querySelector && document.querySelector('#lyr.is-open'))
        );
        if (inLyrics) return;
        try {
          const prev = document.querySelector('.theme-glow');
          if (prev) prev.remove();
          const glow = document.createElement('div');
          glow.className = 'theme-glow';
          glow.setAttribute('aria-hidden', 'true');
          const big = Math.round(Math.max(window.innerWidth, window.innerHeight) * 0.92);
          glow.style.cssText =
            'position:fixed;z-index:9999;pointer-events:none;' +
            'left:' + x0 + 'px;top:' + y0 + 'px;' +
            'width:' + big + 'px;height:' + big + 'px;margin:' + -big / 2 + 'px 0 0 ' + -big / 2 + 'px;' +
            'border-radius:50%;will-change:transform,opacity;' +
            'background:radial-gradient(circle, rgba(255,255,255,.28) 0%, rgba(255,255,255,.10) 34%, rgba(255,255,255,0) 68%);' +
            'opacity:0;transform:scale(.22);' +
            'transition:transform 560ms cubic-bezier(.22,.8,.32,1),opacity 360ms ease-out;';
          document.body.appendChild(glow);
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              glow.style.transform = 'scale(1)';
              glow.style.opacity = '0.8';
              setTimeout(() => {
                glow.style.opacity = '0';
              }, 240);
            });
          });
          setTimeout(() => glow.remove(), 900);
        } catch (e) {}
        return;
      }
      if (!supported) {
        apply();
        return;
      }
      const x = origin && origin.x != null ? origin.x : window.innerWidth - 46;
      const y = origin && origin.y != null ? origin.y : 46;
      // 半径取到最远的那个角，圆一定盖满全屏
      const r = Math.hypot(
        Math.max(x, window.innerWidth - x),
        Math.max(y, window.innerHeight - y)
      );
      root.style.setProperty('--vt-x', x + 'px');
      root.style.setProperty('--vt-y', y + 'px');
      root.style.setProperty('--vt-r', Math.ceil(r) + 'px');
      root.classList.add('vt-theme');
      try {
        const t = document.startViewTransition(apply);
        const done = function () {
          root.classList.remove('vt-theme');
        };
        t.finished.then(done, done);
      } catch (e) {
        root.classList.remove('vt-theme');
        apply();
      }
    }

    return { run: run, theme: theme, supported: supported };
  })();
  MU.transition = VT;

  /* ==================== 液态玻璃：边缘折射 ====================
     Chromium 138 的 backdrop-filter 能吃 url(#svgfilter)，真机实测确认过
     （条纹背景在挂 feDisplacementMap 的方块里被真实弯折），所以这圈边缘
     折射是真做的，不是画一条白边。

     三个开源实现给的参数，这轮照抄并改写（都核过源码/README）：
       yichen08092025/liquid-glass  位移图 = 圆角矩形 SDF，边缘 7% 内位移，
                                    R/G 编码法线，backdrop-filter: url() 应用
       rizzytoday/liquid-glass      Canvas 生成贴图，三通道错开 scale 做色散
       archisvaze/liquid-glass      可调 IOR / bezel，边缘高光+内外阴影分层

     两个关键结论，解释了之前为什么一直「糊」：
       ① backdrop blur 只要 3~4px。让人看出是玻璃的是边缘折射，不是模糊；
          模糊超过 8px 就是磨砂塑料，背后的封面细节全没了 → 通透感消失。
       ② color-interpolation-filters 必须是 sRGB，否则线性空间把中性灰 128
          解释成一次恒定偏移，整块玻璃被整体推歪。

     贴图按元素尺寸现算（底栏 456×56、播放条 456×58 的圆角半径也不同），
     尺寸变了用 ResizeObserver 重建；尺寸没变时直接复用。 */
  const GLASS_SDF_CACHE = new Map();

  /** 圆角矩形有符号距离：内部为负 */
  function glassSdf(x, y, w, h, r) {
    const hx = w / 2;
    const hy = h / 2;
    const qx = Math.abs(x - hx) - (hx - r);
    const qy = Math.abs(y - hy) - (hy - r);
    const ax = Math.max(qx, 0);
    const ay = Math.max(qy, 0);
    return Math.sqrt(ax * ax + ay * ay) + Math.min(Math.max(qx, qy), 0) - r;
  }

  /** 位移图：边缘 band 内沿法线向内推，中间纯中性灰（不位移） */
  function buildLensMap(w, h, radius, lite) {
    const key = w + 'x' + h + 'r' + radius + (lite ? 'l' : '');
    if (GLASS_SDF_CACHE.has(key)) return GLASS_SDF_CACHE.get(key);

    /* 第一版 band 只有 16%（底栏 9px）、强度 t² 衰减，真实位移只有
       几像素且集中在最外 3px 里 —— 盖在淡色封面上根本看不出弯折，
       于是单颗白 tint + 白描边仍像「透明塑料」。
       带宽拉到 28%（底栏约 16px）、强度改线性，边缘一圈的色块
       才会真正被压弯，和玻璃透镜一致。 */
    /* 大面板走 lite 时保持窄带 + 平方衰减：318×665 的弹层滚动
       实测强贴图会从 59 掉到 54fps，小尺寸底栏才用宽带动效果。 */
    const band = lite
      ? Math.min(20, Math.max(7, Math.min(w, h) * 0.16))
      : Math.min(24, Math.max(9, Math.min(w, h) * 0.28));
    const cv = document.createElement('canvas');
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext('2d');
    if (!ctx) return '';
    const img = ctx.createImageData(w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const depth = -glassSdf(x + 0.5, y + 0.5, w, h, radius);
        let t = 1 - depth / band;
        if (t <= 0) {
          d[i] = 128;
          d[i + 1] = 128;
          d[i + 2] = 128;
          d[i + 3] = 255;
          continue;
        }
        if (t > 1) t = 1;
        /* 法线用数值梯度求，再取反 = 朝玻璃内部采样 */
        const gx =
          glassSdf(x + 1.5, y + 0.5, w, h, radius) - glassSdf(x - 0.5, y + 0.5, w, h, radius);
        const gy =
          glassSdf(x + 0.5, y + 1.5, w, h, radius) - glassSdf(x + 0.5, y - 0.5, w, h, radius);
        const len = Math.sqrt(gx * gx + gy * gy) || 1;
        const k = (lite ? t * t : t) * 0.5;
        d[i] = Math.round(128 - (gx / len) * k * 127);
        d[i + 1] = Math.round(128 - (gy / len) * k * 127);
        d[i + 2] = 128;
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const url = cv.toDataURL('image/png');
    GLASS_SDF_CACHE.set(key, url);
    return url;
  }

  /* lite = 大面积面板（弹层/音源面板）。三通道折射要每帧跑 3 次全区域位移采样，
     320×665 的弹层滚动实测只有 30fps；单通道位移能到 60fps，边缘弯折照样有，
     只是少了那一点点彩边。底栏/播放条很小，保留三通道色散。 */
  function buildGlassFilter(el, id, lite) {
    /* 用布局尺寸而不是 getBoundingClientRect：弹层进场是 scale(.94→1)，
       过渡中量到的是缩放后的框，贴图会和最终尺寸对不上。 */
    const w = Math.round(el.offsetWidth);
    const h = Math.round(el.offsetHeight);
    if (w < 24 || h < 16) return;

    const cs = getComputedStyle(el);
    const radius = Math.min(
      Math.round(parseFloat(cs.borderTopLeftRadius) || 12),
      Math.round(Math.min(w, h) / 2)
    );
    const stamp = w + 'x' + h + 'r' + radius + (lite ? 'l' : '');
    if (el.dataset.lgStamp === stamp) return;

    const map = buildLensMap(w, h, radius, lite);
    if (!map) return;
    el.dataset.lgStamp = stamp;

    const NS = 'http://www.w3.org/2000/svg';
    let svg = document.getElementById('glass-defs');
    if (!svg) {
      svg = document.createElementNS(NS, 'svg');
      svg.id = 'glass-defs';
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('style', 'position:absolute;width:0;height:0;overflow:hidden');
      document.body.appendChild(svg);
    }
    const fid = 'lgf-' + id;
    const old = document.getElementById(fid);
    if (old) old.remove();

    /* feDisplacementMap 的实际位移 ≈ scale × 0.25（线性强度贴图贴边处）。
       底栏 56px 高 → scale 38 → 贴边约 9.4px，加上 16px 的渐变带，
       既能看见封面/文字在边缘被压弯，又不会把内容搅乱。
       色散通道只错开 5/10：错太多圆角会出明显彩虹边。 */
    const scale = lite
      ? Math.round(Math.min(34, Math.max(14, Math.min(w, h) * 0.5)))
      : Math.round(Math.min(44, Math.max(16, Math.min(w, h) * 0.68)));
    const f = document.createElementNS(NS, 'filter');
    f.id = fid;
    f.setAttribute('x', '-12%');
    f.setAttribute('y', '-16%');
    f.setAttribute('width', '124%');
    f.setAttribute('height', '132%');
    f.setAttribute('color-interpolation-filters', 'sRGB');
    const image =
      "<feImage href='" + map + "' x='0' y='0' width='" + w + "' height='" + h +
      "' preserveAspectRatio='none' result='m'/>";
    const disp = (s, r) =>
      "<feDisplacementMap in='SourceGraphic' in2='m' scale='" + s +
      "' xChannelSelector='R' yChannelSelector='G'" + (r ? " result='" + r + "'" : '') + '/>';
    if (lite) {
      f.innerHTML = image + disp(scale, '');
    } else {
      /* 三通道错开几个像素：边缘会出现一层很淡的彩边（色散），
         苹果那层「玻璃有厚度」的错觉有一半来自它。 */
      f.innerHTML =
        image +
        disp(scale, 'd0') +
        "<feColorMatrix in='d0' type='matrix' values='1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0' result='cr'/>" +
        disp(scale + 5, 'd1') +
        "<feColorMatrix in='d1' type='matrix' values='0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 1 0' result='cg'/>" +
        disp(scale + 10, 'd2') +
        "<feColorMatrix in='d2' type='matrix' values='0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 1 0' result='cb'/>" +
        "<feBlend in='cr' in2='cg' mode='screen' result='rg'/>" +
        "<feBlend in='rg' in2='cb' mode='screen'/>";
    }
    svg.appendChild(f);
    el.style.setProperty('--lgf', 'url(#' + fid + ')');
  }

  /* 折射每帧要做三次位移采样，低端机会掉到 30fps。默认按硬件判断，
     用户可以在设置里强开/强关（store 里 null = 跟随这里）。 */
  function refractAuto() {
    try {
      const cores = navigator.hardwareConcurrency || 8;
      const mem = navigator.deviceMemory || 6;
      return cores >= 6 && mem >= 4;
    } catch (e) {
      return true;
    }
  }

  /* 折射目标：底栏/播放条常驻，弹层和音源面板按需出现（音源面板每次打开都新建）。
     每次 build 重新扫一遍，新元素挂一个 ResizeObserver —— 面板内容变高
     （二维码出来、切了音源卡）就自动重建贴图。 */
  const GLASS = { seen: new WeakSet() };

  function glassTargets() {
    return [
      [document.querySelector('.rail'), 'rail', false],
      [document.querySelector('.playbar'), 'playbar', false],
      [document.querySelector('#modal'), 'modal', true],
      [document.querySelector('.srcpanel'), 'srcpanel', true],
    ].filter((t) => t[0]);
  }

  function glassBuild() {
    if (document.documentElement.dataset.refract !== '1') return;
    for (const [el, id, lite] of glassTargets()) {
      if (window.ResizeObserver && !GLASS.seen.has(el)) {
        GLASS.seen.add(el);
        const ro = new ResizeObserver(() => {
          if (document.documentElement.dataset.refract !== '1') return;
          try {
            buildGlassFilter(el, id, lite);
          } catch (e) {
            /* 单块失败不影响别的 */
          }
        });
        ro.observe(el);
      }
      try {
        buildGlassFilter(el, id, lite);
      } catch (e) {
        /* 单块失败不影响另一块 */
      }
    }
  }

  function prefersReducedTransparency() {
    try {
      return !!(window.matchMedia && window.matchMedia('(prefers-reduced-transparency: reduce)').matches);
    } catch (e) {
      return false;
    }
  }

  /** 折射开关：关掉只改 data-refract，CSS 里那层「没有折射的玻璃」照旧生效。
      系统开了「减少透明度」时强制关掉，并把偏好写到 html 上供 CSS/调试用。 */
  function applyGlassPref() {
    const pref = MU.state ? MU.state.glassRefract : null;
    const reduce = prefersReducedTransparency();
    document.documentElement.dataset.transparency = reduce ? 'reduce' : '';
    const on = reduce ? false : pref == null ? refractAuto() : !!pref;
    document.documentElement.dataset.refract = on ? '1' : '0';
    if (on) glassBuild();
  }

  function initGlass() {
    try {
      const mqT = window.matchMedia('(prefers-reduced-transparency: reduce)');
      const mqC = window.matchMedia('(prefers-contrast: more)');
      const sync = () => {
        document.documentElement.dataset.contrast = mqC.matches ? 'more' : '';
        applyGlassPref();
      };
      if (mqT.addEventListener) mqT.addEventListener('change', sync);
      if (mqC.addEventListener) mqC.addEventListener('change', sync);
      sync();
    } catch (e) {}
    if (!U.isPhoneLayout || !U.isPhoneLayout()) return;
    try {
      /* 语法支持不代表渲染支持，但这条在目标 WebView 上是 true；
         真不支持时 filter 会被整条忽略，玻璃退回 CSS 里那层。 */
      if (!CSS.supports('backdrop-filter', 'url(#probe)')) return;
    } catch (e) {
      return;
    }
    applyGlassPref();
    window.addEventListener('orientationchange', () => setTimeout(glassBuild, 380));
  }
  MU.glass = { apply: applyGlassPref, rebuild: glassBuild, auto: refractAuto };

  const app = {
    view: 'home',
    query: '',
    album: null,
    ready: false,
  };

  /* ==================== boot ==================== */
  async function boot() {
    await MU.store.load();

    // theme
    document.documentElement.dataset.theme = MU.state.theme || 'light';
    document.documentElement.dataset.dockTheme = MU.state.dockTheme === 'frost' ? 'frost' : 'glass';
    syncThemeButton();
    if (MU.state.reduceMotion) document.documentElement.style.setProperty('--dur-4', '1ms');

    MU.island = new MU.Island();
    MU.player = new MU.Player();
    MU.lyricsView = new MU.LyricsView();

    MU.player.mode = MU.state.playMode || 'sequential';
    MU.player.volume = MU.state.volume != null ? MU.state.volume : 0.8;
    MU.player.muted = !!MU.state.muted;
    MU.player.audio.volume = MU.player.muted ? 0 : MU.player.volume;
    syncPlaybarVolume();
    syncModeButton();

    bindTitlebar();
    bindPlaybar();
    bindMini();
    bindDeskLyric();
    bindRail();
    bindScrollbarHint();
    bindVisibilityMode();
    bindLibraryEvents();
    bindKeyboard();
    bindCompact();
    initMobileTabs();
    if (MU.tablet) MU.tablet.init();
    initGlass();
    /* 主界面固定竖屏（第十一轮：删掉横屏主界面后，横屏主界面代码整段移除，
       启动先把方向锁到竖屏；歌词页进入时再按歌词页姿态临时改锁）。 */
    if (document.documentElement.dataset.shell === 'android') {
      const api = window.muonium;
      /* 手机固定竖屏；平板（Round16）交给重力，才能转出三栏横屏 */
      const rest = MU.tablet && MU.tablet.isDeviceTablet && MU.tablet.isDeviceTablet() ? 'sensor' : 'portrait';
      if (api && api.orientationLock) api.orientationLock(rest);
    }
    /* 安卓返回键（MainActivity 用 evaluateJavascript 问一句）：
       先让页面收一层，页面说「我不管」才真的退出应用。 */
    window.__muBack = closeTopLayer;
    bindDrop();
    bindContextMenu();
    bindModal();

    /* 音源：先把插件列表读进来，activeId() 才知道「当前是哪一家」。
       顺序反过来会把用户选好的音源当成已卸载插件清掉——之前登录网易云后
       侧栏还挂着酷狗，就是这个原因。 */
    if (MU.sources && MU.sources.available()) {
      MU.sources.init(false).then(() => {
        MU.sources.activeId();
        syncLikeCapability();
        renderAccount();
      });
    } else {
      renderAccount();
    }

    // 切换/登录音源：账号卡、当前页、喜欢缓存与首页推荐全部跟着换
    MU.bus.on('source:active', () => {
      if (MU.sources) {
        MU.sources.invalidateLiked();
        MU.sources.dropDiscoveryCache();
        MU.sources.forgetLogin();
      }
      syncLikeCapability();
      renderAccount();
      if (app.ready) render();
    });

    // first paint
    const params = new URLSearchParams(location.search);
    if (params.get('demo') === '1') MU.library.loadDemo();
    // 旧版本只存 id 不存快照，那些记录查不出来还占着位置，先清掉
    MU.library.dropOrphanRemote();
    render();
    if (params.get('view')) navigate(params.get('view'));
    if (params.get('play') === '1' && MU.library.lib.tracks.length) {
      const first = MU.library.lib.tracks.find((t) => t.isDemo) || MU.library.lib.tracks[0];
      setTimeout(() => {
        MU.views.playTrackIn(first, MU.library.lib.tracks.filter((t) => t.isDemo).length ? MU.library.lib.tracks.filter((t) => t.isDemo) : MU.library.lib.tracks);
      }, 260);
    }
    if (params.get('lyrics') === '1') {
      setTimeout(() => MU.lyricsView.openStage(), 1100);
    }
    if (params.get('style')) {
      setTimeout(() => MU.lyricsView.setStyle(params.get('style')), 1300);
    }

    /* 即使没有本地文件夹也要恢复上次那首：在线曲目的续播位置同样存在
       state.positions 里，之前卡在「有 folders」这个条件上，只听在线歌就
       永远走不到 restoreLastTrack。 */
    if (api && (api.isElectron || api.canPickFolder)) {
      MU.library.restore().then(() => {
        render();
        restoreLastTrack();
      });
    } else {
      MU.island.notify('Muonify 已就绪', 'info');
    }

    app.ready = true;
    maybeShowOnboard();
  }

  function restoreLastTrack() {
    const id = MU.state.lastTrack;
    /* 进度只对「上次那首」有效：旧版本给每首都存过位置，重启后听了别的歌
       再点回来还会接着旧位置播。这里只留下 lastTrack，其余一律作废。 */
    if (MU.state.positions) {
      for (const k of Object.keys(MU.state.positions)) {
        if (!id || k !== id) delete MU.state.positions[k];
      }
    }
    if (!id) return;
    const track = MU.library.findTrack(id);
    if (!track) return;
    // stage it without autoplay
    MU.player.current = track;
    // 在线曲目要现取流，这里只恢复信息；播放时 play() 会补一次 load
    if (!track.isRemote) {
      MU.player.audio.src = track.url;
      MU.player._loadedId = track.id;
    }
    /* 队列也要一并还原：只恢复 current 的话，这首放完 next() 会因为队列为空
       直接停住，表现就是「重启后听完不跳下一首」。只存 id，用 findTrack 还原。 */
    const rawQueue = Array.isArray(MU.state.queue) ? MU.state.queue : [];
    const ids = rawQueue.map((x) => (typeof x === 'string' ? x : x && x.id)).filter(Boolean);
    let queue = ids.map((qid) => MU.library.findTrack(qid)).filter(Boolean);
    // 老版本没存过队列：用最近播放兜底，免得升级后的第一次仍然听完就停
    if (!queue.length && typeof MU.library.recentTracks === 'function') queue = MU.library.recentTracks();
    if (queue.length) {
      let at = queue.findIndex((t) => t && t.id === track.id);
      if (at < 0) {
        queue.unshift(track);
        at = 0;
      }
      MU.player.setQueue(queue, at);
    }
    MU.bus.emit('player:track', track);
    const pos = MU.state.positions && MU.state.positions[id];
    const dur = Number(track.duration) || 0;
    // 停在结尾的不算进度，否则恢复出来一按播放就跳下一首；听过一会儿就恢复
    if (pos > 0.5 && (!dur || pos < dur - 4)) {
      MU.player._pendingSeek = pos;
      /* 还没 load 音频时不会走 player:time，底部进度条会停在 0:00。
         单独发一个 restore 事件，只让播放条把上次的位置画出来。 */
      MU.bus.emit('player:restore', { current: pos, duration: dur || Number(track.duration) || 0 });
    }
  }

  /* 最小化 / 隐藏时降级：挂上 is-background，把 17 处 backdrop-filter 和循环动画
     停掉（主进程同时会把 backgroundThrottling 打开，Chromium 才肯回收合成层）。
     这里不清封面 blob 缓存 —— 正在显示的 <img> 引用的 URL 一旦 revoke 就裂图，
     而 240 张的缓存有上限，不值得冒这个险。 */
  function bindVisibilityMode() {
    const setMode = (live) => {
      document.body.classList.toggle('is-background', !live);
      // 窗口藏起来后视频没必要继续解码；回到前台按当前播放状态恢复
      if (MU.lyricsView && MU.lyricsView.open) {
        MU.lyricsView.setBgVideo(!!(live && MU.player && MU.player.playing));
      }
      if (!live && MU.tags && MU.tags.dropCoverCache) {
        /* 只放掉当前 DOM 不再引用的封面：正在显示的 blob <img> 一旦 revoke 就裂图。
           历史上浏览过的列表留下的缓存条目大多已经不在 DOM 里，可以安全释放。 */
        const keep = new Set();
        for (const img of document.images) {
          const src = img.getAttribute('src') || '';
          if (src.startsWith('blob:')) {
            keep.add(src);
            keep.add(img.src);
          }
        }
        MU.tags.dropCoverCache(keep);
      }
    };
    if (api && api.onVisibility) api.onVisibility((s) => setMode(!!(s && s.visible)));
    // 浏览器预览时标签页切走也走同一套
    document.addEventListener('visibilitychange', () => setMode(!document.hidden));
  }

  /* ==================== titlebar ==================== */
  function bindTitlebar() {
    const isElectron = !!(api && api.isElectron);
    if (!isElectron) {
      ['win-min', 'win-max', 'win-full', 'win-close'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
      });
      document.body.classList.add('is-web');
    } else {
      $('#win-min').addEventListener('click', () => api.minimize());
      $('#win-max').addEventListener('click', () => api.toggleMaximize().then(updateMaxIcon));
      $('#win-full').addEventListener('click', () => toggleFullscreen());
      $('#full-exit').addEventListener('click', () => setFullscreen(false));
      $('#win-close').addEventListener('click', () => {
        MU.store.saveNow();
        api.close();
      });
      api.onWindowState((s) => {
        updateMaxIcon(s && s.maximized);
        syncFullState(!!(s && s.fullscreen));
      });
      api.getWindowState().then((s) => {
        updateMaxIcon(s && s.maximized);
        syncFullState(!!(s && s.fullscreen));
      });
    }

    $('#btn-theme').addEventListener('click', (e) => {
      const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
      // 圆形扩散的圆心就是这颗按钮，点哪儿从哪儿长
      const r = e.currentTarget.getBoundingClientRect();
      MU.bus.emit('ui:theme', {
        theme: next,
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
      });
    });
  }

  function toggleFullscreen() {
    setFullscreen(!document.body.classList.contains('is-fullscreen'));
  }

  function setFullscreen(on) {
    if (!api || !api.isElectron || !api.setFullscreen) return;
    api.setFullscreen(!!on);
    syncFullState(!!on); // 先自己切一次，窗口事件回来再校一遍
  }

  /** 全屏时把标题栏让出来：标题栏一藏就没法拖窗口，所以给一个常驻的退出按钮 */
  function syncFullState(on) {
    document.body.classList.toggle('is-fullscreen', on);
    MU.bus.emit('ui:fullscreen', on); // 歌词页顶部那枚全屏键要跟着换图标
    const full = $('#win-full');
    if (full) {
      full.replaceChildren(U.icon(on ? 'collapse' : 'expand'));
      full.title = on ? '退出全屏（Esc）' : '全屏（F11）';
    }
    // 全屏下「最大化」没有意义
    const max = $('#win-max');
    if (max) max.style.display = on ? 'none' : '';
    const exit = $('#full-exit');
    if (exit) exit.hidden = !on;
  }

  function updateMaxIcon(maximized) {
    const btn = $('#win-max');
    if (!btn) return;
    btn.replaceChildren(U.icon(maximized ? 'restore' : 'max'));
  }

  function syncThemeButton() {
    const light = document.documentElement.dataset.theme === 'light';
    const btn = $('#btn-theme');
    if (btn) btn.replaceChildren(U.icon(light ? 'sun' : 'moon'));
  }

  /* 喜欢能力：Audius 没账号，播放条/播放页的心形直接藏掉（不是置灰后点了报错） */
  function syncLikeCapability() {
    const sid = (MU.sources && MU.sources.activeId && MU.sources.activeId()) || '';
    const ok = !MU.sources || !MU.sources.supportsLike || MU.sources.supportsLike(sid);
    document.documentElement.classList.toggle('no-like', !ok);
  }

  /* ==================== rail ==================== */
  function bindRail() {
    for (const btn of U.$$('.rail__item')) {
      btn.addEventListener('click', () => navigate(btn.dataset.view));
    }
    $('#btn-add-folder').addEventListener('click', addFolder);
    $('#btn-add-folder-2').addEventListener('click', addFolder);
    const srcBtn = $('#btn-sources');
    if (srcBtn) {
      srcBtn.addEventListener('click', () => {
        // 面板里有账号、当前音源、导入三件事；openDir 只负责导入，不该占这个入口
        if (MU.SourcePanel && MU.SourcePanel.open) MU.SourcePanel.open();
        else if (MU.sources) MU.sources.openDir();
      });
    }

    MU.bus.on('ui:navigate', (v, params) => navigate(v, params));
    MU.bus.on('ui:openAlbum', (a) => navigate({ view: 'album', params: { album: a } }));
    // 鼠标侧键 / Alt+← 也能返回：桌面播放器该有的手感
    window.addEventListener('mouseup', (e) => {
      if (e.button === 3) {
        e.preventDefault();
        goBack();
      }
    });
    window.addEventListener('keydown', (e) => {
      if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        goBack();
      }
    });
    MU.bus.on('ui:addFolder', addFolder);
    MU.bus.on('ui:search', (q) => {
      app.query = q;
      if (app.view !== 'library') app.view = 'library';
      render(true);
    });
    MU.bus.on('ui:theme', (arg) => {
      // 顶栏那颗传 { theme, x, y }；设置面板里传的是字符串，两种都收
      const t = typeof arg === 'string' ? arg : arg && arg.theme;
      if (!t) return;
      const origin = arg && typeof arg === 'object' ? arg : null;
      MU.transition.theme(() => {
        document.documentElement.dataset.theme = t;
        MU.store.set('theme', t, true);
        syncThemeButton();
        // repaint palette for the new mode
        const cur = MU.player.current;
        if (cur) MU.theme.fromUrl(MU.tags.coverUrl(cur), cur.id + ':' + t);
      }, origin);
      MU.island.notify(t === 'light' ? '已切换到浅色' : '已切换到深色', 'info');
    });
    MU.bus.on('library:changed', () => {
      if (app.ready) render();
    });
    MU.bus.on('library:scanstart', () => {
      MU.island.notify('正在扫描音乐…', 'info');
      showProgress();
    });
    MU.bus.on('library:progress', ({ done, total }) => {
      updateProgress(done, total);
    });
    MU.bus.on('library:scanend', ({ added }) => {
      hideProgress();
      if (added != null) MU.island.notify(`扫描完成 · ${added} 首`, 'done');
      render();
    });
    MU.bus.on('library:hydrated', ({ track }) => {
      if (!track) return;
      // update visible rows lazily
      const node = document.querySelector(`tr[data-id="${track.id}"] .song__title`);
      if (node) node.textContent = track.title;
    });
    MU.bus.on('search:query', (q) => {
      app.query = q;
      app.view = 'library';
      render(true);
    });
    MU.bus.on('search:close', () => {
      app.query = '';
      render();
    });
    MU.bus.on('search:commit', (q) => {
      if (q) MU.island.closeSearch();
    });
    MU.bus.on('ui:openLyrics', () => MU.lyricsView.openStage());
  }

  /* 详情页才需要「返回来处」：从首页点进榜单向回走，回到的是首页，不是在线歌单。 */
  const DETAIL_VIEWS = new Set(['onlineList', 'album', 'onlineLiked', 'search', 'stats']);
  const navStack = [];
  let navSilent = false;

  function currentEntry() {
    const stage = $('#stage');
    return {
      view: app.view,
      onlineList: app.onlineList,
      album: app.album,
      searchQuery: app.searchQuery || '',
      scrollTop: stage ? stage.scrollTop : 0,
      // 首页「每日推荐 / 热门精选 / 排行榜 / 推荐歌单」的横滑位置也一起记
      shelves: stage
        ? Array.from(stage.querySelectorAll('.shelf-rail, .shelf-cards')).map((el) => el.scrollLeft)
        : [],
    };
  }

  /* 首页是异步填充的：返回时先按骨架高度尽量还原，等真实内容 / 封面把高度撑起来后再补一次。
     两次之间用户只要碰了屏幕（pointerdown / 触摸 / 滚轮）立刻停手，不跟用户抢滚动位置。
     最多盯 3 秒。 */
  let restoreState = null;
  function stopRestore() {
    const s = restoreState;
    if (!s) return;
    clearInterval(s.timer);
    clearTimeout(s.timeout);
    s.stage.removeEventListener('pointerdown', s.cancel, true);
    s.stage.removeEventListener('touchstart', s.cancel, true);
    s.stage.removeEventListener('wheel', s.cancel, true);
    restoreState = null;
  }
  function startRestore(view, top, shelves) {
    stopRestore();
    const stage = $('#stage');
    if (!stage) return;
    const wantTop = Math.max(0, Number(top) || 0);
    const wantShelves = Array.isArray(shelves) ? shelves.slice() : [];
    if (!wantTop && !wantShelves.some((x) => x > 0)) return;
    const s = { stage, view, top: wantTop, shelves: wantShelves };
    s.cancel = () => stopRestore();
    stage.addEventListener('pointerdown', s.cancel, true);
    stage.addEventListener('touchstart', s.cancel, { capture: true, passive: true });
    stage.addEventListener('wheel', s.cancel, { capture: true, passive: true });
    const apply = () => {
      if (app.view !== s.view || !stage.isConnected) {
        stopRestore();
        return;
      }
      if (s.top > 0 && stage.scrollTop < s.top - 2) stage.scrollTop = s.top;
      if (s.shelves.some((x) => x > 0)) {
        const els = stage.querySelectorAll('.shelf-rail, .shelf-cards');
        // 骨架期节点数量对不上，等真实板块画出来（数量一致）再恢复横向位置
        if (els.length === s.shelves.length) {
          els.forEach((el, i) => {
            const want = s.shelves[i] || 0;
            if (want > 0 && Math.abs(el.scrollLeft - want) > 2) el.scrollLeft = want;
          });
        }
      }
    };
    apply();
    s.timer = setInterval(apply, 60);
    s.timeout = setTimeout(stopRestore, 3000);
    restoreState = s;
  }

  function sameEntry(a, b) {
    if (!a || !b || a.view !== b.view) return false;
    if (a.view === 'onlineList') return (a.onlineList && a.onlineList.listId) === (b.onlineList && b.onlineList.listId);
    if (a.view === 'album') return (a.album && a.album.id) === (b.album && b.album.id);
    if (a.view === 'search') return (a.searchQuery || '') === (b.searchQuery || '');
    return true;
  }

  function navigate(view, params, restoreScroll, restoreShelves) {
    // bus.emit 只转发一个参数，带参数的跳转用 { view, params } 形式
    if (view && typeof view === 'object') {
      params = view.params;
      view = view.view;
    }
    stopRestore();

    // 记下「从哪来」：详情页入栈，点侧栏等于重新开始，栈清空
    if (!navSilent) {
      if (DETAIL_VIEWS.has(view)) {
        const from = currentEntry();
        const to = {
          view,
          onlineList: view === 'onlineList' ? params : null,
          album: view === 'album' && params ? params.album : null,
          searchQuery: view === 'search' && params ? String(params.query || '') : '',
        };
        if (from.view && !sameEntry(from, to)) {
          navStack.push(from);
          if (navStack.length > 20) navStack.shift();
        }
      } else {
        navStack.length = 0;
      }
    }

    if (view === 'party') {
      app.view = 'party';
    } else {
      app.view = view;
    }
    app.album = view === 'album' && params && params.album ? params.album : null;
    app.onlineList = view === 'onlineList' && params ? params : null;
    app.searchQuery = view === 'search' && params && params.query ? String(params.query) : '';
    // 歌单详情页仍让「在线歌单」这一项保持高亮；平台喜欢页归到「我喜欢的音乐」名下；搜索页归首页
    const railView = view === 'onlineList' ? 'online' : view === 'onlineLiked' ? 'liked' : view === 'search' ? 'home' : view;
    for (const b of U.$$('.rail__item')) b.classList.toggle('is-active', b.dataset.view === railView);
    if (MU.mtab) MU.mtab.sync();
    // 换页先清掉上一页的歌单上下文：随机播放不能还拿着上一页的歌
    if (MU.player && MU.player.clearPageContext) MU.player.clearPageContext();
    /* 换页与滚动归位要在同一帧里完成：先换 DOM 再设 scrollTop，
       浏览器拍「新快照」时位置已经对了，不会出现「先到顶部再跳回去」。 */
    MU.transition.run(() => {
      render();
      const stage = $('#stage');
      if (stage) stage.scrollTop = restoreScroll != null ? restoreScroll : 0;
      // 返回首页 / 列表页：内容画完后再补还原一次（并恢复横滑位置）
      if (restoreScroll != null || (restoreShelves && restoreShelves.length)) {
        startRestore(view, restoreScroll || 0, restoreShelves || []);
      }
    });
  }

  /** 返回上一页；没有历史就退回 fallback（详情页兜底回它所属的列表） */
  function goBack(fallbackView) {
    const entry = navStack.pop();
    if (!entry) {
      if (fallbackView) navigate(fallbackView);
      return;
    }
    navSilent = true;
    navigate(
      entry.view,
      entry.view === 'onlineList'
        ? entry.onlineList
        : entry.view === 'album'
          ? { album: entry.album }
          : entry.view === 'search'
            ? { query: entry.searchQuery || '' }
            : undefined,
      entry.scrollTop || 0,
      entry.shelves || []
    );
    navSilent = false;
  }

  MU.nav = { back: goBack, canBack: () => navStack.length > 0 };

  /** 随便听听：从本地曲库随机抽一批开播。首页快捷行与收纳页共用这一份逻辑。 */
  function playShuffle() {
    const list = (MU.library && MU.library.lib && MU.library.lib.tracks) || [];
    if (!list.length) {
      MU.island.notify('曲库还是空的', 'info');
      return;
    }
    const bag = list.slice();
    for (let i = bag.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const t = bag[i];
      bag[i] = bag[j];
      bag[j] = t;
    }
    MU.player.setQueue(bag, 0);
    MU.player.load(bag[0], true);
    MU.player.pushRecent(bag[0]);
    MU.island.notify('随便听听 · ' + bag.length + ' 首', 'info');
  }
  MU.playShuffle = playShuffle;

  /* ==================== render ==================== */
  /* 曲库表格的列数是在渲染时按宽度定的（views.js：≤480px 只出三列，
     不带专辑也不带操作列）。转屏跨过这个断点必须重排一次，
     否则竖屏转横屏后表体少一列、表头却按四列铺，中间空出一整列。
     只在真的跨过断点时重排，平时拖窗口不打断滚动位置。 */
  function bindCompact() {
    const mq = window.matchMedia('(max-width: 480px)');
    let compact = mq.matches;
    const onChange = U.debounce(() => {
      const now = mq.matches;
      if (now === compact) return;
      compact = now;
      render(true);
    }, 160);
    window.addEventListener('resize', onChange);
  }

  /* ==================== 手机端底部 tab ====================
     桌面是「左侧竖栏 + 内容 + 底部播放条」。竖屏只有 354px 宽，
     侧栏转成顶部横条后 10 个入口一屏放不下，第 5 项起要横滑（探针量到 outRight=7）。
     按几家开源播放器的通行做法换成底部 5 个 tab：
       首页 / 曲库 / 在线歌单 / 一起听 / 更多
     其余入口（最近播放、我喜欢的、专辑与歌手、音乐文件夹、音源插件、设置）
     收进「更多」抽屉。
     只搬节点不重建：监听是 bindRail 直接挂在按钮上的，搬家不会掉。
     横屏仍然是顶部一条横向导航（792px 放得下 10 个入口），
     所以这里做成可逆的 —— 转屏跨过断点把节点搬回去。 */
  /* 竖屏底栏固定四颗：首页 / 在线歌单 / 我喜欢 / 我的。
     收进「我的」二级页的不算底栏页，避免「我的」一直亮着。 */
  const MTAB_VIEWS = ['home', 'online', 'liked'];

  function mobileTabsMQ() {
    return window.matchMedia(
      '(orientation: portrait) and (max-width: 600px), ' +
      '(orientation: portrait) and (pointer: coarse) and (max-width: 820px)'
    );
  }

  function initMobileTabs() {
    const rail = $('#rail');
    const mtab = $('#mtab');
    const sheet = $('#mtab-sheet');
    const scrim = $('#mtab-scrim');
    const more = $('#rail-more');
    if (!rail || !mtab || !sheet || !more) return;

    const navs = U.$$('#rail > .rail__nav');
    const foot = $('#rail > .rail__foot');
    const nav1 = navs[0];
    const nav2 = navs[1] || null;
    const nav3 = navs[2] || null;
    const folders = $('#rail-folders');
    const account = $('#rail-account');
    const lib = nav1 && rail.querySelector('.rail__item[data-view="library"]');
    const playlistsBtn = rail.querySelector('.rail__item[data-view="playlists"]');
    const online = nav1 && nav1.querySelector('.rail__item[data-view="online"]');
    const party = nav1 && nav1.querySelector('.rail__item[data-view="party"]');
    const recent = rail.querySelector('.rail__item[data-view="recent"]');
    const liked = rail.querySelector('.rail__item[data-view="liked"]');
    if (!nav1 || !foot || !lib) return;

    const shuffleBtn = U.el('button', { class: 'rail__add', id: 'rail-shuffle', type: 'button' }, [
      U.icon('shuffle'),
      U.el('span', { text: '随便听听' }),
    ]);
    shuffleBtn.addEventListener('click', playShuffle);

    // 收纳页里也留一行「我喜欢的」：底栏那颗是本尊，进抽屉时不能用同一个节点
    // （appendChild 会把底栏的按钮搬走），所以这里单独建一个同文案的入口。
    const likedRow = U.el('button', { class: 'rail__item mtab-liked', type: 'button' }, [
      U.icon('heart'),
      U.el('span', { text: '我喜欢的' }),
    ]);
    likedRow.addEventListener('click', () => {
      setOpen(false);
      MU.bus.emit('ui:navigate', 'liked');
    });

    // 收纳页里的「本地音乐」入口：独立节点，始终可见（空库时进引导页）；
    // 底栏那颗「本地」是 lib 本体，只在有本地曲目时出现。
    const localBtn = U.el('button', { class: 'rail__item mtab-local', type: 'button' }, [
      U.icon('folder'),
      U.el('span', { text: '本地音乐' }),
    ]);
    localBtn.addEventListener('click', () => {
      setOpen(false);
      MU.bus.emit('ui:navigate', 'library');
    });

    // 听歌记录（第十二轮）：收纳页「音乐」区新增入口 → 统计 + 最近播放一页
    const statsRow = U.el('button', { class: 'rail__item mtab-stats', type: 'button' }, [
      U.icon('chart'),
      U.el('span', { text: '听歌记录' }),
    ]);
    statsRow.addEventListener('click', () => {
      setOpen(false);
      MU.bus.emit('ui:navigate', 'stats');
    });

    /* 右侧收纳页（第 25 节）的四块结构：
       头部账号/音源 → 音乐（我喜欢的 / 最近播放 / 本地 / 专辑与歌手 / 文件夹）→ 玩法 → 更多。
       用真实节点搬家，不重建，原来挂在按钮上的监听不会掉。 */
    const head = U.el('div', { class: 'mtab-head' });
    head.appendChild(U.el('div', { class: 'mtab-title', text: '我的' }));
    const acctWrap = U.el('div', { class: 'mtab-acct' });
    head.appendChild(acctWrap);

    const secMusic = U.el('section', { class: 'mtab-sec' });
    secMusic.appendChild(U.el('div', { class: 'mtab-sec__t', text: '音乐' }));
    const musicList = U.el('div', { class: 'mtab-list' });
    secMusic.appendChild(musicList);

    const secPlay = U.el('section', { class: 'mtab-sec' });
    secPlay.appendChild(U.el('div', { class: 'mtab-sec__t', text: '玩法' }));
    const playList = U.el('div', { class: 'mtab-list' });
    secPlay.appendChild(playList);

    const secMore = U.el('section', { class: 'mtab-sec' });
    secMore.appendChild(U.el('div', { class: 'mtab-sec__t', text: '更多' }));

    const mq = mobileTabsMQ();
    let phone = null;

    /* ===== 第十四轮：左滑跟手抽屉（交互式转场；方向由第十三轮右滑改左滑） =====
       进度 p ∈ [0,1]：0 = 收起（sheet 在屏外），1 = 完全展开。
       · 拖动中直接改 --mtab-p（sheet transform / scrim opacity）+ 主界面轻微后退，
         .is-dragging 关掉 CSS 过渡 → 手指停在哪，抽屉就停在哪（不自己补完）。
       · 松手按「速度 > 0.35px/ms 或 进度过半」吸附到 0/1，走同一条 320ms 缓出曲线；
         中途再按可接管（从矩阵读出当前进度继续拖）。
       · 打开：主界面任意处左滑（手指往左拉，右侧抽屉跟着从右边出来）；
         横向滚动容器先让位，滑到最右端后再左滑才交给抽屉；竖向滚动不抢。
         关闭：抽屉或遮罩上右滑回推，也可点遮罩 / 底栏「我的」/ 系统返回。 */
    const SETTLE_MS = 380;
    const stageEl = $('#stage');
    const stageBgEl = $('#stage-bg');
    let p = 0;
    let openState = false;
    let settleTimer = 0;
    let suppressClickUntil = 0;
    let gesture = null;

    const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

    function applyP(v) {
      p = clamp01(v);
      mtab.style.setProperty('--mtab-p', p.toFixed(4));
      if (p > 0.0005) {
        const tr = 'translate3d(' + (-16 * p).toFixed(2) + 'px, 0, 0) scale(' + (1 - 0.035 * p).toFixed(4) + ')';
        if (stageEl) stageEl.style.transform = tr;
        if (stageBgEl) stageBgEl.style.transform = tr;
      } else {
        // p=0 清掉内联 transform：避免常驻 transform 改变 fixed 后代的包含块
        if (stageEl) stageEl.style.transform = '';
        if (stageBgEl) stageBgEl.style.transform = '';
      }
    }

    /* 当前真实进度：吸附动画进行中也能从 computed matrix 读回 */
    function currentP() {
      if (mtab.hidden) return 0;
      if (mtab.classList.contains('is-dragging')) return p;
      const tr = getComputedStyle(sheet).transform;
      const m = tr && tr.match(/^matrix(3d)?\(([^)]+)\)$/);
      if (!m) return p;
      const a = m[2].split(',').map(Number);
      const tx = m[1] ? a[12] : a[4];
      const w = sheet.offsetWidth || 1;
      return clamp01(1 - tx / w);
    }

    function clearSettle() {
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = 0; }
    }

    function finishClosed() {
      settleTimer = 0;
      if (openState || mtab.classList.contains('is-dragging')) return;
      mtab.hidden = true;
      mtab.classList.remove('is-open');
      document.body.classList.remove('mtab-open');
      applyP(0);
      // 抽屉已收起，「我的」高亮要按当前页面重算，否则关掉后还一直亮着
      syncMore(null);
    }

    /* 吸附：target=1 开 / 0 关。点按「我的」、点遮罩、系统返回、拖拽松手都走这里 */
    function settle(target) {
      clearSettle();
      openState = !!target;
      mtab.hidden = false;
      mtab.classList.remove('is-dragging');
      document.body.classList.remove('mtab-dragging');
      mtab.classList.toggle('is-open', openState);
      document.body.classList.toggle('mtab-open', openState);
      syncMore(openState ? '' : null);
      void sheet.offsetWidth; // 先让「当前进度」落成起始帧，再改目标值触发过渡
      applyP(openState ? 1 : 0);
      if (!openState) settleTimer = setTimeout(finishClosed, SETTLE_MS);
    }

    const setOpen = (open) => {
      if (open) {
        if (openState && p >= 0.999 && !mtab.hidden) return;
        gesture = null;
        mtab.hidden = false;
        settle(1);
      } else {
        if (mtab.hidden) return;
        gesture = null;
        settle(0);
      }
    };

    /* 「更多」在抽屉开着时恒亮；关着时只在当前页不属于底部 tab 时点亮，
       这样从抽屉里进了「最近播放」，回来还能看出来自己在二级页。 */
    function syncMore(openArg) {
      const open = openArg === null ? openState : !!openArg;
      // 在线歌单下的歌单详情仍属于「在线歌单」，其余详情 / 二级页归「我的」
      const inTab = MTAB_VIEWS.indexOf(app.view) >= 0 || app.view === 'onlineList';
      more.classList.toggle('is-active', open || !inTab);
    }

    function findTouch(list, id) {
      if (!list) return null;
      for (let i = 0; i < list.length; i++) if (list[i].identifier === id) return list[i];
      return null;
    }

    /* 主界面左滑的资格：手机竖屏 + 抽屉收着 + 不在歌词/全屏 + 不是输入/滑块 +
       起点不在「还能继续向右滚」的横向滚动容器里 */
    function canStartOpen(target) {
      if (!mq.matches || !mtab.hidden || openState) return false;
      if (!target || !stageEl || !stageEl.contains(target)) return false;
      if (MU.lyricsView && MU.lyricsView.open) return false;
      if (document.body.classList.contains('is-fullscreen')) return false;
      if (target.closest && target.closest('input, textarea, select, [contenteditable="true"], [data-no-swipe]')) return false;
      /* 横向滚动容器（首页书架、分类条、分段…）：
         还能往左滑继续看后面的内容（没到最右）→ 让给横滑；
         已到最右 → 左滑没有内容可滚，交给抽屉（真·任意处左滑）。
         首页书架 scroll-snap 实测：最右 scrollLeft 正好 = scrollWidth - clientWidth，
         最左静止值是 14（paddingLeft），这里用「离最右不超过 2px」判定到底。 */
      let n = target;
      while (n && n !== stageEl) {
        if (n.nodeType === 1) {
          const cs = getComputedStyle(n);
          if (cs.overflowX === 'auto' || cs.overflowX === 'scroll') {
            const maxL = n.scrollWidth - n.clientWidth;
            if (maxL > 4 && n.scrollLeft < maxL - 2) return false;
          }
        }
        n = n.parentElement;
      }
      return true;
    }

    function beginGesture(e, side) {
      if (!mq.matches || gesture || e.touches.length !== 1) return;
      const t = e.touches[0];
      const now = performance.now();
      gesture = {
        id: t.identifier, x0: t.clientX, y0: t.clientY, t0: now,
        side, locked: false, p0: 0, baseX: t.clientX, baseT: now,
        samples: [{ x: t.clientX, t: now }],
      };
    }

    function lockDrag(g, x, now) {
      clearSettle();
      g.locked = true;
      g.p0 = currentP();
      /* 基准点保留为 touchstart 的 x0：抽屉位移 = 手指从起点走的总距离（含判向那 ~8px 的滑移），
         不会在锁定瞬间丢掉一段位移；x/now 只用于采样起点。 */
      g.baseT = now;
      g.samples = [{ x, t: now }];
      mtab.hidden = false;
      mtab.classList.add('is-dragging');
      document.body.classList.add('mtab-dragging');
      syncMore('');
      applyP(g.p0);
    }

    function moveGesture(e) {
      const g = gesture;
      if (!g) return;
      const t = findTouch(e.touches, g.id);
      if (!t) return;
      const now = performance.now();
      const dx = t.clientX - g.x0;
      const dy = t.clientY - g.y0;
      if (!g.locked) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.15 + 2) {
          // 第十四轮改左滑打开：主界面上往右滑不再接管；抽屉开着时右滑仍可回推关闭
          if (g.side === 'open' && dx >= 0) { gesture = null; return; }
          lockDrag(g, t.clientX, now);
        } else {
          gesture = null; // 竖向滚动优先，不抢列表滚动
          return;
        }
      }
      if (e.cancelable) e.preventDefault();
      const w = sheet.offsetWidth || 300;
      // 手指往左（dx 负）→ 抽屉进度增加；往右 → 进度减少（双向同一公式）
      applyP(g.p0 - (t.clientX - g.baseX) / w);
      g.samples.push({ x: t.clientX, t: now });
      if (g.samples.length > 6) g.samples.shift();
    }

    function endGesture(e) {
      const g = gesture;
      if (!g) return;
      gesture = null;
      if (!g.locked) return;
      const now = performance.now();
      const tt = findTouch(e.changedTouches, g.id) || findTouch(e.touches, g.id);
      if (tt) {
        g.samples.push({ x: tt.clientX, t: now });
        if (g.samples.length > 6) g.samples.shift();
      }
      // 速度（px/ms，右为正）：只取最近 130ms 的采样
      let v = 0;
      const recent = g.samples.filter((s) => now - s.t <= 130);
      if (recent.length >= 2) {
        const a = recent[0], b = recent[recent.length - 1];
        if (b.t > a.t + 4) v = (b.x - a.x) / (b.t - a.t);
      }
      let to;
      // 第十四轮左滑打开：往左甩（v < 0）→ 开；往右甩（v > 0）→ 关
      if (v < -0.35) to = 1;
      else if (v > 0.35) to = 0;
      else to = p >= 0.5 ? 1 : 0;
      // 刚拖过：拦掉松手后的那次 click，避免误触列表行/按钮
      if (Math.abs((tt ? tt.clientX : g.x0) - g.x0) > 6) suppressClickUntil = now + 360;
      settle(to);
    }

    // 打开手势：只从主内容区起手
    if (stageEl) {
      stageEl.addEventListener('touchstart', (e) => {
        if (gesture || e.touches.length !== 1) return;
        if (!canStartOpen(e.target)) return;
        beginGesture(e, 'open');
      }, { passive: true });
      stageEl.addEventListener('touchmove', moveGesture, { passive: false });
      stageEl.addEventListener('touchend', endGesture, { passive: true });
      stageEl.addEventListener('touchcancel', endGesture, { passive: true });
      stageEl.addEventListener('click', (e) => {
        if (performance.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); }
      }, true);
    }
    // 关闭 / 回拉：抽屉或遮罩上起手；吸附动画中途也能接管
    mtab.addEventListener('touchstart', (e) => {
      if (!mq.matches || gesture || e.touches.length !== 1 || mtab.hidden) return;
      if (e.target.closest && e.target.closest('input, textarea, select, [data-no-swipe]')) return;
      beginGesture(e, 'mtab');
    }, { passive: true });
    mtab.addEventListener('touchmove', moveGesture, { passive: false });
    mtab.addEventListener('touchend', endGesture, { passive: true });
    mtab.addEventListener('touchcancel', endGesture, { passive: true });
    mtab.addEventListener('click', (e) => {
      if (performance.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); }
    }, true);

    function layout(isPhone) {
      if (isPhone === phone) return;
      phone = isPhone;
      if (isPhone) {
        // 底栏：首页 / 在线歌单 / 我喜欢 / 我的
        if (online) nav1.insertBefore(liked, online.nextSibling);

        // 收纳页头部放账号卡（音源登录入口），没有账号卡也给空容器
        if (account && account.parentNode !== acctWrap) acctWrap.appendChild(account);

        // 音乐：我喜欢的（抽屉行） → 最近播放 → 本地音乐 → 专辑与歌手 → 文件夹
        // lib 留在桌面/横屏的本地分组里（竖屏不参与显示），收纳页用 localBtn
        musicList.replaceChildren();
        for (const b of [likedRow, recent, statsRow, localBtn, playlistsBtn]) {
          if (b) musicList.appendChild(b);
        }
        if (folders) musicList.appendChild(folders);

        // 玩法：一起听 + 随便听听
        playList.replaceChildren();
        if (party) playList.appendChild(party);
        playList.appendChild(shuffleBtn);

        // 更多：音源插件 / 设置（添加文件夹收进文件夹标题的 ＋）
        foot.querySelectorAll('.rail__label').forEach((n) => n.remove());
        secMore.appendChild(foot);

        sheet.replaceChildren(head, secMusic, secPlay, secMore);
        more.hidden = false;
      } else {
        // 切回桌面/横屏：手势态与动画全部立即复位（不等待过渡）
        clearSettle();
        gesture = null;
        openState = false;
        mtab.hidden = true;
        mtab.classList.remove('is-open', 'is-dragging');
        document.body.classList.remove('mtab-open', 'mtab-dragging');
        applyP(0);

        // 还原桌面/横屏：按钮回到各自的原生分组
        if (account && nav2) nav2.insertBefore(account, nav2.children[1] || null);
        if (recent && nav2) nav2.appendChild(recent);
        if (liked && nav2) nav2.appendChild(liked);
        if (lib && nav3) nav3.appendChild(lib);
        if (playlistsBtn && nav3) nav3.appendChild(playlistsBtn);
        if (party) nav1.appendChild(party);
        if (shuffleBtn.parentNode) shuffleBtn.remove();
        if (likedRow.parentNode) likedRow.remove();
        if (statsRow.parentNode) statsRow.remove();

        sheet.replaceChildren();
        rail.insertBefore(nav2, more);
        rail.insertBefore(nav3, more);
        if (folders) rail.insertBefore(folders, more);
        rail.insertBefore(foot, more);
        more.hidden = true;
        more.classList.remove('is-active');
      }
      syncMore(null);
    }

    more.addEventListener('click', () => {
      setOpen(!openState);
    });
    if (scrim) scrim.addEventListener('click', () => setOpen(false));
    // 收纳页里点任何入口都先收起，再看跳转
    sheet.addEventListener('click', (e) => {
      if (e.target.closest('.rail__item, .rail__add, .folder-row')) setOpen(false);
    });

    MU.mtab = {
      el: mtab,
      isOpen: () => openState || p > 0.5,
      close: () => setOpen(false),
      open: () => setOpen(true),
      sync: () => syncMore(null),
      /* 调试/测试句柄：读当前进度与拖拽状态，不参与业务 */
      progress: () => p,
      dragging: () => mtab.classList.contains('is-dragging'),
    };

    layout(mq.matches);
    if (mq.addEventListener) mq.addEventListener('change', () => layout(mq.matches));
  }

  function render(keepScroll) {
    /* 标题栏左侧插槽只属于当前这一页；不清的话从详情页回首页，
       返回键会一直挂在标题栏上。 */
    const tbLead = document.getElementById('tb-lead');
    if (tbLead) tbLead.replaceChildren();
    // 竖屏顶栏浮在内容上方：有返回键时要给内容让出这一行
    document.documentElement.classList.remove('has-tb-back');
    const stage = $('#stage');
    if (!stage) return;
    // 歌单页的随机定位浮钮挂在 body 上，换页 / 重绘时先清掉，由新页面自己决定要不要挂
    document.querySelectorAll('body > .locate-fab').forEach((n) => n.remove());
    // 搜索页顶部自带整行搜索条：右上角那颗浮动主题键先让位，免得压住「搜索」按钮
    document.documentElement.classList.toggle('is-search-view', app.view === 'search');
    const scrollTop = keepScroll ? stage.scrollTop : 0;

    if (app.view === 'home') MU.views.renderHome(stage);
    else if (app.view === 'library') MU.views.renderLibrary(stage, app.query);
    else if (app.view === 'liked') MU.views.renderLiked(stage);
    else if (app.view === 'recent') MU.views.renderRecent(stage);
    else if (app.view === 'stats' && MU.statsView) MU.statsView.render(stage);
    else if (app.view === 'playlists') MU.views.renderPlaylists(stage);
    else if (app.view === 'online') MU.views.renderSourcePlaylists(stage);
    else if (app.view === 'onlineList' && app.onlineList) MU.views.renderSourcePlaylist(stage, app.onlineList);
    else if (app.view === 'onlineLiked') MU.views.renderOnlineLiked(stage);
    else if (app.view === 'search') MU.views.renderSearch(stage, { query: app.searchQuery || '' });
    else if (app.view === 'party') MU.views.renderParty(stage);
    else if (app.view === 'album' && app.album) MU.views.renderAlbum(stage, app.album);
    else MU.views.renderHome(stage);

    renderFolders();
    stage.scrollTop = scrollTop;
    // 新页面已经替换掉旧内容，这里把刚摘下来的表格从同步表里清掉
    if (MU.views.pruneTables) MU.views.pruneTables();
    MU.views.syncCurrentRows();
    syncHomeBg();
  }

  /* ==================== 首页背景 ==================== */
  function syncHomeBg() {
    const host = $('#stage-bg');
    if (!host) return;
    const cfg = MU.state.homeBg || { mode: 'cover', path: null };
    const path = MU.BgLayer.pathOf(cfg);
    // 第十一轮：自定义背景不再只服务首页，主界面所有页面都铺（歌词页盖在上面时暂停）
    const show = !!path;
    document.body.classList.toggle('has-home-bg', show);
    if (!path) {
      MU.BgLayer.play(host, false);
      return;
    }
    MU.BgLayer.apply(host, cfg);
    const reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const canPlay = show && !document.hidden && !reduced && !(MU.lyricsView && MU.lyricsView.open);
    MU.BgLayer.play(host, canPlay);
  }

  // 切后台 / 锁屏暂停背景视频；回前台按当前状态恢复；歌词页打开时主界面背景让位
  document.addEventListener('visibilitychange', () => {
    syncHomeBg();
    if (MU.lyricsView) MU.lyricsView.setBgVideo(!!(MU.player && MU.player.playing));
  });
  MU.bus.on('ui:lyricsOpen', () => syncHomeBg());

  function setHomeBg(cfg) {
    MU.state.homeBg = Object.assign({ mode: 'cover', path: null }, cfg || {});
    MU.store.set('homeBg', MU.state.homeBg, true);
    syncHomeBg();
  }

  /** 账号头像：有图用图（https 已在 source.js 归一化过），图挂了/没图用昵称首字 */
  function accountAvatar(info) {
    const box = U.el('div', { class: 'rail__account-avatar' });
    const name = String((info && info.nickname) || '').trim();
    const initial = name ? Array.from(name)[0].toUpperCase() : '';
    const fallback = () => {
      box.replaceChildren();
      if (initial) box.appendChild(U.el('span', { class: 'rail__avatar-ch', text: initial }));
      else box.appendChild(U.icon('user'));
    };
    const src = info && info.avatar ? String(info.avatar) : '';
    if (!src) {
      fallback();
      return box;
    }
    const img = U.el('img', { src, alt: '', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', fallback, { once: true });
    box.appendChild(img);
    return box;
  }

  /** 侧栏底部的音源账号卡：未登录时也留一张，点进去就是登录面板 */
  async function renderAccount() {
    const box = $('#rail-account');
    if (!box || !MU.sources) return;
    let info = null;
    // 冷启动时插件刚 require 进来，第一次问账号有可能超时或拿到「未登录」；
    // 再补一次就行，不然侧栏会一直挂着「未登录」直到重开。
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        info = await MU.sources.account();
      } catch {}
      if (info && (info.nickname || info.userid) && !info.error) break;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1200));
    }

    const openPanel = () => {
      if (MU.SourcePanel) MU.SourcePanel.open({ onClose: () => renderAccount() });
    };

    /* 判断是否登录要看 loggedIn，不能看 nickname —— 有些音源的 token 里没有昵称
       （酷狗扫码回的就是纯 token + userid），只按昵称判会一直显示「未登录」。 */
    const loggedInNow = !!(info && !info.error && (info.loggedIn || info.nickname || info.userid));
    if (!loggedInNow) {
      // 以前这里直接 hidden，导致未登录的人根本找不到登录入口
      box.hidden = false;
      box.classList.remove('is-vip');
      box.replaceChildren();
      const avatar = U.el('div', { class: 'rail__account-avatar' });
      avatar.appendChild(U.icon('disc'));
      box.appendChild(avatar);
      const text = U.el('div', { class: 'rail__account-text' });
      const srcName = (MU.sources && MU.sources.nameOf(MU.sources.activeId())) || '音源';
      text.appendChild(U.el('div', { class: 'rail__account-name truncate', text: srcName }));
      const why = info && info.error ? '未登录 · 点此扫码' : '未登录 · 点此登录';
      text.appendChild(U.el('div', { class: 'rail__account-sub truncate', text: why }));
      box.appendChild(text);
      box.appendChild(U.icon('chevron-right'));
      box.title = '登录音源、切换当前音源';
      box.onclick = openPanel;
      return;
    }

    box.hidden = false;
    box.replaceChildren();
    box.classList.toggle('is-vip', !!info.isVip);

    const avatar = accountAvatar(info);
    box.appendChild(avatar);

    const text = U.el('div', { class: 'rail__account-text' });
    text.appendChild(U.el('div', { class: 'rail__account-name truncate', text: info.nickname || '已登录' }));
    // 副标题第一段永远是音源名：切了音源能立刻看出来
    const pieces = [MU.sources.nameOf(info.sourceId || MU.sources.activeId())].filter(Boolean);
    if (info.isVip) {
      pieces.push(info.vipLabel || (info.svip ? 'SVIP' : 'VIP'));
    } else pieces.push('未开通会员');
    const vipEnd = info.vipExpire || info.vipEndTime || '';
    if (info.isVip && vipEnd) pieces.push(`至 ${String(vipEnd).slice(0, 10)}`);
    text.appendChild(U.el('div', { class: 'rail__account-sub truncate', text: pieces.join(' · ') }));
    box.appendChild(text);
    box.appendChild(U.icon('chevron-right'));

    box.title = [info.nickname, MU.sources.nameOf(info.sourceId), info.userid].filter(Boolean).join(' · ') + ' · 点击管理音源';
    box.onclick = openPanel;
  }

  /* 只有真的扫描到本地文件，才把「音乐库 / 专辑与歌手」亮出来。
     纯在线用户看到这两项会以为歌应该在里面，点进去又是空的。 */
  function syncRailLocal() {
    const nav = $('#rail-local');
    if (!nav) return;
    const n = (MU.library && MU.library.lib && MU.library.lib.tracks.length) || 0;
    nav.hidden = n === 0;
    // 竖屏底栏第 3 颗「本地」只在真的有本地曲目时出现；收纳页/快捷入口仍可进空态
    document.documentElement.classList.toggle('no-local', n === 0);
  }

  function renderFolders() {
    const nav = $('#rail-folders');
    if (!nav) return;
    syncRailLocal();
    // remove existing rows
    for (const row of nav.querySelectorAll('.folder-row')) row.remove();
    const folders = MU.state.folders || [];
    for (const f of folders) {
      const row = U.el('button', { class: 'folder-row' });
      row.appendChild(U.icon('folder'));
      row.appendChild(U.el('span', { text: f.name || f.path }));
      row.appendChild(U.el('em', { text: countIn(f.path) + '' }));
      row.addEventListener('click', () => {
        navigate('library');
        MU.island.notify(f.name || f.path, 'info');
      });
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        MU.bus.emit('ui:contextmenu', {
          x: e.clientX,
          y: e.clientY,
          items: [{ icon: 'close', label: '移除这个文件夹', fn: () => MU.library.removeFolder(f.path) }],
        });
      });
      nav.appendChild(row);
    }
    const addBtn = $('#btn-add-folder-2');
    if (addBtn) addBtn.style.display = 'flex';
  }

  function countIn(folderPath) {
    const sep = folderPath.includes('\\') ? '\\' : '/';
    const prefix = folderPath.endsWith(sep) ? folderPath : folderPath + sep;
    return MU.library.lib.tracks.filter((t) => t.path.startsWith(prefix)).length;
  }

  /* ==================== add folder ==================== */
  async function addFolder() {
    // 桌面走 IPC；安卓走 SAF 原生选目录（canPickFolder 由桥接层声明）。
    // 只有纯浏览器才退回 <input webkitdirectory>。
    if (api && (api.isElectron || api.canPickFolder)) {
      const res = await MU.library.addFolderElectron();
      if (res && res.added === 0) MU.island.notify('这个文件夹里没有音频文件', 'info');
      render();
      return;
    }
    // web fallback
    const picker = $('#file-picker');
    picker.value = '';
    picker.click();
  }

  /* ==================== playbar ==================== */
  /* ==================== mini player ==================== */

  const miniState = { open: false };

  function miniConfig() {
    const m = MU.state.mini || {};
    return {
      on: !!m.on,
      w: Math.round(Math.min(560, Math.max(240, m.w || 340))),
      x: Number.isFinite(m.x) ? m.x : null,
      y: Number.isFinite(m.y) ? m.y : null,
      alwaysOnTop: m.alwaysOnTop !== false,
      opacity: typeof m.opacity === 'number' ? m.opacity : 0.96,
      // 背景单独一档：0 = 完全透明，只剩文字和封面
      bg: typeof m.bg === 'number' ? m.bg : 1,
      lyrics: !!m.lyrics,
    };
  }

  function saveMini(patch) {
    MU.state.mini = Object.assign(miniConfig(), patch);
    MU.store.save();
    return MU.state.mini;
  }

  // 本地封面是 blob: URL，跨窗口用不了；转成 data URL 才能塞给悬浮窗。
  // 单张最大约 900KB，只留最近 8 张：开着悬浮窗连续切歌也不会一路涨。
  const miniCoverCache = new Map();
  const MINI_COVER_MAX = 8;

  function cacheMiniCover(id, dataUrl) {
    if (miniCoverCache.has(id)) miniCoverCache.delete(id);
    miniCoverCache.set(id, dataUrl);
    while (miniCoverCache.size > MINI_COVER_MAX) {
      miniCoverCache.delete(miniCoverCache.keys().next().value);
    }
  }

  function miniCover(track) {
    if (!track) return '';
    if (track.coverUrl && /^https?:/i.test(track.coverUrl)) return track.coverUrl;
    // 本地封面走磁盘缓存时只带路径：media 协议在悬浮窗里也能直接加载
    if (track.coverPath && api && api.mediaUrl) return api.mediaUrl(track.coverPath);
    const url = MU.tags.coverUrl(track);
    if (/^https?:/i.test(url)) return url;
    if (!track.cover || !track.cover.data) return '';
    const hit = miniCoverCache.get(track.id);
    if (hit) {
      cacheMiniCover(track.id, hit); // 提到队尾：常用封面不被淘汰
      return hit;
    }
    try {
      const data = track.cover.data;
      const buf = data instanceof Uint8Array ? data : new Uint8Array(data);
      let bin = '';
      const CHUNK = 0x8000;
      for (let i = 0; i < buf.length; i += CHUNK) {
        bin += String.fromCharCode.apply(null, buf.subarray(i, i + CHUNK));
      }
      const dataUrl = `data:${track.cover.mime || 'image/jpeg'};base64,` + btoa(bin);
      // 太大的图走 IPC 会卡，宁可不显示
      if (dataUrl.length < 900000) {
        cacheMiniCover(track.id, dataUrl);
        return dataUrl;
      }
    } catch {}
    return '';
  }

  function miniPayload() {
    const t = MU.player.current;
    const cfg = miniConfig();
    return {
      track: t
        ? { id: t.id, title: t.title || t.name, artist: t.artist, album: t.album, duration: t.duration }
        : null,
      cover: miniCover(t),
      playing: !!MU.player.playing,
      position: MU.player.audio.currentTime || 0,
      duration: MU.player.audio.duration || (t && t.duration) || 0,
      bg: cfg.bg,
      lyrics: cfg.lyrics,
      // 只传当前行 + 下一行，两行文本比整份歌词轻得多
      line: cfg.lyrics ? miniLyricLine(t, MU.player.audio.currentTime || 0) : null,
    };
  }

  /* 歌词只切当前行，不在小窗里做逐字动画：
     逐字要跟 30fps 的画面同步，跨窗口传字级进度没有意义还会抖。 */
  const lyricCache = new Map(); // trackId -> { key, doc }

  function miniLyricLine(track, pos) {
    if (!track) return null;
    // 歌词页关掉翻译时小窗也别显示，两处保持一致
    const showTr = MU.state.showTranslation !== false;
    const raw = track.lyricsRaw || '';
    if (!raw) return { cur: '', next: '', tr: '', pending: true };
    const key = raw.length + ':' + (track.lyricsSource || '');
    let entry = lyricCache.get(track.id);
    if (entry && entry.key === key) {
      // 命中也挪到队尾，常听的那几首不会被新歌顶掉
      lyricCache.delete(track.id);
      lyricCache.set(track.id, entry);
    } else {
      entry = { key, doc: MU.lyricParser.parse(raw) };
      lyricCache.set(track.id, entry);
      while (lyricCache.size > 60) lyricCache.delete(lyricCache.keys().next().value);
    }
    const doc = entry.doc;
    if (!doc.synced || !doc.lines.length) {
      const first = doc.lines[0];
      return first
        ? { cur: first.text || '', next: '', tr: showTr ? first.translation || '' : '' }
        : { cur: '', next: '', tr: '' };
    }
    const i = MU.lyricParser.activeIndex(doc.lines, pos);
    if (i < 0) return { cur: '', next: doc.lines[0].text || '', tr: '' };
    const cur = doc.lines[i] || {};
    const next = doc.lines[i + 1] || {};
    return { cur: cur.text || '', next: next.text || '', tr: showTr ? cur.translation || '' : '' };
  }

  let miniPushTimer = 0;

  /** force=true 用于切歌/暂停这类关键变化，false 走 400ms 节流陪进度 */
  function pushMini(force) {
    if (!miniState.open || !api || !api.mini) return;
    if (force) {
      clearTimeout(miniPushTimer);
      miniPushTimer = 0;
      api.mini.push(miniPayload());
      return;
    }
    if (miniPushTimer) return;
    miniPushTimer = setTimeout(() => {
      miniPushTimer = 0;
      if (miniState.open) api.mini.push(miniPayload());
    }, 400);
  }

  async function openMini() {
    if (!api || !api.mini) {
      MU.island.notify('悬浮窗需要桌面版', 'error');
      return;
    }
    const cfg = miniConfig();
    const res = await api.mini.open(cfg);
    if (!res || !res.ok) {
      MU.island.notify('悬浮窗打不开：' + ((res && res.error) || '未知错误'), 'error');
      return;
    }
    miniState.open = true;
    saveMini({ on: true });
    syncMiniButton();
    pushMini(true);
    MU.island.notify('悬浮窗已开启', 'done');
  }

  async function closeMini(quiet) {
    if (api && api.mini) await api.mini.close();
    miniState.open = false;
    saveMini({ on: false });
    syncMiniButton();
    if (!quiet) MU.island.notify('悬浮窗已关闭', 'info');
  }

  function toggleMini() {
    if (miniState.open) closeMini();
    else openMini();
  }

  function syncMiniButton() {
    const btn = $('#pb-mini');
    if (!btn) return;
    btn.classList.toggle('is-active', miniState.open);
    btn.title = miniState.open ? '关闭桌面悬浮窗' : '打开桌面悬浮窗';
  }

  /** 歌词开关：主窗口和悬浮窗上的按钮都走这里，保证只有一份状态 */
  function setMiniLyrics(on) {
    saveMini({ lyrics: !!on });
    if (miniState.open && api && api.mini) {
      // 行数变了，窗口高度要跟着改
      api.mini.sync({ lyrics: !!on });
      pushMini(true);
    }
  }

  /** 设置里的开关（复用主界面的 .switch 样式） */
  function switchEl(checked, onChange) {
    const el = U.el('button', { class: 'switch' + (checked ? ' is-on' : ''), type: 'button' });
    el.setAttribute('role', 'switch');
    el.setAttribute('aria-checked', checked ? 'true' : 'false');
    el.addEventListener('click', () => {
      const on = !el.classList.contains('is-on');
      el.classList.toggle('is-on', on);
      el.setAttribute('aria-checked', on ? 'true' : 'false');
      onChange(on);
    });
    return { el };
  }

  /** 把滑块当前值画到轨道上（--fill 供 css 渐变使用） */
  function paintRange(input) {
    const min = Number(input.min) || 0;
    const max = Number(input.max) || 100;
    const v = Number(input.value);
    input.style.setProperty('--fill', (max > min ? ((v - min) / (max - min)) * 100 : 0) + '%');
  }

  /* ==================== 桌面歌词（安卓系统悬浮窗 · D2 经典双行） ====================
     开关/字号/配色/透明度/锁定由原生持久化（muonify_desk_lyric），这里镜像一份给设置面板。
     歌词内容与播放进度不在这里管：bridge.js 里统一推给原生。 */
  let dlMirror = { on: false, locked: false, size: 1, tone: 0, opacity: 100, canDraw: false, visible: false };
  let dlPaint = null;

  function dlSummary(s) {
    if (!s || !s.on) return '关';
    const sz = ['小', '标准', '大'][s.size] || '标准';
    const tn = ['自动', '白字', '深字'][s.tone] || '自动';
    return '开 · ' + sz + ' · ' + tn + (s.locked ? ' · 已锁定' : '');
  }

  function bindDeskLyric() {
    const dl = api && api.deskLyric;
    if (!dl || !dl.available) return;
    dl.getState().then((s) => {
      if (s) dlMirror = Object.assign({}, dlMirror, s);
    });
    dl.onState((s) => {
      dlMirror = Object.assign({}, dlMirror, s);
      if (dlPaint) dlPaint();
    });
    if (dl.onPermission) {
      dl.onPermission((p) => {
        if (p && p.granted && p.autoEnabled) MU.island.notify('已获得悬浮窗权限，桌面歌词已开启', 'done');
      });
    }
    // Android 7 等老系统上没更新的 WebView 不支持 color-mix()/dvh，界面会掉颜色
    const legacy = document.documentElement.getAttribute('data-legacy-webview');
    if (legacy) {
      setTimeout(() => {
        MU.island.notify('系统 WebView 版本偏旧（Chrome ' + legacy + '），建议更新 Android System WebView', 'info');
      }, 2600);
    }
  }

  function buildOverlayGroup(out) {
    const dl = api && api.deskLyric;
    if (!dl || !dl.available) return;
    let permWanted = false;
    let everConnected = false;

    out.push(
      U.el('div', {
        class: 'set-hint',
        text: '离开 Muonify 后浮在桌面上的纯文字歌词（无底座）：当前句逐字亮起，下一句半透明预告。应用内与歌词页不显示；没有同步歌词时也不显示。',
      })
    );

    // 开关
    const onRow = U.el('div', { class: 'modal__row' });
    const onLeft = U.el('div');
    onLeft.appendChild(U.el('div', { text: '显示桌面歌词' }));
    onLeft.appendChild(U.el('small', { text: '点按悬浮文字回到应用，长按出菜单，拖动可移动' }));
    onRow.appendChild(onLeft);
    const onSw = switchEl(false, (v) => {
      if (!v) {
        dl.set({ on: false }).then((r) => {
          if (r) {
            dlMirror = Object.assign({}, dlMirror, r);
            paintAll();
          }
        });
        return;
      }
      if (!dlMirror.canDraw) {
        permWanted = true;
        dl.openPermissionSettings(true).then((r) => {
          if (!r || !r.ok) {
            permWanted = false;
            MU.island.notify('打不开悬浮窗权限页，请到系统设置里手动允许「显示在其他应用上层」', 'error');
          }
          paintAll();
        });
        paintAll();
        return;
      }
      dl.set({ on: true }).then((r) => {
        if (r && r.needPermission) {
          permWanted = true;
          dl.openPermissionSettings(true);
          paintAll();
          return;
        }
        if (r) {
          dlMirror = Object.assign({}, dlMirror, r);
          paintAll();
          if (dlMirror.on) MU.island.notify('桌面歌词已开启，回到桌面就会浮出来', 'done');
        }
      });
    });
    onRow.appendChild(onSw.el);
    out.push(onRow);

    const permNote = U.el('div', {
      class: 'set-hint dl-perm',
      text: '需要「显示在其他应用上层」权限：在系统列表里找到 Muonify（可点右上角搜索）打开开关并返回，桌面歌词会自动开启。',
    });
    permNote.hidden = true;
    out.push(permNote);

    // 锁定
    const lockRow = U.el('div', { class: 'modal__row' });
    const lockLeft = U.el('div');
    lockLeft.appendChild(U.el('div', { text: '锁定位置（触摸穿透）' }));
    lockLeft.appendChild(U.el('small', { text: '锁定后整层不接收触摸、锁头收起，只剩文字；可在这里解锁' }));
    lockRow.appendChild(lockLeft);
    const lockSw = switchEl(false, (v) => {
      dl.set({ locked: v }).then((r) => {
        if (r) {
          dlMirror = Object.assign({}, dlMirror, r);
          paintAll();
          if (v) MU.island.notify('桌面歌词已锁定：整层不再接收触摸', 'info');
        }
      });
    });
    lockRow.appendChild(lockSw.el);
    out.push(lockRow);

    // 字号
    const sizeRow = U.el('div', { class: 'modal__row modal__row--stack' });
    sizeRow.appendChild(U.el('div', { class: 'set-head' }, [U.el('div', { text: '字号' })]));
    const sizeSeg = U.el('div', { class: 'seg seg--full' });
    [
      ['小', 0, '30'],
      ['标准', 1, '34'],
      ['大', 2, '39'],
    ].forEach(([label, idx, px]) => {
      const b = U.el('button', { class: 'seg__btn', type: 'button' }, [
        U.el('span', { class: 'seg__t', text: label }),
        U.el('small', { class: 'seg__d', text: px }),
      ]);
      b.dataset.size = String(idx);
      b.addEventListener('click', () => {
        dlMirror.size = idx;
        paintAll();
        dl.set({ size: idx }).then((r) => {
          if (r) {
            dlMirror = Object.assign({}, dlMirror, r);
            paintAll();
          }
        });
      });
      sizeSeg.appendChild(b);
    });
    sizeRow.appendChild(sizeSeg);
    out.push(sizeRow);

    // 配色
    const toneRow = U.el('div', { class: 'modal__row modal__row--stack' });
    toneRow.appendChild(U.el('div', { class: 'set-head' }, [U.el('div', { text: '配色' })]));
    const toneSeg = U.el('div', { class: 'seg seg--full' });
    [
      ['自动', 0, '随系统'],
      ['白字', 1, '深底'],
      ['深字', 2, '浅底'],
    ].forEach(([label, idx, desc]) => {
      const b = U.el('button', { class: 'seg__btn', type: 'button' }, [
        U.el('span', { class: 'seg__t', text: label }),
        U.el('small', { class: 'seg__d', text: desc }),
      ]);
      b.dataset.tone = String(idx);
      b.addEventListener('click', () => {
        dlMirror.tone = idx;
        paintAll();
        dl.set({ tone: idx }).then((r) => {
          if (r) {
            dlMirror = Object.assign({}, dlMirror, r);
            paintAll();
          }
        });
      });
      toneSeg.appendChild(b);
    });
    toneRow.appendChild(toneSeg);
    out.push(toneRow);

    // 透明度
    const opRow = U.el('div', { class: 'modal__row modal__row--stack' });
    const opHead = U.el('div', { class: 'set-head' });
    opHead.appendChild(U.el('div', { text: '透明度' }));
    const opVal = U.el('small', { class: 'num', text: '100%' });
    opHead.appendChild(opVal);
    opRow.appendChild(opHead);
    const opRange = U.el('input', {
      type: 'range',
      class: 'slider',
      min: '20',
      max: '100',
      step: '1',
      value: '100',
    });
    opRow.appendChild(opRange);
    out.push(opRow);
    let opTimer = 0;
    opRange.addEventListener('input', () => {
      const v = parseInt(opRange.value, 10);
      opVal.textContent = v + '%';
      paintRange(opRange);
      dlMirror.opacity = v;
      clearTimeout(opTimer);
      opTimer = setTimeout(() => {
        dl.set({ opacity: v });
      }, 90);
    });

    out.push(
      U.el('div', {
        class: 'set-hint',
        text: '未锁定时：拖动移动（松手靠边留 12dp）、点按回应用、长按出菜单、双指上下滑调透明度、点右侧锁头锁定。锁定后整层触摸穿透、锁头收起，回到这里解锁。',
      })
    );

    const setSwitch = (sw, v) => {
      sw.el.classList.toggle('is-on', !!v);
      sw.el.setAttribute('aria-checked', v ? 'true' : 'false');
    };

    function paintAll() {
      if (onRow.isConnected) everConnected = true;
      else if (everConnected) {
        if (dlPaint === paintAll) dlPaint = null;
        return;
      }
      const s = dlMirror;
      setSwitch(onSw, s.on);
      setSwitch(lockSw, s.locked);
      for (const b of sizeSeg.children) b.classList.toggle('is-active', Number(b.dataset.size) === s.size);
      for (const b of toneSeg.children) b.classList.toggle('is-active', Number(b.dataset.tone) === s.tone);
      opVal.textContent = s.opacity + '%';
      if (document.activeElement !== opRange) opRange.value = String(s.opacity);
      paintRange(opRange);
      permNote.hidden = !(permWanted && !s.canDraw && !s.on);
      const sg = onRow.closest('.set-group');
      const sEl = sg && sg.querySelector('.set-group__s');
      if (sEl) sEl.textContent = dlSummary(s);
    }
    dlPaint = paintAll;
    paintAll();
    dl.getState().then((s) => {
      if (s) {
        dlMirror = Object.assign({}, dlMirror, s);
        paintAll();
      }
    });
  }

  /* ==================== settings ==================== */
  /** 背景来源：跟随封面 / 背景库（导入式，见 bg-lib.js） */
  function bgPickerRow(label, hint, getCfg, onChange) {
    const row = U.el('div', { class: 'modal__row modal__row--stack' });
    const head = U.el('div', { class: 'set-head' });
    const left = U.el('div');
    left.appendChild(U.el('div', { text: label }));
    if (hint) left.appendChild(U.el('small', { text: hint }));
    head.appendChild(left);

    // 标题和分段放在同一行，设置面板能短一截
    const seg = U.el('div', { class: 'seg seg--inline' });
    const note = U.el('small', { class: 'set-note' });

    const paint = () => {
      const cur = getCfg() || { mode: 'cover' };
      const isLib = (cur.mode || 'cover') !== 'cover';
      for (const b of seg.children) b.classList.toggle('is-active', (b.dataset.mode === 'lib') === isLib);
      const p = MU.BgLayer.pathOf(cur);
      note.textContent = p ? cur.name || MU.BgLayer.shortPath(p) : '把封面糊成一层底图';
    };

    const cover = U.el('button', { class: 'seg__btn', text: '跟随封面' });
    cover.dataset.mode = 'cover';
    cover.addEventListener('click', () => {
      onChange({ mode: 'cover', path: null });
      paint();
    });

    const isAndroid = document.documentElement.dataset.shell === 'android';
    const lib = U.el('button', { class: 'seg__btn', text: isAndroid ? '我的背景…' : '背景库…' });
    lib.dataset.mode = 'lib';
    lib.addEventListener('click', () => {
      MU.BgLibUI.open({
        current: getCfg,
        onPick: (cfg) => {
          onChange(cfg);
          paint();
        },
      });
    });
    seg.append(cover, lib);

    head.appendChild(seg);
    row.appendChild(head);
    row.appendChild(note);
    paint();
    return row;
  }

  /* 「上次清理」只写个大概就够：用户想知道的是「最近清过没有」 */
  function relTime(ts) {
    if (!ts) return '从未清理';
    const d = Date.now() - Number(ts);
    if (!isFinite(d) || d < 0) return '刚刚';
    if (d < 60e3) return '刚刚';
    if (d < 3600e3) return Math.round(d / 60e3) + ' 分钟前';
    if (d < 86400e3) return Math.round(d / 3600e3) + ' 小时前';
    return Math.round(d / 86400e3) + ' 天前';
  }

  /** 许可文件全文：直接从包内读，改了 LICENSE 不用重新发版也能核对 */
  function openDoc(file, title) {
    const body = U.el('div', { class: 'docview' });
    body.appendChild(U.el('div', { class: 'modal__title', text: title }));
    const pre = U.el('pre', { class: 'docview__body', text: '读取中…' });
    body.appendChild(pre);
    const foot = U.el('div', { class: 'modal__foot' });
    const back = U.el('button', { class: 'btn', text: '返回' });
    back.addEventListener('click', () => MU.bus.emit('ui:modalClose'));
    foot.appendChild(back);
    body.appendChild(foot);

    fetch(file, { cache: 'no-cache' })
      .then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then((text) => {
        pre.textContent = text;
      })
      .catch((err) => {
        pre.textContent = '读不到 ' + file + '：' + ((err && err.message) || err);
      });

    MU.bus.emit('ui:modal', { content: body });
  }

  function openSettings() {
    const cfg = miniConfig();
    const body = U.el('div', { class: 'settings' });
    /* 手机上只有底部那颗「完成」当出口，滚到中间时够不着。
       标题行右侧补一颗 ×，位置固定、永远可点。 */
    const mHead = U.el('div', { class: 'modal__head' });
    mHead.appendChild(U.el('div', { class: 'modal__title', text: '设置' }));
    const mX = U.el('button', { class: 'modal__x', type: 'button', title: '关闭' }, [U.icon('close')]);
    mX.addEventListener('click', () => MU.bus.emit('ui:modalClose'));
    mHead.appendChild(mX);
    body.appendChild(mHead);

    /* 第十二轮 · 设置分类收纳：先把每组的内容收进数组，函数末尾统一装进折叠组 */
    const G = { look: [], play: [], lyric: [], home: [], store: [], about: [], desk: [], overlay: [] };

    // 底栏质感：液态玻璃（默认）/ 磨砂（第二主题），只影响 Dock 与收纳页。
    // 主题切换只走右上角那一颗（设置里不再放重复入口）。
    const dockRow = U.el('div', { class: 'modal__row modal__row--stack set-dock-row' });
    dockRow.appendChild(U.el('div', { class: 'set-dock-title', text: '底栏质感' }));
    dockRow.appendChild(
      U.el('small', { class: 'set-dock-note', text: '只作用于底部导航、播放胶囊与收纳页，两套都可随时换' })
    );
    const dockSeg = U.el('div', { class: 'seg seg--full' });
    const paintDock = () => {
      const cur = MU.state.dockTheme === 'frost' ? 'frost' : 'glass';
      for (const b of dockSeg.children) b.classList.toggle('is-active', b.dataset.dock === cur);
    };
    for (const d of [
      { id: 'glass', label: '液态玻璃', desc: '通透 · 边缘折射' },
      { id: 'frost', label: '磨砂', desc: '更实的底 · 更安静' },
    ]) {
      const b = U.el('button', { class: 'seg__btn', type: 'button' }, [
        U.el('span', { class: 'seg__t', text: d.label }),
        U.el('small', { class: 'seg__d', text: d.desc }),
      ]);
      b.dataset.dock = d.id;
      b.addEventListener('click', () => {
        MU.state.dockTheme = d.id;
        document.documentElement.dataset.dockTheme = d.id;
        if (MU.store && MU.store.save) MU.store.save();
        paintDock();
      });
      dockSeg.appendChild(b);
    }
    dockRow.appendChild(dockSeg);
    G.look.push(dockRow);
    paintDock();

    /* 背景适配（第十二轮）：横屏里的竖图 —— 智能=模糊铺底+完整显示 / 铺满 / 完整 */
    const fitRow = U.el('div', { class: 'modal__row modal__row--stack' });
    const fitHead = U.el('div', { class: 'set-head' });
    const fitLeft = U.el('div');
    fitLeft.appendChild(U.el('div', { text: '背景适配' }));
    fitLeft.appendChild(U.el('small', { text: '横屏里的竖图：智能＝模糊铺底＋完整显示；铺满＝旧行为；完整＝永不裁切' }));
    fitHead.appendChild(fitLeft);
    fitRow.appendChild(fitHead);
    const fitSeg = U.el('div', { class: 'seg seg--full' });
    const paintFit = () => {
      const cur = MU.state.bgFit === 'cover' || MU.state.bgFit === 'contain' ? MU.state.bgFit : 'smart';
      for (const b of fitSeg.children) b.classList.toggle('is-active', b.dataset.fit === cur);
    };
    for (const o of [
      { id: 'smart', label: '智能', desc: '竖图完整' },
      { id: 'cover', label: '铺满', desc: '裁切换满屏' },
      { id: 'contain', label: '完整', desc: '永不裁切' },
    ]) {
      const b = U.el('button', { class: 'seg__btn', type: 'button' }, [
        U.el('span', { class: 'seg__t', text: o.label }),
        U.el('small', { class: 'seg__d', text: o.desc }),
      ]);
      b.dataset.fit = o.id;
      b.addEventListener('click', () => {
        MU.state.bgFit = o.id;
        if (MU.store && MU.store.save) MU.store.save();
        paintFit();
        if (MU.BgLayer && MU.BgLayer.refitAll) MU.BgLayer.refitAll();
        // 组头摘要即时跟着变（不必等折叠再刷新）
        const sg = fitRow.closest('.set-group');
        const sEl = sg && sg.querySelector('.set-group__s');
        if (sEl) {
          const gOn = MU.state.glassRefract == null ? refractAuto() : !!MU.state.glassRefract;
          sEl.textContent =
            '底栏' + (MU.state.dockTheme === 'frost' ? '磨砂' : '液态玻璃') +
            ' · 适配' + ({ cover: '铺满', contain: '完整' }[MU.state.bgFit] || '智能') +
            ' · 折射' + (gOn ? '开' : '关');
        }
      });
      fitSeg.appendChild(b);
    }
    fitRow.appendChild(fitSeg);
    G.look.push(fitRow);
    paintFit();

    /* 安卓：桌面歌词（系统悬浮窗 D2 经典双行），只在装了 DesktopLyric 插件的壳里出现 */
    buildOverlayGroup(G.overlay);

    G.desk.push(U.el('div', { class: 'set-sec__title', text: '桌面悬浮窗' }));

    // 开关
    const onRow = U.el('div', { class: 'modal__row' });
    const onLeft = U.el('div');
    onLeft.appendChild(U.el('div', { text: '显示悬浮窗' }));
    onLeft.appendChild(U.el('small', { text: '一个独立小窗，压在其他窗口上面' }));
    onRow.appendChild(onLeft);
    const onSw = switchEl(cfg.on, (v) => {
      if (v) openMini();
      else closeMini();
    });
    onRow.appendChild(onSw.el);
    G.desk.push(onRow);

    // 歌词开关（和小窗里那颗按钮同一份状态）
    const lyrRow = U.el('div', { class: 'modal__row' });
    const lyrLeft = U.el('div');
    lyrLeft.appendChild(U.el('div', { text: '显示歌词' }));
    lyrLeft.appendChild(U.el('small', { text: '显示当前一行和下一行，窗口会自动加高' }));
    lyrRow.appendChild(lyrLeft);
    const lyrSw = switchEl(cfg.lyrics, (v) => {
      setMiniLyrics(v);
      // 让小窗上的那颗按钮也点亮，别两边对不上
      pushMini(true);
    });
    lyrRow.appendChild(lyrSw.el);
    G.desk.push(lyrRow);

    // 宽度
    const sizeRow = U.el('div', { class: 'modal__row modal__row--stack' });
    const sizeHead = U.el('div', { class: 'set-head' });
    sizeHead.appendChild(U.el('div', { text: '宽度' }));
    const sizeVal = U.el('small', { class: 'num', text: `${cfg.w} px` });
    sizeHead.appendChild(sizeVal);
    sizeRow.appendChild(sizeHead);
    const range = U.el('input', {
      type: 'range',
      class: 'slider',
      min: '240',
      max: '560',
      step: '10',
      value: String(cfg.w),
    });
    sizeRow.appendChild(range);
    G.desk.push(sizeRow);

    paintRange(range);
    range.addEventListener('input', () => {
      const w = parseInt(range.value, 10);
      sizeVal.textContent = `${w} px`;
      paintRange(range);
      saveMini({ w });
      if (miniState.open && api && api.mini) api.mini.sync({ w });
    });

    // 置顶
    // 背景不透明度：这一档只管卡片那层底板，文字始终清晰，调到 0 就只剩字浮在桌面上
    const bgRow = U.el('div', { class: 'modal__row modal__row--stack' });
    const bgHead = U.el('div', { class: 'set-head' });
    bgHead.appendChild(U.el('div', { text: '背景' }));
    const bgVal = U.el('small', { class: 'num', text: `${Math.round(cfg.bg * 100)}%` });
    bgHead.appendChild(bgVal);
    bgRow.appendChild(bgHead);
    const bgRange = U.el('input', {
      type: 'range',
      class: 'slider',
      min: '0',
      max: '100',
      step: '1',
      value: String(Math.round(cfg.bg * 100)),
    });
    bgRow.appendChild(bgRange);
    G.desk.push(bgRow);

    paintRange(bgRange);
    bgRange.addEventListener('input', () => {
      const v = parseInt(bgRange.value, 10);
      bgVal.textContent = v === 0 ? '0%（只剩文字）' : `${v}%`;
      paintRange(bgRange);
      saveMini({ bg: v / 100 });
      pushMini(true); // 背景由渲染层画，走状态推送
    });

    // 不透明度（0-100 满量程，数值和滑块位置一一对应）
    const OP_MIN = 12; // 和主进程 MIN_OPACITY 一致：再低窗口就看不见了
    const opRow = U.el('div', { class: 'modal__row modal__row--stack' });
    const opHead = U.el('div', { class: 'set-head' });
    opHead.appendChild(U.el('div', { text: '窗口不透明度' }));
    const opPct = (v) => Math.max(OP_MIN, v);
    const opText = (v) => (v < OP_MIN ? `${v}% → 实际 ${OP_MIN}%` : `${v}%`);
    const opVal = U.el('small', { class: 'num', text: opText(Math.round(cfg.opacity * 100)) });
    opHead.appendChild(opVal);
    opRow.appendChild(opHead);
    const opRange = U.el('input', {
      type: 'range',
      class: 'slider',
      min: '0',
      max: '100',
      step: '1',
      value: String(Math.round(cfg.opacity * 100)),
    });
    opRow.appendChild(opRange);
    G.desk.push(opRow);

    paintRange(opRange);
    opRange.addEventListener('input', () => {
      const v = parseInt(opRange.value, 10);
      opVal.textContent = opText(v);
      paintRange(opRange);
      saveMini({ opacity: opPct(v) / 100 });
      if (miniState.open && api && api.mini) api.mini.sync({ opacity: opPct(v) / 100 });
    });

    // 置顶
    const topRow = U.el('div', { class: 'modal__row' });
    const topLeft = U.el('div');
    topLeft.appendChild(U.el('div', { text: '始终置顶' }));
    topLeft.appendChild(U.el('small', { text: '关掉后可以被其他窗口盖住' }));
    topRow.appendChild(topLeft);
    const topSw = switchEl(cfg.alwaysOnTop, (v) => {
      saveMini({ alwaysOnTop: v });
      if (miniState.open && api && api.mini) api.mini.sync({ alwaysOnTop: v });
    });
    topRow.appendChild(topSw.el);
    G.desk.push(topRow);

    G.desk.push(
      U.el('div', {
        class: 'set-hint',
        text: '背景调到 0% 只剩文字和封面。拖动移动，双击收起；播放条上的小窗按钮也能开关。',
      })
    );

    /* 手机上没有悬浮窗这回事：桌面悬浮窗那几行只进 G.desk，安卓壳装组时直接跳过 */

    /* ---------------- 歌词页 / 首页 背景 ---------------- */

    /* 姿态：横屏（默认，沉浸全屏）/ 竖屏 / 跟着手机转。
       横屏和竖屏是同一套版式，切的是分组样式，不是两套页面。 */
    const orientRow = U.el('div', { class: 'modal__row modal__row--stack' });
    const orientHead = U.el('div', { class: 'set-head' });
    const orientLeft = U.el('div');
    orientLeft.appendChild(U.el('div', { text: '歌词页姿态' }));
    orientLeft.appendChild(U.el('small', { text: '横屏会锁方向并隐藏状态栏，轻点画面唤出按钮' }));
    orientHead.appendChild(orientLeft);
    orientRow.appendChild(orientHead);

    const ORIENT_OPTS = [
      { id: 'landscape', label: '横屏' },
      { id: 'portrait', label: '竖屏' },
      { id: 'auto', label: '跟随手机' },
    ];
    /* 三个选项横排会把说明挤成一条窄缝，所以分段控件单独占一行 */
    const orientSeg = U.el('div', { class: 'seg' });
    const paintOrient = () => {
      const cur = MU.state.lyrOrient || 'landscape';
      for (const b of orientSeg.children) b.classList.toggle('is-active', b.dataset.orient === cur);
    };
    for (const o of ORIENT_OPTS) {
      const b = U.el('button', { class: 'seg__btn', text: o.label });
      b.dataset.orient = o.id;
      b.addEventListener('click', () => {
        if (MU.lyricsView) MU.lyricsView.setOrient(o.id);
        else MU.store.set('lyrOrient', o.id, true);
        paintOrient();
      });
      orientSeg.appendChild(b);
    }
    orientRow.appendChild(orientSeg);
    /* 只有安卓壳能锁方向；桌面窗口本来就是一个可以随便拉的窗口，不留这条假开关 */
    if (document.documentElement.dataset.shell === 'android') {
      G.lyric.push(orientRow);
      paintOrient();
    }

    /* 均衡器：五段 Biquad 挂在播放器输出前，预设即时生效并持久化 */
    const eqRow = U.el('div', { class: 'modal__row modal__row--stack' });
    const eqHead = U.el('div', { class: 'set-head' });
    const eqLeft = U.el('div');
    eqLeft.appendChild(U.el('div', { text: '均衡器' }));
    eqLeft.appendChild(U.el('small', { text: '80Hz · 250Hz · 1kHz · 4kHz · 12kHz 五段，关闭时全平直' }));
    eqHead.appendChild(eqLeft);
    eqRow.appendChild(eqHead);
    const eqSeg = U.el('div', { class: 'seg' });
    const paintEq = () => {
      const cur = MU.player ? MU.player.eqMode() : 'off';
      for (const b of eqSeg.children) b.classList.toggle('is-active', b.dataset.eq === cur);
    };
    const presets = MU.EQ_PRESETS || { off: { label: '关闭' } };
    for (const id of Object.keys(presets)) {
      const b = U.el('button', { class: 'seg__btn', text: presets[id].label });
      b.dataset.eq = id;
      b.addEventListener('click', () => {
        if (MU.player) MU.player.setEq(id);
        paintEq();
      });
      eqSeg.appendChild(b);
    }
    eqRow.appendChild(eqSeg);
    G.play.push(eqRow);
    paintEq();

    /* 切歌过渡：双甲板预热下一首；智能模式按尾部能量决定叠化时长 */
    const xfRow = U.el('div', { class: 'modal__row modal__row--stack' });
    const xfHead = U.el('div', { class: 'set-head' });
    const xfLeft = U.el('div');
    xfLeft.appendChild(U.el('div', { text: '切歌过渡' }));
    xfLeft.appendChild(U.el('small', { text: '智能：尾部安静就贴着接，硬切歌才叠 3 秒' }));
    xfHead.appendChild(xfLeft);
    xfRow.appendChild(xfHead);
    const xfSeg = U.el('div', { class: 'seg' });
    const paintXf = () => {
      const cur = MU.state.xfade || 'smart';
      for (const b of xfSeg.children) b.classList.toggle('is-active', b.dataset.xf === cur);
    };
    for (const o of [
      { id: 'smart', label: '智能' },
      { id: 'crossfade', label: '叠化' },
      { id: 'gapless', label: '无缝' },
      { id: 'off', label: '关闭' },
    ]) {
      const b = U.el('button', { class: 'seg__btn', text: o.label });
      b.dataset.xf = o.id;
      b.addEventListener('click', () => {
        MU.store.set('xfade', o.id, true);
        paintXf();
      });
      xfSeg.appendChild(b);
    }
    xfRow.appendChild(xfSeg);
    G.play.push(xfRow);
    paintXf();

    /* 睡眠定时：到点淡出 1.4s 再暂停；「播完这首」不做叠化，等 ended 停住 */
    const slRow = U.el('div', { class: 'modal__row modal__row--stack' });
    const slHead = U.el('div', { class: 'set-head' });
    const slLeft = U.el('div');
    slLeft.appendChild(U.el('div', { text: '睡眠定时' }));
    slLeft.appendChild(U.el('small', { text: '到点淡出后暂停；「播完这首」等当前这首结束再停' }));
    slHead.appendChild(slLeft);
    slRow.appendChild(slHead);
    const slSeg = U.el('div', { class: 'seg' });
    const paintSl = () => {
      const p = MU.player || {};
      const cur = p._sleepOnEnd ? 'end' : p.sleepAt ? 'm' + p._sleepOpt : 'off';
      for (const b of slSeg.children) b.classList.toggle('is-active', b.dataset.sl === cur);
      if (cur !== 'off' && p.sleepAt) {
        const left = Math.max(1, Math.round((p.sleepAt - Date.now()) / 60000));
        slLeft.lastChild.textContent = `还剩约 ${left} 分钟，到点自动淡出暂停`;
      } else {
        slLeft.lastChild.textContent = '到点淡出后暂停；「播完这首」等当前这首结束再停';
      }
    };
    for (const o of [
      { id: 'off', label: '关闭', v: 0 },
      { id: '15', label: '15 分', v: 15 },
      { id: '30', label: '30 分', v: 30 },
      { id: '60', label: '60 分', v: 60 },
      { id: 'end', label: '播完这首', v: 'end' },
    ]) {
      const b = U.el('button', { class: 'seg__btn', text: o.label });
      b.dataset.sl = o.id === 'off' ? 'off' : o.id === 'end' ? 'end' : 'm' + o.v;
      b.addEventListener('click', () => {
        if (MU.player) MU.player.setSleep(o.v);
        paintSl();
      });
      slSeg.appendChild(b);
    }
    slRow.appendChild(slSeg);
    G.play.push(slRow);
    paintSl();

    /* 自动换源：当前音源取不到流或正在冷却时，去其它音源按标题 + 歌手 + 时长找同一首 */
    const swRow = U.el('div', { class: 'modal__row modal__row--stack' });
    const swHead = U.el('div', { class: 'set-head' });
    const swLeft = U.el('div');
    swLeft.appendChild(U.el('div', { text: '自动换源' }));
    swLeft.appendChild(U.el('small', { text: '当前音源取不到流时，去其它音源找同一首接着播' }));
    swHead.appendChild(swLeft);
    swRow.appendChild(swHead);
    const swSeg = U.el('div', { class: 'seg' });
    const paintSw = () => {
      const on = (MU.state.autoSwap !== undefined ? MU.state.autoSwap : true) !== false;
      for (const b of swSeg.children) b.classList.toggle('is-active', b.dataset.sw === (on ? 'on' : 'off'));
    };
    for (const o of [
      { id: 'on', label: '开' },
      { id: 'off', label: '关' },
    ]) {
      const b = U.el('button', { class: 'seg__btn', text: o.label });
      b.dataset.sw = o.id;
      b.addEventListener('click', () => {
        MU.store.set('autoSwap', o.id === 'on', true);
        paintSw();
      });
      swSeg.appendChild(b);
    }
    swRow.appendChild(swSeg);
    G.play.push(swRow);
    paintSw();

    const rhythmRow = U.el('div', { class: 'modal__row' });
    const rhythmLeft = U.el('div');
    rhythmLeft.appendChild(U.el('div', { text: '纯音乐自动进入节奏画面' }));
    rhythmLeft.appendChild(U.el('small', { text: '歌词显示约 5 秒后进入四轨节奏画面' }));
    rhythmRow.appendChild(rhythmLeft);
    const rhythmSw = switchEl(MU.state.rhythmAuto !== false, (v) => {
      MU.store.set('rhythmAuto', v);
    });
    rhythmRow.appendChild(rhythmSw.el);
    G.play.push(rhythmRow);

    /* 边缘折射要每帧做三次位移采样：高端机 60fps 无压力，低端机可以关掉。
       桌面本来就没有折射层，不显示这一行。 */
    if (document.documentElement.dataset.shell === 'android' || U.isPhoneLayout()) {
      const glassRow = U.el('div', { class: 'modal__row' });
      const glassLeft = U.el('div');
      glassLeft.appendChild(U.el('div', { text: '液态玻璃边缘折射' }));
      glassLeft.appendChild(
        U.el('small', { text: '底栏和播放条边缘会弯折背后的画面，关掉更省电' })
      );
      glassRow.appendChild(glassLeft);
      const glassOn = MU.state.glassRefract == null ? refractAuto() : !!MU.state.glassRefract;
      glassRow.appendChild(
        switchEl(glassOn, (v) => {
          MU.store.set('glassRefract', v);
          if (MU.glass) MU.glass.apply();
        }).el
      );
      G.look.push(glassRow);
    }

    /* 自定义背景（第十一轮）：安卓也放开 —— 原生 BgPlugin 从系统相册选图片/视频，
       复制进应用私有目录「我的背景」；主界面与歌词页分开设。 */
    const isAndroidShell = document.documentElement.dataset.shell === 'android';
    G.lyric.push(
      bgPickerRow(
        '背景',
        isAndroidShell ? '不选时跟随封面；从相册导入图片或视频' : null,
        () => MU.state.lyricBg,
        (c) => MU.lyricsView.setBg(c)
      )
    );

    G.home.push(
      bgPickerRow(
        '背景',
        isAndroidShell ? '主界面所有页面共用；歌词页可单独设' : null,
        () => MU.state.homeBg,
        (c) => setHomeBg(c)
      )
    );
    G.home.push(
      U.el('div', {
        class: 'set-hint',
        text: isAndroidShell
          ? '导入会把图片或视频复制一份进 Muonify，原文件不动；视频建议 mp4(H.264)，单文件过大时会提示。清缓存不会删掉背景库。'
          : '导入会把图片或视频复制一份进 Muonify，原文件不动。scene.pkg 只有壁纸引擎能渲染，先在那里录成 mp4 再导入。',
      })
    );

    /* 听歌记录入口卡（第十二轮）：显示累计摘要，点进去看统计与最近播放 */
    const recordCard = U.el('button', { class: 'entry-card', type: 'button' });
    const rcTxt = U.el('span', { class: 'entry-card__txt' });
    rcTxt.appendChild(U.el('span', { class: 'entry-card__t', text: '听歌记录' }));
    rcTxt.appendChild(U.el('span', { class: 'entry-card__s', text: MU.listenStats ? MU.listenStats.summary().text : '还没有记录' }));
    recordCard.appendChild(rcTxt);
    recordCard.appendChild(U.el('span', { class: 'entry-card__go', text: '查看 ›' }));
    recordCard.addEventListener('click', () => {
      MU.bus.emit('ui:modalClose');
      setTimeout(() => MU.bus.emit('ui:navigate', 'stats'), 80);
    });

    /* ---------------- 存储：缓存体积与清理 ---------------- */

    const cacheBox = U.el('div', { class: 'cache-box' });
    const cacheHead = U.el('div', { class: 'cache-head' });
    const cacheLeft = U.el('div');
    cacheLeft.appendChild(U.el('div', { text: '缓存' }));
    // 标题下面只说「清的是什么」，一行放得下，别把按钮挤到换行
    const cacheSub = U.el('small', { text: '封面图片和网页资源，删了会自动重下' });
    cacheLeft.appendChild(cacheSub);
    cacheHead.appendChild(cacheLeft);

    const clearBtn = U.el('button', { class: 'btn cache-clear', text: '清除缓存' });
    clearBtn.disabled = true;
    cacheHead.appendChild(clearBtn);
    cacheBox.appendChild(cacheHead);

    const sum = U.el('div', { class: 'cache-sum' });
    const totalEl = U.el('div', { class: 'cache-total', text: '—' });
    const metaEl = U.el('div', { class: 'cache-meta', text: '' });
    sum.appendChild(totalEl);
    sum.appendChild(metaEl);
    cacheBox.appendChild(sum);

    const listEl = U.el('div', { class: 'cache-list' });
    cacheBox.appendChild(listEl);

    const keepEl = U.el('div', { class: 'cache-keep' });
    cacheBox.appendChild(keepEl);
    G.store.push(cacheBox);

    let cacheInfo = null;
    const paintCache = (d) => {
      cacheInfo = d;
      totalEl.textContent = U.fmtSize(d.total);
      metaEl.textContent = '上次清理：' + relTime(MU.state.cacheClearedAt);
      listEl.replaceChildren();
      for (const g of d.groups || []) {
        const line = U.el('div', { class: 'cache-line' });
        const name = U.el('span', { class: 'cache-line__name' });
        name.appendChild(U.el('span', { text: g.label }));
        if (g.note) name.appendChild(U.el('em', { class: 'cache-line__note', text: g.note }));
        line.appendChild(name);
        line.appendChild(U.el('span', { class: 'cache-line__num', text: U.fmtSize(g.bytes) }));
        listEl.appendChild(line);
      }
      const kept = (d.kept || []).filter((k) => k.bytes > 0);
      keepEl.textContent = kept.length
        ? '不会被清理：' + kept.map((k) => `${k.label} ${U.fmtSize(k.bytes)}`).join(' · ')
        : '背景库和音源插件不占空间';
      clearBtn.disabled = !d.total;
    };

    /* 安卓走原生 Http.cacheInfo/cacheClear：统计 WebView 的网页/封面缓存与临时文件，
       清理只动这两类，登录态、设置、曲库索引不碰。桌面仍走 api.cache。 */
    const nativeHttp = () =>
      (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Http) || null;
    const androidCache = () =>
      document.documentElement.dataset.shell === 'android' && !!nativeHttp();
    if (androidCache()) cacheSub.textContent = '网页资源与封面缓存，删了会自动重下';

    const cacheInfoOf = () => {
      if (androidCache()) return nativeHttp().cacheInfo();
      if (api && api.cache) return api.cache.info();
      return Promise.reject(new Error('这台设备没有缓存统计接口'));
    };
    const cacheClearOf = () => {
      if (androidCache()) return nativeHttp().cacheClear();
      if (api && api.cache) return api.cache.clear();
      return Promise.reject(new Error('这台设备没有缓存清理接口'));
    };

    const readCache = () => {
      return cacheInfoOf()
        .then((r) => {
          if (!r || r.ok === false) throw new Error((r && r.error) || '读取失败');
          paintCache(r);
        })
        .catch((err) => {
          cacheSub.textContent = '读取失败：' + ((err && err.message) || err);
          totalEl.textContent = '—';
        });
    };

    clearBtn.addEventListener('click', async () => {
      clearBtn.disabled = true;
      clearBtn.textContent = '清理中…';
      try {
        const r = await cacheClearOf();
        if (!r || r.ok === false) throw new Error((r && r.error) || '清理失败');
        // 内存里的歌词/翻译缓存也一起清，别让「清过了」只是表面
        try { if (MU.lyricNet && MU.lyricNet.clear) MU.lyricNet.clear(); } catch {}
        MU.state.cacheClearedAt = Date.now();
        if (MU.store && MU.store.save) MU.store.save();
        const after = r.after || { total: 0, groups: [], kept: [] };
        paintCache(after);
        const freed = r.freed != null ? r.freed : 0;
        MU.island.notify(`已清理 ${U.fmtSize(freed)} 缓存`, 'done');
      } catch (err) {
        MU.island.notify('清理失败：' + ((err && err.message) || err), 'error');
        clearBtn.disabled = !(cacheInfo && cacheInfo.total);
      } finally {
        clearBtn.textContent = '清除缓存';
      }
    });

    readCache();

    G.store.push(
      U.el('div', {
        class: 'set-hint',
        text: '在线播放的音频不存到手机里；清理只删网页与封面缓存，不影响登录态、歌单、设置和播放记录，也不打断当前歌曲。',
      })
    );

    /* ---------------- 关于：许可与声明 ---------------- */

    const aboutBox = U.el('div', { class: 'about-box' });
    const aboutHead = U.el('div', { class: 'about-head' });
    const aboutName = U.el('div', { class: 'about-name', text: 'Muonify' });
    aboutHead.appendChild(aboutName);
    aboutHead.appendChild(U.el('div', { class: 'about-sub', text: 'Apache-2.0' }));
    aboutBox.appendChild(aboutHead);

    // 版本号：装机后以原生包信息为准，避免「设置里写的」和「装的」不是同一版
    const verLine = U.el('div', { class: 'about-line', text: '版本 —' });
    aboutBox.appendChild(verLine);
    if (api && api.version) {
      api
        .version()
        .then((v) => {
          if (v) verLine.textContent = '版本 ' + v;
        })
        .catch(() => {});
    }

    aboutBox.appendChild(
      U.el('div', {
        class: 'about-note',
        text: '仅供学习研究，不得商用。应用不提供、不存储任何音频文件；在线播放的音频、歌词和封面均来自第三方平台，版权归各平台及权利人所有。',
      })
    );

    const aboutLinks = U.el('div', { class: 'about-links' });
    const mkLink = (label, file) => {
      const b = U.el('button', { class: 'about-link', text: label });
      b.addEventListener('click', () => openDoc(file, label));
      return b;
    };
    aboutLinks.appendChild(mkLink('许可证全文', 'LICENSE.txt'));
    aboutLinks.appendChild(mkLink('第三方声明', 'NOTICE.txt'));
    const obLink = U.el('button', { class: 'about-link', type: 'button', text: '欢迎与偏好' });
    obLink.addEventListener('click', () => openOnboard({ mode: 'welcome', reopen: true }));
    aboutLinks.appendChild(obLink);
    aboutBox.appendChild(aboutLinks);
    G.about.push(aboutBox);

    const foot = U.el('div', { class: 'modal__foot' });

    // 版本号：从 package.json 读，改一处就够，设置页能直接核对当前跑的是哪版
    // 放在底栏左侧，不占内容高度，滚不滚动都看得见
    const verEl = U.el('div', { class: 'set-version', text: 'Muonify' });
    if (api && api.version) {
      api
        .version()
        .then((v) => {
          if (v) verEl.textContent = 'Muonify ' + v;
        })
        .catch(() => {});
    }
    foot.appendChild(verEl);

    const ok = U.el('button', { class: 'btn btn--primary', text: '完成' });
    /* 手机上标题行已经有 × 当出口，底部再放一颗「完成」就是同一个动作两个按钮。
       打上标记，由 16 段在手机档藏掉；桌面没有 ×，这颗按钮还是要的。 */
    ok.dataset.dismiss = '1';
    ok.addEventListener('click', () => MU.bus.emit('ui:modalClose'));
    foot.appendChild(ok);
    body.appendChild(foot);

    /* ==================== 第十二轮：分类 + 折叠收纳 ==================== */
    const fitName = () => ({ cover: '铺满', contain: '完整' }[MU.state.bgFit] || '智能');
    const sumPaint = {
      desk: () => '悬浮窗 · 歌词 · 不透明度',
      overlay: () => dlSummary(dlMirror),
      look: () =>
        '底栏' +
        (MU.state.dockTheme === 'frost' ? '磨砂' : '液态玻璃') +
        ' · 适配' +
        fitName() +
        ' · 折射' +
        ((MU.state.glassRefract == null ? refractAuto() : !!MU.state.glassRefract) ? '开' : '关'),
      play: () => {
        const eq = MU.player && MU.player.eqMode ? MU.player.eqMode() : 'off';
        const eqL = (MU.EQ_PRESETS && MU.EQ_PRESETS[eq] && MU.EQ_PRESETS[eq].label) || '关';
        const p = MU.player || {};
        const sleep = p._sleepOnEnd ? '播完停' : p.sleepAt ? '开' : '关';
        const xf = { smart: '智能', crossfade: '叠化', gapless: '无缝', off: '关' }[MU.state.xfade] || '智能';
        return '均衡器' + eqL + ' · 过渡' + xf + ' · 睡眠' + sleep;
      },
      lyric: () =>
        '姿态' +
        ({ landscape: '横屏', portrait: '竖屏', auto: '跟随手机' }[MU.state.lyrOrient || 'landscape'] || '横屏') +
        ' · 背景' +
        (MU.state.lyricBg && MU.state.lyricBg.path ? '自定义' : '跟随封面'),
      home: () => '背景' + (MU.state.homeBg && MU.state.homeBg.path ? '自定义' : '跟随封面'),
      record: () => (MU.listenStats ? MU.listenStats.summary().text : '还没有记录'),
      store: () => '上次清理 ' + relTime(MU.state.cacheClearedAt),
      about: () => 'Muonify · Apache-2.0',
    };
    const IS_ANDROID = document.documentElement.dataset.shell === 'android';
    const GROUPS = [
      // 桌面悬浮窗只在桌面壳出现；安卓壳不建这一组
      { key: 'desk', title: '桌面悬浮窗', rows: IS_ANDROID ? [] : G.desk },
      { key: 'overlay', title: '桌面歌词', rows: IS_ANDROID ? G.overlay : [] },
      { key: 'look', title: '外观与手感', rows: G.look },
      { key: 'play', title: '播放', rows: G.play },
      { key: 'lyric', title: '歌词页', rows: G.lyric },
      { key: 'home', title: '主界面', rows: G.home },
      { key: 'record', title: '听歌记录', rows: [recordCard] },
      { key: 'store', title: '存储', rows: G.store },
      { key: 'about', title: '关于', rows: G.about },
    ].filter((g) => g.rows && g.rows.length);

    const savedOpen = Array.isArray(MU.state.settingsOpen) ? MU.state.settingsOpen : ['play'];
    const openKeys = new Set(savedOpen);
    const groupEls = {};
    const chipEls = {};
    let chipLockUntil = 0; // 点 chip 平滑滚动期间别被滚动高亮抢走
    const chips = U.el('nav', { class: 'set-chips', 'aria-label': '设置分类' });

    function persistOpen() {
      MU.state.settingsOpen = Array.from(openKeys);
      try {
        if (MU.store && MU.store.save) MU.store.save();
      } catch (e) {}
    }

    /** 找到这个弹窗里真正在滚的那一层（手机是 .modal__body，桌面是 .settings） */
    function scrollerOf(start) {
      let n = (start && start.parentElement) || null;
      while (n && n !== document.body && n !== document.documentElement) {
        const cs = getComputedStyle(n);
        if (/(auto|scroll)/.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 4) return n;
        n = n.parentElement;
      }
      return document.getElementById('modal-body');
    }

    function syncChipsNow() {
      if (!chips.isConnected) return;
      if (performance.now() < chipLockUntil) return;
      const line = chips.getBoundingClientRect().bottom + 12;
      let cur = GROUPS[0].key;
      for (const c of GROUPS) {
        const r = groupEls[c.key].el.getBoundingClientRect();
        if (r.top <= line) cur = c.key;
      }
      for (const k in chipEls) chipEls[k].classList.toggle('is-active', k === cur);
    }

    function setGroupOpen(rec, open) {
      if (open) openKeys.add(rec.key);
      else openKeys.delete(rec.key);
      rec.el.classList.toggle('is-open', open);
      rec.head.setAttribute('aria-expanded', open ? 'true' : 'false');
      try {
        rec.body.inert = !open;
      } catch (e) {}
      if (sumPaint[rec.key]) rec.sum.textContent = sumPaint[rec.key]();
    }

    for (const c of GROUPS) {
      const el = U.el('section', { class: 'set-group', dataset: { group: c.key } });
      const head = U.el('button', { class: 'set-group__head', type: 'button', 'aria-expanded': 'false' });
      const txt = U.el('span', { class: 'set-group__txt' });
      txt.appendChild(U.el('span', { class: 'set-group__t', text: c.title }));
      const sum = U.el('span', { class: 'set-group__s', text: sumPaint[c.key] ? sumPaint[c.key]() : '' });
      txt.appendChild(sum);
      head.appendChild(txt);
      head.appendChild(U.el('span', { class: 'set-group__chev' }, [U.icon('chevron-down')]));
      const gb = U.el('div', { class: 'set-group__body' });
      const gin = U.el('div', { class: 'set-group__in' });
      for (const r of c.rows) if (r) gin.appendChild(r);
      gb.appendChild(gin);
      el.appendChild(head);
      el.appendChild(gb);
      groupEls[c.key] = { key: c.key, el, head, body: gb, sum };
      head.addEventListener('click', () => {
        const rec = groupEls[c.key];
        setGroupOpen(rec, !rec.el.classList.contains('is-open'));
        persistOpen();
      });
      const chip = U.el('button', { class: 'set-chip', type: 'button', text: c.title });
      chip.dataset.chip = c.key;
      chip.addEventListener('click', () => {
        const rec = groupEls[c.key];
        if (!rec.el.classList.contains('is-open')) {
          setGroupOpen(rec, true);
          persistOpen();
        }
        // 点谁就亮谁：平滑滚动期间锁住滚动高亮，滚完停在点击的这颗
        chipLockUntil = performance.now() + 1000;
        for (const k in chipEls) chipEls[k].classList.toggle('is-active', k === c.key);
        const sc = scrollerOf(rec.el);
        if (sc) {
          const top = rec.el.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - 46;
          sc.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
        }
      });
      chipEls[c.key] = chip;
      chips.appendChild(chip);
    }

    body.appendChild(chips);
    for (const c of GROUPS) body.appendChild(groupEls[c.key].el);
    // 页脚（版本号 / 完成）要在所有组之后：foot 先建好了，这里再放回末尾
    body.appendChild(foot);
    for (const c of GROUPS) setGroupOpen(groupEls[c.key], openKeys.has(c.key));

    // 滚动时高亮当前组（只挂一份，重开设置先摘掉上一次的监听）
    if (window.__setScrollOff) {
      try {
        window.__setScrollOff();
      } catch (e) {}
      window.__setScrollOff = null;
    }

    MU.bus.emit('ui:modal', { content: body });

    // 内容挂进 DOM 之后才找得到真正的滚动容器；下一帧再挂滚动监听与首次高亮
    requestAnimationFrame(() => {
      if (!chips.isConnected) return;
      const sc = scrollerOf(chips);
      if (!sc) return;
      let rafId = 0;
      const onSetScroll = () => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          syncChipsNow();
        });
      };
      sc.addEventListener('scroll', onSetScroll, { passive: true });
      window.__setScrollOff = () => sc.removeEventListener('scroll', onSetScroll);
      syncChipsNow();
    });
  }

  function bindMini() {
    const btn = $('#pb-mini');
    if (btn) btn.addEventListener('click', toggleMini);

    const setBtn = $('#btn-settings');
    if (setBtn) setBtn.addEventListener('click', openSettings);

    if (!api || !api.mini) {
      syncMiniButton();
      return;
    }

    // 悬浮窗上的控制：转发回主窗口执行，两个窗口永远只有一份播放状态
    api.mini.onCmd((cmd) => {
      if (!cmd) return;
      if (cmd === 'prev') MU.player.prev();
      else if (cmd === 'next') MU.player.next();
      else if (cmd === 'toggle') MU.player.toggle();
      else if (typeof cmd === 'object') {
        if (cmd.type === 'seek' && typeof cmd.ratio === 'number') MU.player.seekRatio(cmd.ratio);
        else if (cmd.type === 'hello') pushMini(true);
        else if (cmd.type === 'toggleLyrics') setMiniLyrics(!miniConfig().lyrics);
      }
    });

    api.mini.onMoved(({ x, y }) => saveMini({ x, y }));

    api.mini.onClosed(() => {
      miniState.open = false;
      saveMini({ on: false });
      syncMiniButton();
    });

    // 上次是开着的话，启动时自动恢复
    if (miniConfig().on) {
      setTimeout(() => openMini(), 1000);
    }
    syncMiniButton();
  }

  function bindPlaybar() {
    $('#pb-play').addEventListener('click', () => MU.player.toggle());
    $('#pb-prev').addEventListener('click', () => MU.player.prev());
    $('#pb-next').addEventListener('click', () => MU.player.next());
    $('#pb-mode').addEventListener('click', () => {
      MU.player.cycleMode();
      syncModeButton();
    });
    $('#pb-mute').addEventListener('click', () => MU.player.toggleMute());
    $('#pb-lyrics').addEventListener('click', () => MU.lyricsView.toggle());
    $('#pb-cover').addEventListener('click', () => {
      // 手机端：点封面/播放条进独立播放页，歌词改从播放页或 pb-lyrics 进
      if (U.isPhoneLayout && U.isPhoneLayout() && MU.nowPlay) {
        MU.nowPlay.open();
        return;
      }
      MU.lyricsView.openLyrics ? MU.lyricsView.openLyrics() : MU.lyricsView.openStage();
    });

    $('#pb-like').addEventListener('click', () => {
      const cur = MU.player.current;
      if (!cur) return;
      // 在线歌曲的心形同步的是平台账号；本地歌曲才是本地收藏
      if (cur.isRemote && cur.sourceId && MU.sources && MU.sources.likeSong) {
        MU.sources.likeSong(cur);
        return;
      }
      const liked = MU.library.toggleLike(cur);
      syncLikeButton(liked);
    });

    $('#pb-quality').addEventListener('click', (e) => {
      e.stopPropagation();
      openQualityMenu();
    });
    $('#pb-speed').addEventListener('click', (e) => {
      e.stopPropagation();
      openSpeedMenu();
    });
    MU.bus.on('player:rate', () => syncSpeedButton());
    syncSpeedButton();

    const vol = $('#pb-vol');
    vol.addEventListener('input', () => {
      const v = parseInt(vol.value, 10) / 100;
      MU.player.setVolume(v);
      syncPlaybarVolume();
    });

    // progress drag
    const track = $('#pb-track');
    let dragging = false;
    const seekFromEvent = (e) => {
      const rect = track.getBoundingClientRect();
      const r = U.clamp((e.clientX - rect.left) / rect.width, 0, 1);
      setProgressVisual(r);
      return r;
    };
    track.addEventListener('pointerdown', (e) => {
      dragging = true;
      track.setPointerCapture(e.pointerId);
      seekFromEvent(e);
    });
    track.addEventListener('pointermove', (e) => {
      if (dragging) seekFromEvent(e);
    });
    track.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      const r = seekFromEvent(e);
      MU.player.seekRatio(r);
    });
    track.addEventListener('pointercancel', () => {
      dragging = false;
    });

    // queue drawer
    $('#pb-queue').addEventListener('click', toggleQueue);
    $('#queue-close').addEventListener('click', () => closeQueue());

    MU.bus.on('player:track', (t) => {
      syncNowPlaying(t);
      renderQueue();
      MU.views.syncCurrentRows();
      pushMini(true);      if (t && MU.state.accentMode !== 'fixed') {
        MU.theme.fromUrl(MU.tags.coverUrl(t), t.id + ':' + document.documentElement.dataset.theme);
      }
      if (t) {
        // lazily resolve duration
        resolveDuration(t);
      }
    });
    MU.bus.on('player:time', ({ current, duration }) => {
      const player = MU.player;
      const audio = player && player.audio;
      /* 重启恢复曲目时音频还没 load，时钟会一直报 current=0，
         把恢复的进度刷回 0:00。这里在未加载且未播放时显示待恢复位置。 */
      const pending = player && player._pendingSeek;
      const shown = pending && !player.playing && audio && audio.readyState === 0 ? pending : current;
      const cur = $('#pb-cur');
      const dur = $('#pb-dur');
      if (cur) cur.textContent = U.fmtTime(shown);
      if (dur) dur.textContent = U.fmtTime(duration);
      if (duration > 0 && !dragging) {
        setProgressVisual(shown / duration);
      }
      pushMini(false);
    });
    // 重启恢复上次曲目：音频还没 load，先把上次的进度画在播放条上
    MU.bus.on('player:restore', ({ current, duration }) => {
      const cur = $('#pb-cur');
      const dur = $('#pb-dur');
      if (cur) cur.textContent = U.fmtTime(current);
      if (dur && duration > 0) dur.textContent = U.fmtTime(duration);
      if (duration > 0 && !dragging) setProgressVisual(current / duration);
    });
    MU.bus.on('player:playstate', (playing) => {
      document.body.classList.toggle('is-playing', playing);
      pushMini(true);
    });
    // 歌词取回来之后要补一次，否则小窗一直停在「暂无歌词」
    MU.bus.on('player:lyric', () => pushMini(true));
    MU.bus.on('player:queue', () => {
      renderQueue();
    });
    MU.bus.on('player:volume', () => syncPlaybarVolume());
    MU.bus.on('player:error', () => {
      MU.island.notify('这首播放不了，已跳过', 'error');
    });
    MU.bus.on('player:buffering', (on) => {
      if (on) MU.island.notify('正在缓冲…', 'info');
    });
    MU.bus.on('library:like', ({ id, liked }) => {
      if (MU.player.current && MU.player.current.id === id) syncLikeButton(liked);
    });
    // 在线歌曲的心形是平台那一侧的，状态变了要单独刷一次播放条
    MU.bus.on('source:like', () => {
      const cur = MU.player.current;
      if (cur && cur.isRemote && cur.sourceId && MU.sources && MU.sources.isLiked) {
        syncLikeButton(MU.sources.isLiked(cur));
      }
    });
    MU.bus.on('source:likedLoaded', () => {
      const cur = MU.player.current;
      if (cur && cur.isRemote && cur.sourceId && MU.sources && MU.sources.isLiked) {
        syncLikeButton(MU.sources.isLiked(cur));
      }
    });
    // 取流完成后才有真实音质，这时把播放条的徽标补上
    MU.bus.on('player:quality', (t) => {
      if (t && MU.player.current && t.id === MU.player.current.id) syncNowPlaying(t);
    });
    // 封面是后台异步补的：补到后播放条立刻换图，取色也跟着重算
    MU.bus.on('cover:ready', ({ id, url }) => {
      const cur = MU.player.current;
      if (!cur || !url || String(cur.id) !== String(id)) return;
      const img = $('#pb-cover-img');
      if (img) img.src = url;
      if (MU.state.accentMode !== 'fixed') {
        MU.theme.fromUrl(url, cur.id + ':' + document.documentElement.dataset.theme);
      }
    });
  }

  function setProgressVisual(r) {
    const fill = $('#pb-fill');
    if (fill) fill.style.width = (r * 100).toFixed(2) + '%';
  }

  function syncNowPlaying(t) {
    const title = $('#pb-title');
    const artist = $('#pb-artist');
    const img = $('#pb-cover-img');
    const badge = $('#pb-quality');
    if (!t) {
      title.textContent = '没有正在播放的歌曲';
      artist.textContent = '添加一个音乐文件夹开始';
      img.removeAttribute('src');
      if (badge) badge.hidden = true;
      syncLikeButton(false);
      return;
    }
    title.textContent = t.title || t.name;
    /* 专辑名常常就是歌名（单曲 / 纯音乐 / 翻唱），拼进来会把标题重复一整行，
       副标题于是变成「CR3 · 我撕裂我的身体（纯音乐版）」。交给 subtitleOf 去重。 */
    artist.textContent = U.subtitleOf(t) || '未知歌手';
    const coverNow = (MU.sources && MU.sources.coverFor ? MU.sources.coverFor(t) : '') || MU.tags.coverUrl(t);
    /* 本地文件的内嵌封面是 file:// 直链，WebView 有时读不到（要过 MediaServer），
       失败就退到程序生成的占位图，别在播放条上留一个破图图标。 */
    img.onerror = () => {
      img.onerror = null;
      const ph = MU.util.artPlaceholder(t, 320);
      if (ph && img.src !== ph) img.src = ph;
    };
    img.src = coverNow || MU.util.artPlaceholder(t, 320);
    // 平台没给封面的：后台找一张，找到再换，找不到就留着 logo
    if (t.isRemote && t.sourceId && !coverNow && MU.sources && MU.sources.ensureCover) {
      MU.sources.ensureCover(t).then((u) => {
        if (!u || !img.isConnected) return;
        if (MU.player.current && MU.player.current.id !== t.id) return;
        img.src = u;
      });
    }
    if (badge) {
      const q = U.qualityOf(t);
      // 音质徽标只写音质（无损 / 320k / 128k…）；换源后的来源名不再拼进这里
      // 在线曲目才有档位可选，本地文件是原文件直出
      badge.classList.toggle('is-pickable', !!(t.isRemote && t.sourceId));
      if (q) {
        badge.textContent = q.text;
        badge.dataset.kind = q.kind;
        badge.hidden = false;
      } else if (t.isRemote && t.sourceId) {
        // 还没取到流：先给一个可点的入口，让人能在播放前就选好档位
        badge.textContent = '音质';
        badge.dataset.kind = '';
        badge.hidden = false;
      } else {
        badge.hidden = true;
      }
    }
    syncLikeButton(isTrackLiked(t));
  }

  /* ---------------- 音质菜单 ----------------
     档位由插件报（酷狗 无损/320/128，网易云还有 Hi-Res），
     换音源时菜单自然就换成那一家的档位。 */
  async function openQualityMenu() {
    const cur = MU.player.current;
    const badge = $('#pb-quality');
    if (!cur || !cur.isRemote || !cur.sourceId) {
      MU.island.notify('本地文件按原文件播放，没有可选音质', 'info');
      return;
    }
    const list = await MU.sources.qualities(cur.sourceId);
    if (!list.length) {
      MU.island.notify('这个音源没有提供可切换的音质', 'info');
      return;
    }
    const active = MU.sources.qualityOf(cur.sourceId) || (list.find((q) => q.id === '320') || list[0]).id;
    // 徽标可能因为还没取到流而隐藏（宽高为 0），这时退到播放条左上角当锚点
    let anchor = badge && badge.getBoundingClientRect();
    if (!anchor || !anchor.width) {
      const pb = $('#playbar');
      const b = pb ? pb.getBoundingClientRect() : { left: 120, top: 620 };
      anchor = { left: b.left + 96, top: b.top };
    }
    const items = list.map((q) => ({
      icon: 'sparkle',
      label: (q.id === active ? '✓ ' : '') + q.label + (q.note ? ' · ' + q.note : ''),
      fn: () => applyQuality(q.id),
    }));
    MU.bus.emit('ui:contextmenu', {
      x: anchor.left,
      y: Math.max(40, anchor.top - items.length * 38 - 16),
      items,
    });
  }

  async function applyQuality(id) {
    const cur = MU.player.current;
    if (!cur || !cur.isRemote || !cur.sourceId) return;
    if (MU.sources.qualityOf(cur.sourceId) === String(id)) return;
    const pos = (MU.player.audio && MU.player.audio.currentTime) || 0;
    const playing = !!MU.player.playing;
    MU.sources.setQuality(cur.sourceId, id);
    cur.url = '';
    MU.island.notify('正在按新音质取流…', 'download');
    try {
      await MU.sources.resolve(cur);
      MU.player.load(cur, playing, pos);
      const label = (cur.audio && cur.audio.label) || id;
      MU.island.notify('已切到 ' + label, 'info');
    } catch (err) {
      MU.island.notify('切换音质失败：' + ((err && err.message) || err), 'error');
    }
  }

  /* ---------------- 播放速度 ---------------- */
  const SPEEDS = [0.75, 1, 1.25, 1.5, 2];

  function fmtRate(r) {
    return (Number.isInteger(r) ? r.toFixed(1) : String(r)) + '×';
  }

  function syncSpeedButton() {
    const btn = $('#pb-speed');
    if (!btn) return;
    const r = Number((MU.state && MU.state.rate) || 1) || 1;
    btn.textContent = fmtRate(r);
    btn.classList.toggle('is-active', Math.abs(r - 1) > 0.001);
    btn.title = r === 1 ? '播放速度（保持音高）' : `播放速度 ${fmtRate(r)} · 保持音高`;
  }

  function openSpeedMenu() {
    const btn = $('#pb-speed');
    const r0 = btn ? btn.getBoundingClientRect() : { left: 240, top: 620 };
    const cur = Number((MU.state && MU.state.rate) || 1) || 1;
    const items = SPEEDS.map((s) => ({
      icon: 'clock',
      label: (Math.abs(s - cur) < 0.001 ? '✓ ' : '') + fmtRate(s) + (s === 1 ? '（原速）' : ''),
      fn: () => {
        MU.player.setRate(s);
        syncSpeedButton();
      },
    }));
    MU.bus.emit('ui:contextmenu', { x: r0.left, y: Math.max(40, r0.top - items.length * 38 - 16), items });
  }

  /** 在线歌曲看平台那一侧，本地歌曲看本地收藏 */
  function isTrackLiked(t) {
    if (!t) return false;
    if (t.isRemote && t.sourceId && MU.sources && MU.sources.isLiked) return MU.sources.isLiked(t);
    return MU.library.isLiked(t.id);
  }

  function syncLikeButton(liked) {
    const btn = $('#pb-like');
    if (!btn) return;
    btn.replaceChildren(U.icon(liked ? 'heart-fill' : 'heart'));
    btn.classList.toggle('is-liked', liked);
    btn.classList.toggle('is-active', liked);
  }

  function syncPlaybarVolume() {
    const vol = $('#pb-vol');
    if (vol) vol.value = String(Math.round(MU.player.volume * 100));
    const mute = $('#pb-mute');
    if (mute) mute.replaceChildren(U.icon(MU.player.muted || MU.player.volume === 0 ? 'volume-mute' : 'volume'));
    const slider = $('#pb-vol');
    if (slider) {
      const v = MU.player.muted ? 0 : MU.player.volume;
      const pct = Math.round(v * 100);
      slider.style.background = `linear-gradient(90deg, var(--tx-2) ${pct}%, rgba(255,255,255,0.14) ${pct}%)`;
    }
    // 进度条填充色交给样式表（accent 渐变），这里再写一次内联色会把它盖掉
  }

  function syncModeButton() {
    const btn = $('#pb-mode');
    if (!btn) return;
    const map = { sequential: 'repeat', 'repeat-all': 'repeat', 'repeat-one': 'repeat-one', shuffle: 'shuffle' };
    btn.replaceChildren(U.icon(map[MU.player.mode] || 'repeat'));
    btn.classList.toggle('is-active', MU.player.mode !== 'sequential');
    btn.title = { sequential: '顺序播放', 'repeat-all': '列表循环', 'repeat-one': '单曲循环', shuffle: '随机播放' }[MU.player.mode];
  }

  function resolveDuration(track) {
    if (track.duration) return;
    const probe = new Audio();
    probe.preload = 'metadata';
    probe.src = track.url;
    const done = () => {
      if (isFinite(probe.duration) && probe.duration > 0) {
        track.duration = probe.duration;
        const cell = document.querySelector(`tr[data-id="${track.id}"] .song__dur`);
        if (cell) cell.textContent = U.fmtTime(track.duration);
        if (MU.player.current && MU.player.current.id === track.id) {
          MU.bus.emit('player:duration', track.duration);
        }
      }
      probe.removeAttribute('src');
    };
    probe.addEventListener('loadedmetadata', done, { once: true });
    probe.addEventListener('error', () => probe.removeAttribute('src'), { once: true });
  }

  /* ==================== queue drawer ==================== */
  /* 队列打开时把正在播的那一首滚到列表正中间（按可见高度算，不再用 nearest 只露个头） */
  function centerQueueCurrent() {
    const list = $('#queue-list');
    if (!list || !list.clientHeight) return;
    const cur = list.querySelector('.queue-row.is-current');
    if (!cur) return;
    const lr = list.getBoundingClientRect();
    const cr = cur.getBoundingClientRect();
    const delta = (cr.top - lr.top) - (list.clientHeight - cr.height) / 2;
    list.scrollTop = Math.max(0, list.scrollTop + delta);
  }

  function toggleQueue() {
    const q = $('#queue');
    if (q.classList.contains('is-open')) closeQueue();
    else {
      renderQueue();
      q.classList.add('is-open');
      $('#pb-queue').classList.add('is-active');
      requestAnimationFrame(() => centerQueueCurrent());
      setTimeout(centerQueueCurrent, 60);
    }
  }
  function closeQueue() {
    $('#queue').classList.remove('is-open');
    $('#pb-queue').classList.remove('is-active');
  }
  MU.closeQueue = closeQueue;

  function renderQueue() {
    const list = $('#queue-list');
    if (!list) return;
    const q = MU.player.queue || [];
    $('#queue-sub').textContent = `${q.length} 首` + (MU.player.index >= 0 ? ` · 正在播放第 ${MU.player.index + 1} 首` : '');
    if (!q.length) {
      list.replaceChildren(U.el('div', { class: 'empty', style: 'padding:40px 10px' }, [U.el('div', { class: 'empty__title', text: '队列是空的' })]));
      return;
    }
    const frag = document.createDocumentFragment();
    q.forEach((t, i) => {
      const row = U.el('button', { class: 'queue-row' });
      if (i === MU.player.index) row.classList.add('is-current');
      const art = U.el('div', { class: 'queue-row__art' });
      art.appendChild(U.el('img', { src: U.artUrl(t), alt: '' }));
      row.appendChild(art);
      const text = U.el('div', { class: 'queue-row__text' });
      text.appendChild(U.el('div', { class: 'queue-row__title truncate', text: t.title || t.name }));
      text.appendChild(U.el('div', { class: 'queue-row__sub truncate', text: t.artist || '未知歌手' }));
      row.appendChild(text);
      row.appendChild(U.el('span', { class: 'queue-row__dur', text: t.duration ? U.fmtTime(t.duration) : '' }));
      row.addEventListener('click', () => MU.player.playAt(i));
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        MU.bus.emit('ui:contextmenu', {
          x: e.clientX,
          y: e.clientY,
          items: [
            { icon: 'play', label: '播放这首', fn: () => MU.player.playAt(i) },
            { icon: 'close', label: '从队列移除', fn: () => MU.player.removeAt(i) },
          ],
        });
      });
      frag.appendChild(row);
    });
    list.replaceChildren(frag);
    // 列表展开后再由 centerQueueCurrent 把当前曲目滚到中间（这里先给一个兜底定位）
    const cur = list.querySelector('.is-current');
    if (cur) cur.scrollIntoView({ block: 'nearest' });
  }

  /* ==================== library events ==================== */
  function bindLibraryEvents() {
    const picker = $('#file-picker');
    if (picker) {
      picker.addEventListener('change', async () => {
        if (!picker.files || !picker.files.length) return;
        MU.island.notify('正在读取文件…', 'info');
        const res = await MU.library.importFromInput(picker.files);
        if (res.added === 0) MU.island.notify('没有发现新的音频文件', 'info');
        render();
      });
    }
  }

  /* ==================== drag & drop ==================== */
  function bindDrop() {
    let overlay = null;
    const show = () => {
      if (overlay) return;
      overlay = U.el('div', { class: 'dropveil' });
      overlay.appendChild(U.el('div', { class: 'dropveil__card' }, [U.icon('folder'), U.el('div', { class: 'dropveil__title', text: '松手导入' }), U.el('div', { class: 'dropveil__sub', text: '支持整个文件夹，mp3 / flac / m4a / wav / ogg' })]));
      document.body.appendChild(overlay);
    };
    const hide = () => {
      if (overlay) overlay.remove();
      overlay = null;
    };
    let depth = 0;
    document.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
      depth++;
      show();
    });
    document.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) hide();
    });
    document.addEventListener('dragover', (e) => {
      e.preventDefault();
    });
    document.addEventListener('drop', async (e) => {
      e.preventDefault();
      depth = 0;
      hide();
      const items = e.dataTransfer && e.dataTransfer.items;
      if (!items) return;
      MU.island.notify('正在导入…', 'info');
      const res = await MU.library.importDropped(items);
      if (res.added === 0) MU.island.notify('没有发现新的音频文件', 'info');
      render();
    });
  }

  /* ==================== context menu ==================== */
  function bindContextMenu() {
    const menu = $('#ctxmenu');
    const close = () => {
      menu.classList.remove('is-open');
      setTimeout(() => {
        if (!menu.classList.contains('is-open')) menu.hidden = true;
      }, 180);
    };
    MU.bus.on('ui:contextmenu', ({ x, y, items }) => {
      menu.replaceChildren();
      for (const it of items) {
        if (it.sep) {
          menu.appendChild(U.el('hr'));
          continue;
        }
        const b = U.el('button', {}, [U.icon(it.icon), U.el('span', { text: it.label })]);
        b.addEventListener('click', () => {
          close();
          it.fn();
        });
        menu.appendChild(b);
      }
      menu.hidden = false;
      const rect = menu.getBoundingClientRect();
      const px = Math.min(x, window.innerWidth - rect.width - 12);
      const py = Math.min(y, window.innerHeight - rect.height - 12);
      menu.style.left = px + 'px';
      menu.style.top = py + 'px';
      requestAnimationFrame(() => menu.classList.add('is-open'));
    });
    document.addEventListener('click', close);
    document.addEventListener('contextmenu', (e) => {
      if (!e.target.closest('.song') && !e.target.closest('.queue-row') && !e.target.closest('.folder-row')) {
        // let native/empty menu be suppressed
        if (e.target.closest('#stage') || e.target.closest('.rail')) e.preventDefault();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') close();
    });
  }

  /* ==================== 首次欢迎 / 更新公告 ====================
     首次打开：一句欢迎 + 两件事（界面颜色 / 歌词页方向）。选项点了立刻生效，
     没有小字解释；「可以在设置切换」是唯一的补充说明。
     × / 返回 / 点遮罩 = 按当前值直接开始，并记下欢迎已看过。
     老用户（已有使用痕迹）不补欢迎卡，只在版本名变化时弹更新公告（MU.WHATS_NEW）。 */
  const OB_THEME_OPTS = [
    { id: 'light', label: '浅色' },
    { id: 'dark', label: '深色' },
  ];
  const OB_ORIENT_OPTS = [
    { id: 'landscape', label: '横屏', pv: 'land' },
    { id: 'portrait', label: '竖屏', pv: 'port' },
    { id: 'auto', label: '跟随手机', pv: 'auto' },
  ];
  let obEl = null;
  let obOpen = false;
  let obMode = 'welcome';
  let obVer = '';
  let obReturnFocus = null;
  let obCloseTimer = 0;

  function onboardIsOpen() {
    return obOpen;
  }

  /** 单选状态跟着真实状态走（主题换肤 / 姿态切换后都从根元素和 state 读回来） */
  function syncOnboardRadios() {
    if (!obEl) return;
    const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    for (const b of obEl.querySelectorAll('.onboard-theme')) {
      const on = b.dataset.val === theme;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    }
    const orient = (MU.state && MU.state.lyrOrient) || 'landscape';
    for (const b of obEl.querySelectorAll('.onboard-or')) {
      const on = b.dataset.val === orient;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    }
  }

  /** 点预览卡即时换肤：走和右上角太阳/月亮同一条主题通道，光束从点的位置散开 */
  function obApplyTheme(next, origin) {
    if (next !== 'light' && next !== 'dark') return;
    const root = document.documentElement;
    const paint = () => {
      root.dataset.theme = next;
      MU.store.set('theme', next, true);
      syncThemeButton();
      const cur = MU.player.current;
      if (cur) MU.theme.fromUrl(MU.tags.coverUrl(cur), cur.id + ':' + next);
      syncOnboardRadios();
    };
    if (root.dataset.theme === next) {
      paint();
      return;
    }
    if (MU.transition && MU.transition.theme) MU.transition.theme(paint, origin || null);
    else paint();
  }

  /** 歌词页方向：不在歌词页时 setOrient 只记偏好、不转屏 */
  function obApplyOrient(next) {
    if (MU.lyricsView && MU.lyricsView.setOrient) MU.lyricsView.setOrient(next);
    else MU.store.set('lyrOrient', next, true);
    syncOnboardRadios();
  }

  /** 主题缩略窗：假数据画一个小界面。两张卡固定一浅一深，不跟当前主题变，
      这样点哪张、界面变成哪张，是看得见的因果。 */
  function obPreviewNode(kind) {
    return U.el('span', { class: 'ob-pv ob-pv--' + kind, 'aria-hidden': 'true' }, [
      U.el('span', { class: 'ob-pv__row' }, [
        U.el('i', { class: 'ob-pv__art' }),
        U.el('span', { class: 'ob-pv__meta' }, [
          U.el('i', { class: 'ob-pv__ln ob-pv__ln--a' }),
          U.el('i', { class: 'ob-pv__ln ob-pv__ln--b' }),
        ]),
      ]),
      U.el('span', { class: 'ob-pv__dock' }, [U.el('i'), U.el('i'), U.el('i')]),
    ]);
  }

  /** 姿态缩略图：横=左右分区，竖=上下分区，跟随手机=小手机 + 旋转箭头 */
  function obOrientNode(pv) {
    if (pv === 'auto') {
      return U.el('span', { class: 'ob-or__stage', 'aria-hidden': 'true' }, [
        U.el('span', { class: 'ob-frame ob-frame--tiny' }, [U.el('i', { class: 'ob-blk ob-blk--art' })]),
        U.icon('rotate'),
      ]);
    }
    return U.el('span', { class: 'ob-or__stage', 'aria-hidden': 'true' }, [
      U.el('span', { class: 'ob-frame ob-frame--' + pv }, [
        U.el('i', { class: 'ob-blk ob-blk--art' }),
        U.el('span', { class: 'ob-lines' }, [U.el('i'), U.el('i'), U.el('i')]),
      ]),
    ]);
  }

  function buildObWelcome(sheet) {
    /* 品牌名单独占第二行：22px 下 17 个字在手机宽度里会从「感谢 / 使用」中间断开 */
    const lead = U.el('h2', { class: 'onboard__lead', id: 'ob-lead' });
    lead.appendChild(document.createTextNode('初次见面，感谢使用'));
    lead.appendChild(document.createElement('br'));
    lead.appendChild(document.createTextNode('Muonify 喵'));
    sheet.appendChild(lead);

    const g1 = U.el('div', { class: 'onboard__group', role: 'radiogroup', 'aria-labelledby': 'ob-t-theme' });
    g1.appendChild(U.el('div', { class: 'onboard__label', id: 'ob-t-theme', text: '界面颜色' }));
    const themes = U.el('div', { class: 'onboard__themes' });
    for (const t of OB_THEME_OPTS) {
      const b = U.el('button', { class: 'onboard-theme', type: 'button', role: 'radio', 'aria-checked': 'false' }, [
        obPreviewNode(t.id),
        U.el('span', { class: 'onboard-theme__name', text: t.label }),
        U.el('span', { class: 'onboard-tick', 'aria-hidden': 'true' }),
      ]);
      b.dataset.val = t.id;
      b.addEventListener('click', (e) => {
        const origin = e.detail ? { x: e.clientX, y: e.clientY } : null;
        obApplyTheme(t.id, origin);
      });
      themes.appendChild(b);
    }
    g1.appendChild(themes);
    sheet.appendChild(g1);

    const g2 = U.el('div', { class: 'onboard__group', role: 'radiogroup', 'aria-labelledby': 'ob-t-orient' });
    g2.appendChild(U.el('div', { class: 'onboard__label', id: 'ob-t-orient', text: '歌词页方向' }));
    const orients = U.el('div', { class: 'onboard__orients' });
    for (const o of OB_ORIENT_OPTS) {
      const b = U.el('button', { class: 'onboard-or', type: 'button', role: 'radio', 'aria-checked': 'false' }, [
        obOrientNode(o.pv),
        U.el('span', { class: 'onboard-or__name', text: o.label }),
      ]);
      b.dataset.val = o.id;
      b.addEventListener('click', () => obApplyOrient(o.id));
      orients.appendChild(b);
    }
    g2.appendChild(orients);
    sheet.appendChild(g2);
  }

  function buildObUpdate(sheet, entry) {
    sheet.appendChild(
      U.el('h2', { class: 'onboard__lead', id: 'ob-lead', text: entry.title || entry.version + ' 更新' })
    );
    const list = U.el('ul', { class: 'onboard-news' });
    for (const item of entry.items || []) list.appendChild(U.el('li', { text: item }));
    sheet.appendChild(list);
  }

  function ensureOnboard() {
    if (obEl) return obEl;
    obEl = U.el('div', { class: 'onboard', id: 'onboard', hidden: '' });
    obEl.appendChild(U.el('div', { class: 'onboard__scrim' }));
    obEl.appendChild(
      U.el('section', { class: 'onboard__sheet glass', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ob-lead' })
    );
    document.body.appendChild(obEl);
    return obEl;
  }

  /** opts: { mode: 'welcome' | 'update', entry, ver, reopen } */
  function openOnboard(opts) {
    opts = opts || {};
    obMode = opts.mode === 'update' && opts.entry ? 'update' : 'welcome';
    obVer = opts.ver || '';
    const reopen = !!opts.reopen;
    clearTimeout(obCloseTimer);
    const root = ensureOnboard();
    const sheet = root.querySelector('.onboard__sheet');
    if (root.contains(document.activeElement) && obReturnFocus) {
      /* 已在层里（极少见）：保留最初的焦点来源 */
    } else {
      obReturnFocus = document.activeElement;
    }
    sheet.replaceChildren();

    const x = U.el('button', { class: 'onboard__close', type: 'button', 'aria-label': '关闭', title: '关闭' }, [
      U.icon('close'),
    ]);
    x.addEventListener('click', finishOnboard);
    sheet.appendChild(x);

    if (obMode === 'update') buildObUpdate(sheet, opts.entry);
    else buildObWelcome(sheet);

    const go = U.el('button', {
      class: 'onboard__go',
      type: 'button',
      id: 'ob-go',
      text: obMode === 'update' ? '知道了' : reopen ? '完成' : '开始使用',
    });
    go.addEventListener('click', finishOnboard);
    sheet.appendChild(go);
    if (obMode !== 'update') {
      sheet.appendChild(U.el('div', { class: 'onboard__note', text: '可以在设置切换' }));
    }

    root.hidden = false;
    syncOnboardRadios();
    obOpen = true;
    /* 两帧后再挂 is-open：保证浏览器先画出 hidden=false 的起始态，过渡才会走 */
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (obOpen) root.classList.add('is-open');
      });
    });
    /* 触屏设备不自动聚焦主按钮：程序化 focus 会触发 :focus-visible，手机上多出一圈双描边 */
    const finePointer = !!(window.matchMedia && window.matchMedia('(pointer: fine)').matches);
    if (finePointer) {
      setTimeout(() => {
        if (obOpen) go.focus({ preventScroll: true });
      }, 120);
    }

    root.onclick = (e) => {
      if (e.target === root || (e.target.classList && e.target.classList.contains('onboard__scrim'))) {
        finishOnboard();
      }
    };
    root.onkeydown = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        finishOnboard();
        return;
      }
      if (e.key !== 'Tab') return;
      const f = Array.from(sheet.querySelectorAll('button:not([disabled])'));
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      const inside = sheet.contains(document.activeElement);
      if (e.shiftKey && (!inside || document.activeElement === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
        e.preventDefault();
        first.focus();
      }
    };
  }

  function finishOnboard() {
    if (!obOpen) return;
    obOpen = false;
    const st = MU.state;
    if (obMode === 'welcome') {
      st.welcomeSeen = true;
      if (obVer) st.whatsNewSeen = obVer;
    } else if (obMode === 'update' && obVer) {
      st.whatsNewSeen = obVer;
    }
    MU.store.saveNow();
    const root = obEl;
    if (root) root.classList.remove('is-open');
    obCloseTimer = setTimeout(() => {
      if (!obOpen && root) root.hidden = true;
    }, 300);
    try {
      if (obReturnFocus && document.contains(obReturnFocus) && document.activeElement !== obReturnFocus) {
        obReturnFocus.focus({ preventScroll: true });
      }
    } catch (e) {}
  }

  /** 版本名（去掉空格后的 versionCode）：'1.0.0 (4)' → '1.0.0' */
  async function obVersionName() {
    const api = window.muonium;
    if (!api || !api.version) return '';
    try {
      const v = await api.version();
      return String(v || '').trim().split(/\s+/)[0] || '';
    } catch (e) {
      return '';
    }
  }

  /** 启动后检查要不要弹层。判断顺序：真·首次 → 欢迎卡；用过的人 → 版本更新才弹公告 */
  async function maybeShowOnboard() {
    const params = new URLSearchParams(location.search);
    /* 开发 / 深链入口（?lyrics=1&play=1&view=…）不盖欢迎层，也不记已读 */
    if (params.get('demo') === '1' || params.get('lyrics') === '1' || params.get('play') === '1' || params.get('style') || params.get('view')) return;
    const st = MU.state;
    const ver = await obVersionName();
    /* 「用过」看的是真痕迹：listenStats 在启动时就会初始化成 0，不能拿对象是否存在判断 */
    const stat = st.listenStats;
    const used = !!(
      st.lastTrack ||
      (st.recent && st.recent.length) ||
      (st.folders && st.folders.length) ||
      (st.liked && st.liked.length) ||
      (st.positions && Object.keys(st.positions).length) ||
      (stat && ((Number(stat.total) || 0) > 0 || (stat.tracks && Object.keys(stat.tracks).length)))
    );
    if (!st.welcomeSeen) {
      if (!used) {
        /* 真·第一次：等首屏与背景铺好再弹，别盖住启动那一帧；延迟期间被别的层占了就不弹 */
        setTimeout(() => {
          if (obOpen) return;
          const modal = document.getElementById('modal');
          const modalOpen = modal && !modal.hidden && modal.classList.contains('is-open');
          if (modalOpen || (MU.lyricsView && MU.lyricsView.open)) return;
          openOnboard({ mode: 'welcome', ver });
        }, 420);
        return;
      }
      /* 装过旧版、已经有使用痕迹：不补欢迎卡，只补记一下，再看有没有更新公告 */
      st.welcomeSeen = true;
      MU.store.saveNow();
    }
    if (!ver || !MU.WHATS_NEW || !MU.WHATS_NEW.length || st.whatsNewSeen === ver) return;
    const entry = MU.WHATS_NEW.find((x) => x && x.version === ver);
    if (entry) setTimeout(() => { if (!obOpen) openOnboard({ mode: 'update', entry, ver }); }, 480);
  }

  MU.onboard = {
    open: openOnboard,
    close: finishOnboard,
    maybeShow: maybeShowOnboard,
    isOpen: onboardIsOpen,
    refresh: syncOnboardRadios,
  };

  /* ==================== modal ==================== */
  function bindModal() {
    const scrim = $('#scrim');
    scrim.addEventListener('click', closeModal);
    MU.bus.on('ui:modal', ({ content, onMount }) => openModal(content, onMount));
    MU.bus.on('ui:modalClose', closeModal);
  }

  function openModal(content, onMount) {
    const modal = $('#modal');
    const body = $('#modal-body');
    body.replaceChildren(content);
    modal.hidden = false;
    /* 滚动从 #modal 挪到 body 之后，重新打开设置会停在上次的滚动位置，
       标题和 × 直接看不到。必须在 hidden=false 之后重置：元素还是
       display:none 时给 scrollTop 赋值会被浏览器直接忽略。 */
    body.scrollTop = 0;
    $('#scrim').classList.add('is-open');
    requestAnimationFrame(() => {
      body.scrollTop = 0;
      /* 弹层也是折射目标：尺寸随内容变，开的时候让玻璃重新量一次 */
      if (MU.glass && MU.glass.rebuild) MU.glass.rebuild();
      modal.classList.add('is-open');
    });
    if (onMount) onMount(body);
  }

  function closeModal() {
    const modal = $('#modal');
    modal.classList.remove('is-open');
    $('#scrim').classList.remove('is-open');
    setTimeout(() => {
      if (!modal.classList.contains('is-open')) modal.hidden = true;
    }, 260);
  }

  /* ==================== progress banner ==================== */
  function showProgress() {
    if ($('#scan-banner')) return;
    const b = U.el('div', { class: 'scan-banner glass', id: 'scan-banner' });
    b.appendChild(U.el('span', { class: 'scan-banner__text', text: '正在读取元数据…' }));
    const bar = U.el('div', { class: 'scan-banner__track' });
    const fill = U.el('i', { id: 'scan-fill' });
    bar.appendChild(fill);
    b.appendChild(bar);
    document.body.appendChild(b);
  }
  function updateProgress(done, total) {
    const fill = $('#scan-fill');
    const text = document.querySelector('.scan-banner__text');
    if (fill) fill.style.width = total ? (done / total) * 100 + '%' : '0%';
    if (text) text.textContent = `正在读取元数据 ${done}/${total}`;
  }
  function hideProgress() {
    const b = $('#scan-banner');
    if (b) {
      b.classList.add('is-done');
      setTimeout(() => b.remove(), 500);
    }
  }

  /* ==================== keyboard ==================== */
  /** 从最上层往下收一层。Esc 和安卓返回键共用同一份顺序，
      免得两处各写一套、哪天加了新弹层只更新了一半。 */
  function closeTopLayer() {
    // 首次欢迎 / 更新公告在最上层（设置面板里重开时也压在设置之上）
    if (onboardIsOpen()) { finishOnboard(); return true; }
    if (MU.mtab && MU.mtab.isOpen()) { MU.mtab.close(); return true; }
    // 队列层级在歌词页之上（lyrics 90 < 队列 96）：先收队列，再收歌词页
    if ($('#queue').classList.contains('is-open')) { closeQueue(); return true; }
    // 歌词样式面板在歌词页之上：先收面板，再收歌词页
    if (MU.lyricsView && MU.lyricsView.isStyleSheetOpen && MU.lyricsView.isStyleSheetOpen()) {
      MU.lyricsView.closeStyleSheet();
      return true;
    }
    // 2.1 返回栈：从竖屏切到横屏歌词后，返回先回到竖屏歌词（带同一套转场）
    if (MU.lyricsView && MU.lyricsView.canBackToPortrait && MU.lyricsView.canBackToPortrait()) {
      MU.lyricsView.backToPortrait();
      return true;
    }
    if (MU.lyricsView && MU.lyricsView.open) { MU.lyricsView.close(); return true; }
    // 第十四轮：歌词从播放页封面进横屏时，播放页留在歌词层下面；返回先关歌词露回封面，
    // 再按一次才收起封面回主界面（以前第二下没人接，会直接退出应用）。
    if (MU.nowPlay && MU.nowPlay.isOpen) { MU.nowPlay.close(); return true; }
    if (MU.island.state === 'search') { MU.island.closeSearch(); return true; }
    if (!$('#modal').hidden) { closeModal(); return true; }
    // 搜索页 / 听歌记录（二级页）：Esc / 系统返回先回上一页
    if (app.view === 'search' || app.view === 'stats') { goBack('home'); return true; }
    // 弹层都关完了还有全屏，就退出全屏（不然标题栏没了，人容易以为卡死）
    if (document.body.classList.contains('is-fullscreen')) { setFullscreen(false); return true; }
    return false;
  }

  function bindKeyboard() {
    document.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName) || '';
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        MU.island.openSearch();
        return;
      }
      if (e.key === 'Escape') {
        closeTopLayer();
        return;
      }
      // 欢迎层开着时，其余快捷键（空格播放、方向键快进…）一律让路
      if (onboardIsOpen()) return;
      if (typing) return;

      if (e.key === 'F11') {
        e.preventDefault();
        toggleFullscreen();
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        MU.player.toggle();
      } else if (e.key === 'ArrowRight' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        MU.player.next();
      } else if (e.key === 'ArrowLeft' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        MU.player.prev();
      } else if (e.key === 'ArrowRight') {
        MU.player.seek(MU.player.audio.currentTime + 5);
      } else if (e.key === 'ArrowLeft') {
        MU.player.seek(MU.player.audio.currentTime - 5);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        MU.player.setVolume(MU.player.volume + 0.05);
        MU.island.notify('音量 ' + Math.round(MU.player.volume * 100) + '%', 'volume', MU.player.volume);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        MU.player.setVolume(MU.player.volume - 0.05);
        MU.island.notify('音量 ' + Math.round(MU.player.volume * 100) + '%', 'volume', MU.player.volume);
      } else if (e.key.toLowerCase() === 'l' && !e.ctrlKey && !e.metaKey) {
        MU.lyricsView.toggle();
      } else if (e.key.toLowerCase() === 'm') {
        MU.player.toggleMute();
      }
    });
  }

  /* ==================== go ==================== */
  // 滚动条静止时几乎透明，滚动中才显形。捕获阶段监听，任何滚动容器都管得到
  function bindScrollbarHint() {
    let timer = 0;
    const root = document.documentElement;
    document.addEventListener(
      'scroll',
      () => {
        if (!root.classList.contains('is-scrolling')) root.classList.add('is-scrolling');
        clearTimeout(timer);
        timer = setTimeout(() => root.classList.remove('is-scrolling'), 520);
      },
      true
    );
  }

  MU.mini = {
    open: openMini,
    close: closeMini,
    toggle: toggleMini,
    settings: openSettings,
    state: miniState,
    push: pushMini,
    payload: miniPayload, // 调试/测试用：看当前会推给悬浮窗什么
    lyrics: setMiniLyrics,
    _coverCache: miniCoverCache, // 测试用：确认缓存有上限
  };

  // 歌词页顶部那枚键要能切全屏，把能力露出去（主界面标题栏用同一套逻辑）
  MU.fullscreen = {
    toggle: toggleFullscreen,
    isOn: () => document.body.classList.contains('is-fullscreen'),
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
