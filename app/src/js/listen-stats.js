/* ============================================================
   listen-stats.js — 听歌记录（移植电脑端 listen-stats.js，适配手机存储）
   口径（与电脑端一致）：
   - 只在真正播放时按 currentTime 的正向差值累加；拖动进度条（>2s 跳变）不计；
   - 倍速按媒体时间算；跨零点按本地日期拆分；
   - 单曲累计满 30 秒或播完一半，播放次数 +1；
   - 只统计本机 Muonify 内的播放。
   存储：MU.state.listenStats（随 store 存 localStorage），30s 防抖 + 暂停/切歌/退后台立即写。
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;

  const FLUSH_MS = 30000; // 防抖：30 秒写一次，暂停/切歌/退后台立即写
  const SEEK_JUMP = 2; // currentTime 跳变超过 2 秒视为拖动，不计入
  const MAX_TRACKS = 2000; // 曲目上限：到达后不再新增，不淘汰已有记录
  const MIN_PLAY = 30; // 单曲计次：累计满 30 秒

  let ready = false;
  let bound = false;
  let dirty = false;
  let lastT = 0;
  let lastWall = 0;
  let curKey = '';
  let sessionSec = 0;
  let counted = false;
  let timer = 0;

  function norm(s) {
    return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' ');
  }

  /* 同一首歌在不同音源 id 不同，所以用「标题 + 歌手」作为统计键 */
  function keyOf(track) {
    if (!track) return '';
    const t = norm(track.title || track.name);
    const a = norm(track.artist || (Array.isArray(track.artists) ? track.artists.join('/') : ''));
    if (t) return t + '\u0001' + a;
    return 'id:' + norm(track.id || track.path || '');
  }

  function dayKey(ts) {
    const d = new Date(ts);
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + m + '-' + dd;
  }

  function blank() {
    return { version: 1, total: 0, daily: {}, tracks: {} };
  }

  /* 始终从 state 取（store.load 会整体替换对象引用，不能长期缓存旧引用） */
  function getData() {
    let d = MU.state && MU.state.listenStats;
    if (!d || typeof d !== 'object') {
      d = blank();
      if (MU.state) MU.state.listenStats = d;
    }
    if (!d.daily || typeof d.daily !== 'object') d.daily = {};
    if (!d.tracks || typeof d.tracks !== 'object') d.tracks = {};
    if (!(Number(d.total) > 0)) d.total = 0;
    return d;
  }

  /* 纯函数：把一段时长计入总量、当天、单曲 */
  function applyDelta(stats, meta, sec, opts) {
    if (!(sec > 0) || !meta || !meta.key) return null;
    const o = opts || {};
    const ts = o.ts || Date.now();
    const day = o.day || dayKey(ts);

    stats.total = (Number(stats.total) || 0) + sec;
    stats.daily[day] = (Number(stats.daily[day]) || 0) + sec;

    let rec = stats.tracks[meta.key];
    if (!rec) {
      if (Object.keys(stats.tracks).length >= MAX_TRACKS) return null;
      rec = stats.tracks[meta.key] = {
        t: meta.title || '',
        a: meta.artist || '',
        s: 0,
        p: 0,
        l: 0,
      };
    }
    rec.s = (Number(rec.s) || 0) + sec;
    rec.l = ts;
    return rec;
  }

  function merge(target, raw) {
    if (!target || !raw || typeof raw !== 'object') return;
    if (Number(raw.total) > 0) target.total = Number(raw.total);
    if (raw.daily && typeof raw.daily === 'object') {
      for (const k in raw.daily) {
        const v = Number(raw.daily[k]);
        if (v > 0) target.daily[k] = v;
      }
    }
    if (raw.tracks && typeof raw.tracks === 'object') {
      for (const k in raw.tracks) {
        const r = raw.tracks[k];
        if (!r || typeof r !== 'object') continue;
        target.tracks[k] = {
          t: String(r.t || ''),
          a: String(r.a || ''),
          s: Number(r.s) > 0 ? Number(r.s) : 0,
          p: Number(r.p) > 0 ? Number(r.p) : 0,
          l: Number(r.l) > 0 ? Number(r.l) : 0,
        };
      }
    }
  }

  function saveNow() {
    if (!ready || !dirty) return;
    dirty = false;
    try {
      if (MU.store && MU.store.saveNow) MU.store.saveNow();
      else if (MU.store && MU.store.save) MU.store.save();
    } catch (e) {
      dirty = true;
    }
  }

  function saveNowSync() {
    if (!ready || !dirty) return;
    dirty = false;
    try {
      if (MU.store && MU.store.saveNowSync) MU.store.saveNowSync();
      else if (MU.store && MU.store.save) MU.store.save();
    } catch (e) {}
  }

  /* 把一段时长记到当前曲目；跨零点时按墙钟比例拆到两天 */
  function addSec(sec) {
    const track = MU.player && MU.player.current;
    if (!track) return;
    const stats = getData();
    const meta = { key: keyOf(track), title: track.title || '', artist: track.artist || '' };
    if (meta.key !== curKey) {
      curKey = meta.key;
      sessionSec = 0;
      counted = false;
    }

    const now = Date.now();
    const prev = lastWall || now;
    lastWall = now;
    const d0 = dayKey(prev);
    const d1 = dayKey(now);

    let rec = null;
    if (d0 === d1) {
      rec = applyDelta(stats, meta, sec, { day: d1, ts: now });
    } else {
      const start = new Date(prev);
      const midnight = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1).getTime();
      const span = Math.max(1, now - prev);
      const f1 = Math.min(1, Math.max(0, (now - midnight) / span));
      applyDelta(stats, meta, sec * (1 - f1), { day: d0, ts: midnight });
      rec = applyDelta(stats, meta, sec * f1, { day: d1, ts: now });
    }

    sessionSec += sec;
    const dur = Number(track.duration) || 0;
    if (rec && !counted && (sessionSec >= MIN_PLAY || (dur > 0 && sessionSec >= dur * 0.5))) {
      rec.p = (Number(rec.p) || 0) + 1;
      counted = true;
    }
    dirty = true;
  }

  function tick() {
    const a = MU.player && MU.player.audio;
    if (!a || a.paused || a.seeking) {
      lastT = a ? a.currentTime || 0 : 0;
      lastWall = Date.now();
      return;
    }
    const now = Date.now();
    const t = a.currentTime || 0;
    const delta = t - lastT;
    const wall = lastWall ? (now - lastWall) / 1000 : 0;
    lastT = t;
    lastWall = now;
    if (!(delta > 0)) return;
    // 拖动进度条：瞬移一大截；但切后台/锁屏时 timeupdate 间隔会被拉长，
    // 只要时长和墙钟流逝对得上（差 3 秒内）就照常计入。
    if (delta > SEEK_JUMP) {
      if (!(document.hidden && wall > 0 && Math.abs(delta - wall) <= 3)) return;
    }
    addSec(delta);
  }

  function resetClock() {
    const a = MU.player && MU.player.audio;
    lastT = a ? a.currentTime || 0 : 0;
    lastWall = Date.now();
  }

  function bind() {
    const a = MU.player && MU.player.audio;
    if (!a) return false;
    bound = true;
    resetClock();
    a.addEventListener('timeupdate', tick);
    a.addEventListener('seeking', resetClock);
    a.addEventListener('play', resetClock);
    a.addEventListener('pause', () => {
      resetClock();
      saveNow();
    });
    a.addEventListener('ended', () => {
      resetClock();
      saveNow();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) saveNow();
      else resetClock();
    });
    window.addEventListener('pagehide', saveNowSync);
    window.addEventListener('beforeunload', saveNowSync);
    if (MU.bus) {
      MU.bus.on('player:track', () => {
        // 切歌前把上一首剩下的秒数写下去；新曲的计数/时长从 0 开始
        resetClock();
        saveNow();
      });
      MU.bus.on('player:playstate', (playing) => {
        if (!playing) saveNow();
      });
    }
    timer = setInterval(() => {
      if (dirty) saveNow();
    }, FLUSH_MS);
    return true;
  }

  function init() {
    if (bound) return;
    getData();
    ready = true;
    if (!bind()) {
      // 播放器还没就绪时等一小会儿再试
      setTimeout(() => {
        if (!bound) init();
      }, 300);
    }
  }

  function fmtDur(sec) {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return h + ' 小时' + (m > 0 ? ' ' + m + ' 分' : '');
    if (m > 0) return m + ' 分' + (s > 0 ? ' ' + s + ' 秒' : '');
    return s + ' 秒';
  }

  function summary() {
    const d = getData();
    const total = Number(d.total) || 0;
    const n = Object.keys(d.tracks || {}).length;
    if (total <= 0) return { total: 0, count: n, text: '还没有记录' };
    return { total, count: n, text: '累计 ' + fmtDur(total) + ' · 听过的歌 ' + n + ' 首' };
  }

  /** 清空听歌统计（total / daily / tracks）；最近播放不动 */
  function clearStats() {
    MU.state.listenStats = blank();
    dirty = true;
    saveNowSync();
    curKey = '';
    sessionSec = 0;
    counted = false;
    resetClock();
    if (MU.bus) MU.bus.emit('listen:changed');
  }

  /** 清空「最近播放」时间线；听歌统计不动 */
  function clearRecent() {
    MU.state.recent = [];
    try {
      if (MU.store && MU.store.saveNowSync) MU.store.saveNowSync();
      else if (MU.store && MU.store.save) MU.store.save();
    } catch (e) {}
    if (MU.bus) MU.bus.emit('listen:changed');
  }

  function boot() {
    if (MU && MU.player && MU.player.audio) init();
    else setTimeout(boot, 200);
  }

  window.MU.listenStats = {
    init,
    get: getData,
    flush: saveNow,
    dayKey,
    fmtDur,
    summary,
    clearStats,
    clearRecent,
    _core: { keyOf, dayKey, applyDelta, merge, blank },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
