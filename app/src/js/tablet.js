/* ============================================================
   tablet.js — Android 平板三栏布局（Round16 方案 A）+ 平板歌词双区（方案 C）
   · 只在 Android 壳内、视口 ≥ 900×560（横屏平板）时启用：
     html[data-tablet="1"]，CSS 全部挂在 .tp-side / tablet 媒体块里，
     桌面 Electron 与手机完全不受影响。
   · 右栏（#tp-side）上半是常驻歌词，下半沿用 #playbar（改成竖排卡片）。
   · 右侧歌词由播放器 player:track / player:time 驱动；歌词没到时走
     lyrics-view 同一套 LRCLIB 补齐逻辑，raw 一变就重建。
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  if (!MU) return;
  const U = MU.util;
  const $ = U.$;

  /* 横屏平板视口（10 寸及以上；手机横屏 792×354 的矮视口不命中） */
  const MQ = window.matchMedia('(min-width: 900px) and (min-height: 560px)');

  let on = false;
  let inited = false;
  let lyr = null; // { trackId, raw, lines, rows, cur }
  let tickTimer = 0;

  function isAndroid() {
    return document.documentElement.dataset.shell === 'android';
  }

  /* 设备本身是不是平板（竖握时视口不命中 MQ，但方向锁仍应按平板处理） */
  function isDeviceTablet() {
    if (!isAndroid()) return false;
    const w = Number(window.screen && window.screen.width) || 0;
    const h = Number(window.screen && window.screen.height) || 0;
    if (!w || !h) return false;
    return Math.min(w, h) >= 600;
  }

  /* 非歌词页（主界面）该用的方向：平板跟着重力转，手机固定竖屏 */
  function restOrient() {
    return isDeviceTablet() ? 'sensor' : 'portrait';
  }

  function curTrack() {
    return MU.player && MU.player.current;
  }

  function panelBody() {
    return $('#tp-lyr-body');
  }

  function renderEmpty(title, sub) {
    const body = panelBody();
    if (!body) return;
    const box = document.createElement('div');
    box.className = 'tp-lyr__empty';
    const b = document.createElement('b');
    b.textContent = title;
    const s = document.createElement('span');
    s.textContent = sub || '';
    box.appendChild(b);
    if (sub) box.appendChild(s);
    body.replaceChildren(box);
  }

  /* 当前歌词行索引：最后一条 time <= 播放位置 + lead */
  function indexAt(lines, at) {
    let idx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].time <= at + 0.05) idx = i;
      else break;
    }
    return idx;
  }

  function syncCur(forceScroll) {
    if (!lyr || !lyr.lines || !lyr.rows || !lyr.rows.length) return;
    const P = MU.player;
    if (!P) return;
    const t = (P.audio && P.audio.currentTime) || 0;
    const lead = P.audioLead ? P.audioLead() : 0.05;
    const idx = indexAt(lyr.lines, t + lead);
    if (idx === lyr.cur && !forceScroll) return;

    const prev = lyr.rows[lyr.cur];
    if (prev) prev.classList.remove('is-cur');
    lyr.rows.forEach(function (row, i) {
      row.classList.toggle('is-past', i < idx);
      row.classList.toggle('is-near', i === idx + 1);
    });
    lyr.cur = idx;
    if (idx < 0) return;

    const el = lyr.rows[idx];
    el.classList.add('is-cur');
    const body = panelBody();
    if (!body) return;
    const target = Math.max(0, el.offsetTop - body.clientHeight * 0.42 + el.offsetHeight / 2);
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    try {
      body.scrollTo({ top: target, behavior: reduce || forceScroll ? 'auto' : 'smooth' });
    } catch (e) {
      body.scrollTop = target;
    }
  }

  function buildRows(track, raw) {
    const body = panelBody();
    if (!body) return;
    let doc = null;
    try {
      doc = MU.lyricParser.parse(raw);
    } catch (e) {
      doc = null;
    }
    const lines = (doc && doc.synced ? doc.lines : []).filter(function (l) {
      return String(l.text || '').trim() || String(l.translation || '').trim();
    });

    if (!lines.length) {
      lyr = { trackId: track.id, raw: raw, lines: null, rows: [], cur: -2 };
      if (track.instrumental) {
        renderEmpty('纯音乐', '请欣赏');
      } else if (!raw) {
        renderEmpty('正在找歌词…', track.title || '');
        /* 和歌词页共用同一套 LRCLIB 缓存与退避；结果写回 track.lyricsRaw 后
           这里 1.5s 的巡检会看到 raw 变化并重建 */
        if (MU.lyricsView && MU.lyricsView.tryNetLyric) {
          try {
            MU.lyricsView.tryNetLyric(track);
          } catch (e) {}
        }
      } else {
        renderEmpty('暂无歌词', track.title || '');
      }
      return;
    }

    const frag = document.createDocumentFragment();
    const rows = lines.map(function (l, i) {
      const row = document.createElement('div');
      row.className = 'tp-l';
      row.dataset.i = String(i);
      const main = document.createElement('span');
      main.className = 'tp-l__main';
      main.textContent = l.text || l.translation || '';
      row.appendChild(main);
      if (l.translation && l.text) {
        const sub = document.createElement('span');
        sub.className = 'tp-l__sub';
        sub.textContent = l.translation;
        row.appendChild(sub);
      }
      row.addEventListener('click', function () {
        if (MU.player && MU.player.seek) {
          try {
            MU.player.seek(Math.max(0, l.time));
          } catch (e) {}
        }
      });
      frag.appendChild(row);
      return row;
    });
    body.replaceChildren(frag);
    lyr = { trackId: track.id, raw: raw, lines: lines, rows: rows, cur: -2 };
    syncCur(true);
  }

  function refresh(force) {
    if (!on) return;
    const body = panelBody();
    if (!body) return;
    const track = curTrack();
    if (!track) {
      if (!lyr || lyr.trackId !== null) {
        lyr = { trackId: null, raw: '', lines: null, rows: [], cur: -2 };
        renderEmpty('还没有在播放的歌', '在曲库里挑一首开始吧');
      }
      return;
    }
    const raw = String(track.lyricsRaw || '');
    const inst = !!track.instrumental;
    if (!force && lyr && lyr.trackId === track.id && lyr.raw === raw && lyr.inst === inst) {
      syncCur(false);
      return;
    }
    if (lyr && lyr.trackId === track.id && lyr.raw === raw && lyr.inst === inst) return;
    buildRows(track, raw);
    if (lyr) lyr.inst = inst;
  }

  function tick() {
    if (!on) return;
    const track = curTrack();
    if (track) {
      const raw = String(track.lyricsRaw || '');
      if (!lyr || lyr.trackId !== track.id || lyr.raw !== raw || lyr.inst !== !!track.instrumental) {
        refresh(false);
        return;
      }
    }
    syncCur(false);
  }

  /* ---------- 歌词页：平板双区（C） ---------- */
  function syncFocus(force) {
    const root = $('#lyr');
    if (!root) return;
    if (!on) root.classList.remove('is-focus');
    else if (force === false) root.classList.remove('is-focus');
  }

  function bindLyricFocus() {
    const cover = $('#lyr-cover');
    const root = $('#lyr');
    if (cover) {
      cover.addEventListener('click', function () {
        if (!on || !root || !root.classList.contains('is-open')) return;
        root.classList.toggle('is-focus');
      });
    }
    const back = $('#lyr-focusbtn');
    if (back) {
      back.addEventListener('click', function () {
        if (root) root.classList.remove('is-focus');
      });
    }
    const close = $('#lyr-close');
    if (close) {
      close.addEventListener('click', function () {
        if (root) root.classList.remove('is-focus');
      });
    }
  }

  function bindOnce() {
    if (inited) return;
    inited = true;
    bindLyricFocus();

    const openBtn = $('#tp-open-lyr');
    if (openBtn) {
      openBtn.addEventListener('click', function () {
        if (MU.lyricsView && MU.lyricsView.openStage) MU.lyricsView.openStage();
        else MU.bus.emit('ui:openLyrics');
      });
    }

    MU.bus.on('player:track', function () {
      if (!on) return;
      refresh(true);
      requestAnimationFrame(function () {
        syncCur(true);
      });
    });
    MU.bus.on('player:time', function () {
      if (on) tick();
    });
    MU.bus.on('player:playstate', function () {
      if (on) tick();
    });

    /* 侧栏里点歌词跳转后，seek 会立刻触发 time 事件；这里兜底一次 */
    window.addEventListener('resize', sync, { passive: true });
  }

  function sync() {
    const next = !!(isAndroid() && MQ.matches);
    if (next === on) return;
    on = next;
    const root = document.documentElement;
    root.dataset.tablet = on ? '1' : '0';
    root.classList.toggle('is-tablet', on);

    const side = $('#tp-side');
    if (side) side.hidden = !on;

    const cover = $('#lyr-cover');
    if (cover) cover.title = on ? '点击收起封面，只看歌词' : '';

    if (on) {
      bindOnce();
      if (MU.mtab && MU.mtab.isOpen && MU.mtab.isOpen()) MU.mtab.close();
      const l = $('#lyr');
      if (l) l.classList.remove('is-focus');
      refresh(true);
      requestAnimationFrame(function () {
        syncCur(true);
      });
      if (!tickTimer) tickTimer = setInterval(tick, 1500);
    } else {
      if (tickTimer) {
        clearInterval(tickTimer);
        tickTimer = 0;
      }
      const l = $('#lyr');
      if (l) l.classList.remove('is-focus');
    }
  }

  function init() {
    bindOnce();
    const addBtn = $('#btn-add-folder-2');
    if (addBtn) addBtn.title = '添加音乐文件夹';
    const srcBtn = $('#btn-sources');
    if (srcBtn) srcBtn.title = '音源插件';
    const setBtn = $('#btn-settings');
    if (setBtn) setBtn.title = '设置';

    if (MQ.addEventListener) MQ.addEventListener('change', sync);
    else if (MQ.addListener) MQ.addListener(sync);
    window.addEventListener('orientationchange', function () {
      setTimeout(sync, 260);
    });
    sync();
  }

  MU.tablet = {
    init: init,
    sync: sync,
    isOn: function () {
      return on;
    },
    isDeviceTablet: isDeviceTablet,
    restOrient: restOrient,
  };
})();
