/* ============================================================
   stats-view.js — 听歌记录页（手机适配版）
   一页 = 概况数字卡（2×2）+ 近 30 天收听 + 分段「常听歌曲 / 常听歌手 / 最近播放」
   只读 MU.listenStats 与 MU.library.recentTracks()；本模块出问题不影响播放链路。
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;

  const TREND_DAYS = 30;
  const TOP_LIMIT = 10;
  const LIVE_MS = 5000;

  let activeTab = 'tracks'; // tracks | artists | recent
  let stopLive = null;
  let lastRoot = null;

  function todayKey() {
    return MU.listenStats.dayKey(Date.now());
  }

  /* 本周从周一开始算，键是 YYYY-MM-DD，可以直接按字符串比较 */
  function mondayKey() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return MU.listenStats.dayKey(d.getTime());
  }

  function sumRange(daily, from, to) {
    let sum = 0;
    for (const k in daily) {
      if (k >= from && k <= to) sum += Number(daily[k]) || 0;
    }
    return sum;
  }

  function fmtDur(sec) {
    return MU.listenStats ? MU.listenStats.fmtDur(sec) : String(Math.round(sec || 0)) + ' 秒';
  }

  /* ---------- 封面 / 占位 ---------- */

  function coverUrlOf(track) {
    if (!track) return '';
    try {
      const u = (MU.sources && MU.sources.coverFor ? MU.sources.coverFor(track) : '') || (MU.tags && MU.tags.coverUrl ? MU.tags.coverUrl(track) : '');
      return u || '';
    } catch (e) {
      return '';
    }
  }

  function artNode(track, label, round) {
    const box = U.el('span', { class: 'st-row__art' + (round ? ' is-round' : '') });
    const url = coverUrlOf(track);
    if (url) {
      const img = U.el('img', { alt: '', loading: 'lazy' });
      img.src = url;
      img.addEventListener('error', () => {
        if (img.isConnected) box.replaceChildren(phNode(label));
      }, { once: true });
      box.appendChild(img);
    } else {
      box.appendChild(phNode(label));
      // 在线曲目快照没带封面时补一张，回来原地换掉
      if (track && track.isRemote && MU.sources && MU.sources.ensureCover) {
        MU.sources
          .ensureCover(track)
          .then((u) => {
            if (u && box.isConnected && !box.querySelector('img')) {
              const img = U.el('img', { src: u, alt: '', loading: 'lazy' });
              box.replaceChildren(img);
            }
          })
          .catch(() => {});
      }
    }
    return box;
  }

  function phNode(label) {
    const ph = U.el('span', { class: 'st-row__ph', text: (Array.from(String(label || '?'))[0] || '?').toUpperCase() });
    return ph;
  }

  /* ---------- 找可播曲目（统计只存 标题+歌手+key，按 key 去最近/队列/曲库里找） ---------- */

  function findPlayable(key) {
    if (!key || !MU.listenStats) return null;
    const keyOf = MU.listenStats._core.keyOf;
    const seen = new Set();
    let found = null;
    const push = (t) => {
      if (found || !t || seen.has(t.id)) return;
      seen.add(t.id);
      if (keyOf(t) === key) found = t;
    };
    try {
      const L = MU.library;
      if (L && L.recentTracks) L.recentTracks().forEach(push);
    } catch (e) {}
    try {
      if (MU.player && Array.isArray(MU.player.queue)) MU.player.queue.forEach(push);
    } catch (e) {}
    try {
      const lib = MU.library && MU.library.lib;
      if (!found && lib && Array.isArray(lib.tracks)) {
        for (const t of lib.tracks) {
          push(t);
          if (found) break;
        }
      }
    } catch (e) {}
    return found;
  }

  function recentTracks() {
    try {
      return (MU.library && MU.library.recentTracks && MU.library.recentTracks()) || [];
    } catch (e) {
      return [];
    }
  }

  /* ---------- 列表：常听歌曲 ---------- */

  function topTracksList(tracks) {
    const list = Object.keys(tracks)
      .map((k) => Object.assign({ key: k }, tracks[k]))
      .filter((r) => r && Number(r.s) > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, TOP_LIMIT);
    if (!list.length) return null;

    // 先把能解析到曲目的排成播放队列，点哪行就从那首接着播
    const resolved = list.map((r) => findPlayable(r.key));
    const queue = resolved.filter(Boolean);
    const wrap = U.el('div', { class: 'st-list' });
    const rows = [];
    list.forEach((r, i) => {
      const track = resolved[i];
      const row = U.el('button', { class: 'st-row' + (track ? '' : ' is-muted'), type: 'button' });
      row.appendChild(U.el('span', { class: 'st-row__idx', text: String(i + 1) }));
      row.appendChild(artNode(track, r.t || '?'));
      const main = U.el('span', { class: 'st-row__main' });
      main.appendChild(U.el('span', { class: 'st-row__title', text: r.t || '未知歌曲' }));
      const sub = (r.a || '未知歌手') + (Number(r.p) > 0 ? ' · 播放 ' + r.p + ' 次' : '');
      main.appendChild(U.el('span', { class: 'st-row__sub', text: sub }));
      row.appendChild(main);
      row.appendChild(U.el('span', { class: 'st-row__dur num', text: fmtDur(r.s) }));
      row.addEventListener('click', () => {
        if (!track) {
          MU.island.notify('这首歌暂时不在曲库 / 最近播放里，先去搜一下再播', 'info');
          return;
        }
        const qi = queue.findIndex((t) => t.id === track.id);
        if (MU.views && MU.views.playAll) MU.views.playAll(queue, Math.max(0, qi));
        else if (MU.views && MU.views.playTrackIn) MU.views.playTrackIn(track, queue);
      });
      wrap.appendChild(row);
      rows.push(row);
    });
    return wrap;
  }

  /* ---------- 列表：常听歌手 ---------- */

  function topArtistsList(tracks) {
    const map = new Map();
    for (const k in tracks) {
      const r = tracks[k];
      if (!r || !(Number(r.s) > 0)) continue;
      const name = String(r.a || '').trim() || '未知歌手';
      const sec = Number(r.s) || 0;
      const cur = map.get(name) || { name, sec: 0, plays: 0, topKey: '', topSec: 0 };
      cur.sec += sec;
      cur.plays += Number(r.p) || 0;
      if (sec > cur.topSec) {
        cur.topSec = sec;
        cur.topKey = k;
      }
      map.set(name, cur);
    }
    const list = Array.from(map.values())
      .sort((a, b) => b.sec - a.sec)
      .slice(0, TOP_LIMIT);
    if (!list.length) return null;

    const max = list[0].sec || 0;
    const wrap = U.el('div', { class: 'st-list' });
    list.forEach((a, i) => {
      const track = findPlayable(a.topKey);
      const row = U.el('button', { class: 'st-row' + (track ? '' : ' is-muted'), type: 'button' });
      row.appendChild(U.el('span', { class: 'st-row__idx', text: String(i + 1) }));
      row.appendChild(artNode(track, a.name, true));
      const main = U.el('span', { class: 'st-row__main' });
      main.appendChild(U.el('span', { class: 'st-row__title', text: a.name }));
      const meter = U.el('span', { class: 'st-meter' });
      const fill = U.el('i');
      fill.style.width = (max > 0 ? Math.max(3, (a.sec / max) * 100) : 0).toFixed(1) + '%';
      meter.appendChild(fill);
      main.appendChild(meter);
      row.appendChild(main);
      row.appendChild(U.el('span', { class: 'st-row__dur num', text: fmtDur(a.sec) }));
      row.addEventListener('click', () => {
        if (track && MU.views && MU.views.playTrackIn) MU.views.playTrackIn(track, [track]);
        else if (!track) MU.island.notify('这位歌手的歌暂时不在曲库 / 最近播放里', 'info');
      });
      wrap.appendChild(row);
    });
    return wrap;
  }

  /* ---------- 列表：最近播放 ---------- */

  function recentList() {
    const tracks = recentTracks();
    if (!tracks.length) return null;
    const wrap = U.el('div', { class: 'st-list' });
    tracks.slice(0, 100).forEach((t, i) => {
      const row = U.el('button', { class: 'st-row', type: 'button' });
      row.appendChild(artNode(t, t.title || '?'));
      const main = U.el('span', { class: 'st-row__main' });
      main.appendChild(U.el('span', { class: 'st-row__title', text: t.title || t.name || '未知歌曲' }));
      main.appendChild(U.el('span', { class: 'st-row__sub', text: t.artist || '未知歌手' }));
      row.appendChild(main);
      row.appendChild(U.el('span', { class: 'st-row__dur num', text: U.fmtTime(Number(t.duration) || 0) }));
      row.addEventListener('click', () => {
        if (MU.views && MU.views.playTrackIn) MU.views.playTrackIn(t, tracks);
      });
      wrap.appendChild(row);
    });
    return wrap;
  }

  /* ---------- 柱状图 ---------- */

  function trendChart(daily, sink) {
    const days = [];
    const base = new Date();
    base.setHours(0, 0, 0, 0);
    for (let i = TREND_DAYS - 1; i >= 0; i--) {
      const d = new Date(base.getTime());
      d.setDate(d.getDate() - i);
      const key = MU.listenStats.dayKey(d.getTime());
      days.push({
        key,
        sec: Number(daily[key]) || 0,
        label: d.getMonth() + 1 + '/' + d.getDate(),
        full: d.getMonth() + 1 + ' 月 ' + d.getDate() + ' 日',
      });
    }
    const max = days.reduce((m, d) => Math.max(m, d.sec), 0);
    const chart = U.el('div', { class: 'st-chart' });
    days.forEach((d, i) => {
      const col = U.el('div', { class: 'st-chart__col', title: d.full + ' · ' + fmtDur(d.sec) });
      if (i === days.length - 1) col.classList.add('is-today');
      const track = U.el('div', { class: 'st-chart__track' });
      const bar = U.el('div', { class: 'st-chart__bar' });
      const pct = d.sec > 0 && max > 0 ? Math.max(4, (d.sec / max) * 100) : 0;
      if (pct > 0) bar.style.height = pct.toFixed(1) + '%';
      else bar.classList.add('is-zero');
      track.appendChild(bar);
      col.appendChild(track);
      // 只按 7 天间隔标（含今天），首尾不会再挤在一起
      const showLabel = i === days.length - 1 || (days.length - 1 - i) % 7 === 0;
      col.appendChild(U.el('span', { class: 'st-chart__day', text: showLabel ? d.label : '' }));
      chart.appendChild(col);
      if (sink) sink.push({ bar, col, key: d.key, full: d.full });
    });
    return chart;
  }

  /* ---------- 播放中原地刷新数字与柱子（不重建 DOM） ---------- */

  function paintLive(parts) {
    const s = MU.listenStats && MU.listenStats.get ? MU.listenStats.get() : null;
    if (!s) return;
    const daily = s.daily || {};
    const tracks = s.tracks || {};
    const total = Number(s.total) || 0;
    const today = todayKey();
    const count = Object.keys(tracks).length;
    if (parts.tiles.length === 4) {
      parts.tiles[0].textContent = fmtDur(total);
      parts.tiles[1].textContent = fmtDur(daily[today]);
      parts.tiles[2].textContent = fmtDur(sumRange(daily, mondayKey(), today));
      parts.tiles[3].textContent = count + ' 首';
    }
    if (parts.sub) parts.sub.textContent = '累计 ' + fmtDur(total) + ' · ' + count + ' 首歌 · 只统计在 Muonify 内的播放';
    let max = 0;
    for (const it of parts.days) max = Math.max(max, Number(daily[it.key]) || 0);
    for (const it of parts.days) {
      const sec = Number(daily[it.key]) || 0;
      const pct = sec > 0 && max > 0 ? Math.max(4, (sec / max) * 100) : 0;
      if (pct > 0) {
        it.bar.classList.remove('is-zero');
        it.bar.style.height = pct.toFixed(1) + '%';
      } else {
        it.bar.classList.add('is-zero');
        it.bar.style.height = '';
      }
      it.col.title = it.full + ' · ' + fmtDur(sec);
    }
  }

  function startLive(view, parts) {
    stopLive = null;
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = 0;
      if (stopLive === stop) stopLive = null;
    };
    let timer = setInterval(() => {
      if (!view.isConnected) {
        stop();
        return;
      }
      const a = MU.player && MU.player.audio;
      if (!a || a.paused) return;
      paintLive(parts);
    }, LIVE_MS);
    stopLive = stop;
  }

  /* ---------- 清空（两步：先点「清空…」→ 菜单里再点一次确认） ---------- */

  function menuAt(anchor, items) {
    const r = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: 220, bottom: 80 };
    MU.bus.emit('ui:contextmenu', {
      x: Math.max(12, Math.min(r.left, window.innerWidth - 216)),
      y: Math.min(window.innerHeight - 150, r.bottom + 6),
      items,
    });
  }

  function askClear(kind, anchor) {
    const isStats = kind === 'stats';
    menuAt(anchor, [
      {
        icon: 'trash',
        label: '确认清空' + (isStats ? '听歌记录' : '最近播放') + '？',
        fn: () => {
          if (isStats) MU.listenStats.clearStats();
          else MU.listenStats.clearRecent();
          MU.island.notify(isStats ? '已清空听歌记录' : '已清空最近播放', 'done');
          if (lastRoot && lastRoot.isConnected) render(lastRoot);
        },
      },
      { icon: 'close', label: '取消', fn: () => {} },
    ]);
  }

  /* ---------- 返回键（手机上放顶栏左槽，桌面放页内） ---------- */

  function backButton() {
    const btn = U.el('button', { class: 'btn btn--back', type: 'button' }, [
      U.icon('back'),
      U.el('span', { text: '返回' }),
    ]);
    btn.title = '返回上一页';
    btn.addEventListener('click', () => {
      if (MU.nav && MU.nav.back) MU.nav.back('home');
      else MU.bus.emit('ui:navigate', 'home');
    });
    const lead = document.getElementById('tb-lead');
    if (lead && U.isPhoneLayout && U.isPhoneLayout()) {
      btn.classList.add('tb-back');
      lead.replaceChildren(btn);
      document.documentElement.classList.add('has-tb-back');
      return U.el('span', { class: 'tb-back-ph' });
    }
    return btn;
  }

  /* ---------- 主体 ---------- */

  function tile(label, value, sink) {
    const box = U.el('div', { class: 'st-tile' });
    box.appendChild(U.el('div', { class: 'st-tile__k', text: label }));
    const val = U.el('div', { class: 'st-tile__v', text: value });
    box.appendChild(val);
    if (sink) sink.push(val);
    return box;
  }

  function tabList(tracks) {
    const wrap = U.el('div', { class: 'st-listwrap' });
    const list = activeTab === 'tracks' ? topTracksList(tracks) : activeTab === 'artists' ? topArtistsList(tracks) : recentList();
    if (list) wrap.appendChild(list);
    else {
      const text =
        activeTab === 'recent'
          ? '还没有播放过的歌，播放后会按时间出现在这里。'
          : '播放得多一些，这里就会出现 ' + (activeTab === 'tracks' ? '常听歌曲' : '常听歌手') + '。';
      wrap.appendChild(U.el('div', { class: 'st-listempty', text }));
    }
    return wrap;
  }

  function render(root) {
    lastRoot = root;
    if (!MU.listenStats) return;
    if (stopLive) stopLive();
    const parts = { tiles: [], days: [], sub: null };
    const stats = MU.listenStats.get();
    const total = Number(stats.total) || 0;
    const daily = stats.daily || {};
    const tracks = stats.tracks || {};
    const count = Object.keys(tracks).length;

    const view = U.el('div', { class: 'view st-view' });
    const head = U.el('div', { class: 'view__head st-head' });
    const left = U.el('div', { class: 'st-head__txt' });
    left.appendChild(U.el('div', { class: 'view__eyebrow', text: '收听报告' }));
    left.appendChild(U.el('div', { class: 'view__title', text: '听歌记录' }));
    const sub = U.el('div', {
      class: 'view__sub',
      text: total > 0 ? '累计 ' + fmtDur(total) + ' · ' + count + ' 首歌 · 只统计在 Muonify 内的播放' : '只统计在 Muonify 内的播放，不同步其他平台',
    });
    parts.sub = sub;
    left.appendChild(sub);
    head.appendChild(left);

    const actions = U.el('div', { class: 'view__actions' });
    actions.appendChild(backButton());
    const more = U.el('button', { class: 'icon-btn st-more', type: 'button', title: '清空记录', 'aria-label': '清空记录' });
    more.appendChild(U.icon('more'));
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      const r = more.getBoundingClientRect();
      menuAt(more, [
        { icon: 'trash', label: '清空听歌记录…', fn: () => askClear('stats', more) },
        { icon: 'clock', label: '清空最近播放…', fn: () => askClear('recent', more) },
      ]);
    });
    actions.appendChild(more);
    head.appendChild(actions);
    view.appendChild(head);

    if (total <= 0) {
      view.appendChild(
        MU.views.emptyBlock(
          '还没有听歌记录',
          '播放一首歌，时长和次数会自动记在这里。拖动进度条和静音不算收听。'
        )
      );
      root.replaceChildren(view);
      return;
    }

    const today = todayKey();
    const tiles = U.el('div', { class: 'st-tiles' });
    tiles.appendChild(tile('累计收听', fmtDur(total), parts.tiles));
    tiles.appendChild(tile('今天', fmtDur(daily[today]), parts.tiles));
    tiles.appendChild(tile('本周', fmtDur(sumRange(daily, mondayKey(), today)), parts.tiles));
    tiles.appendChild(tile('听过的歌', count + ' 首', parts.tiles));
    view.appendChild(tiles);

    const sec = U.el('section', { class: 'st-sec' });
    const sh = U.el('div', { class: 'st-sec__head' });
    sh.appendChild(U.el('div', { class: 'st-sec__t', text: '近 ' + TREND_DAYS + ' 天收听' }));
    sh.appendChild(U.el('div', { class: 'st-sec__hint', text: '点柱子看当天时长' }));
    sec.appendChild(sh);
    sec.appendChild(trendChart(daily, parts.days));
    view.appendChild(sec);

    const tabs = U.el('div', { class: 'st-tabs', role: 'tablist' });
    const TABS = [
      { id: 'tracks', label: '常听歌曲' },
      { id: 'artists', label: '常听歌手' },
      { id: 'recent', label: '最近播放' },
    ];
    for (const t of TABS) {
      const b = U.el('button', { class: 'st-tab' + (activeTab === t.id ? ' is-on' : ''), type: 'button', role: 'tab', text: t.label });
      b.setAttribute('aria-selected', activeTab === t.id ? 'true' : 'false');
      b.dataset.tab = t.id;
      b.addEventListener('click', () => {
        if (activeTab === t.id) return;
        activeTab = t.id;
        for (const x of tabs.children) {
          x.classList.toggle('is-on', x.dataset.tab === activeTab);
          x.setAttribute('aria-selected', x.dataset.tab === activeTab ? 'true' : 'false');
        }
        listWrap.replaceChildren(...tabList(tracks).childNodes);
      });
      tabs.appendChild(b);
    }
    view.appendChild(tabs);
    const listWrap = tabList(tracks);
    view.appendChild(listWrap);

    root.replaceChildren(view);
    startLive(view, parts);
  }

  if (MU.bus) {
    MU.bus.on('listen:changed', () => {
      if (lastRoot && lastRoot.isConnected && document.querySelector('.st-view')) render(lastRoot);
    });
  }

  MU.statsView = { render, fmtDur };
})();
