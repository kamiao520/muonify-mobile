/* ============================================================
   bg-layer.js — 歌词页 / 首页共用的背景层
   两种来源：本地图片·视频文件、Wallpaper Engine 的视频壁纸。
   scene.pkg 是 WE 的私有场景包，外部读不了，这里给统一的说明文案。

   第十二轮 · 智能取景（bgFit）：
   - 画面是横屏、图却是竖图时，cover 会把图放大到只露中间一条（实测 360×800 在
     792×354 下只看到约 20% 高度）。这时改用「同图模糊铺底 + 主图 contain 完整显示」：
     host 加 .is-fit，多挂一张 .bg-el--back 当铺底，主图 object-fit: contain。
   - bgFit: smart（默认，自动判断）/ cover（永远铺满）/ contain（永远完整）。
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;

  const VIDEO_EXT = ['mp4', 'm4v', 'webm', 'mov', 'ogv'];
  const ASPECT_MIN = 1.4; // 画面宽高比超过它才算「横屏」
  const PORTRAIT_MIN = 1.05; // 图片高/宽超过它才算「竖图」

  /** 只有 lib / file / we 三种模式才有路径，cover 走各页原本的封面糊图 */
  function pathOf(cfg) {
    if (!cfg) return null;
    if (cfg.mode === 'cover') return null;
    return cfg.path || null;
  }

  function fitMode() {
    const m = MU.state && MU.state.bgFit;
    return m === 'cover' || m === 'contain' ? m : 'smart';
  }

  /** 依据 host 当前尺寸与主图原始比例，决定这张背景要不要「完整显示」 */
  function updateFit(host) {
    if (!host) return;
    const img = host.querySelector('img.bg-el:not(.bg-el--back)');
    if (!img) {
      host.classList.remove('is-fit');
      return;
    }
    const mode = fitMode();
    let fit = false;
    if (mode === 'contain') {
      fit = true;
    } else if (mode === 'cover') {
      fit = false;
    } else {
      const w = host.clientWidth || 0;
      const h = host.clientHeight || 0;
      const nw = img.naturalWidth || 0;
      const nh = img.naturalHeight || 0;
      fit = w > 0 && h > 0 && nw > 0 && nh > 0 && w / h >= ASPECT_MIN && nh / nw >= PORTRAIT_MIN;
    }
    host.classList.toggle('is-fit', fit);
  }

  /** 屏幕尺寸 / 方向变化、切换 bgFit 选项后，把两处背景（歌词页 / 主界面）都重算一遍 */
  function refitAll() {
    const hosts = document.querySelectorAll('#lyr-media, #stage-bg');
    for (const h of hosts) updateFit(h);
  }

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(refitAll, 40);
  });
  window.addEventListener('orientationchange', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(refitAll, 120);
  });

  /**
   * 把背景挂到宿主元素上。cfg 变化时重建，没变就跳过（避免每次重渲染都重载视频）
   * @returns {HTMLElement|null} 图片或 video 元素（返回主图，不含模糊铺底层）
   */
  function apply(host, cfg, opts) {
    if (!host) return null;
    const path = pathOf(cfg);
    const key = (cfg && cfg.mode ? cfg.mode : 'cover') + '|' + (path || '');
    if (host.dataset.bgKey === key) {
      updateFit(host);
      return host.querySelector('img.bg-el:not(.bg-el--back), video');
    }
    host.dataset.bgKey = key;

    const old = host.querySelector('video');
    if (old) old.pause();
    host.replaceChildren();
    host.classList.remove('is-fit');
    if (!path) return null;

    const api = window.muonium;
    const ext = (String(path).split('.').pop() || '').toLowerCase();
    let el;
    if (VIDEO_EXT.indexOf(ext) >= 0) {
      el = U.el('video', { class: 'bg-el' });
      el.muted = true;
      el.loop = true;
      // autoplay 交给调用方通过 opts.autoplay / play() 控制（减少动态、后台、歌词页盖上来时不能自己转）
      el.autoplay = false;
      el.playsInline = true;
      // 不写 muted 属性，某些版本会被自动播放策略拦下来
      el.setAttribute('muted', '');
      el.src = api && api.videoUrl ? api.videoUrl(path) : '';
      el.addEventListener('error', () => {
        if (opts && opts.onError) opts.onError('video');
      });
      host.appendChild(el);
    } else {
      const src = api && api.mediaUrl ? api.mediaUrl(path) : '';
      // 铺底层：只在 .is-fit 时显示（同图放大模糊，横屏里补满两侧）
      const back = U.el('img', { class: 'bg-el bg-el--back', alt: '', 'aria-hidden': 'true' });
      back.draggable = false;
      back.src = src;
      el = U.el('img', { class: 'bg-el', alt: '' });
      el.draggable = false;
      el.src = src;
      el.addEventListener('load', () => updateFit(host));
      el.addEventListener('error', () => {
        if (opts && opts.onError) opts.onError('image');
      });
      host.appendChild(back);
      host.appendChild(el);
      // 命中缓存时 load 可能已错过：下一帧再判一次
      requestAnimationFrame(() => updateFit(host));
    }
    if (el.tagName === 'VIDEO' && reducedMotion()) el.autoplay = false;
    if (opts && opts.autoplay && !reducedMotion() && el.play) el.play().catch(() => {});
    return el;
  }

  function reducedMotion() {
    try {
      return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {
      return false;
    }
  }

  /** 只播/停，不重建（页面收起/切后台/减少动态时别让视频还在后台解码） */
  function play(host, on) {
    const v = host && host.querySelector('video');
    if (!v) return;
    if (on && !reducedMotion() && !document.hidden) v.play().catch(() => {});
    else v.pause();
  }

  function shortPath(p) {
    if (!p) return '';
    const parts = String(p).split(/[\\/]/);
    return parts.slice(-2).join('\\');
  }

  /** 壁纸引擎读不到时的说法：每种失败原因都配一句能照着做的 */
  function weNote(r) {
    if (!r) return '没拿到壁纸引擎的信息';
    if (r.reason === 'no-api') return '这个版本还不支持读壁纸引擎';
    if (r.reason === 'no-we') return '没找到壁纸引擎的安装目录';
    if (r.reason === 'bad-config') return '壁纸引擎的配置文件读不了';
    if (r.reason === 'no-wallpaper') return '壁纸引擎里没有正在使用的壁纸';
    if (r.kind === 'scene') return '当前是 3D 场景壁纸（scene.pkg），只有壁纸引擎自己能画；换一张视频壁纸，或用本地文件';
    if (r.kind === 'web') return '当前是网页壁纸，没法当视频播；换一张视频壁纸，或用本地文件';
    if (r.exists === false) return '壁纸文件不在原路径了（订阅可能被移动）';
    return '这张壁纸读不了，换一张视频壁纸试试';
  }

  MU.BgLayer = { apply, play, pathOf, shortPath, weNote, updateFit, refitAll, fitMode, VIDEO_EXT };
})();
