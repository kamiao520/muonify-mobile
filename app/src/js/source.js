/* ============================================================
   source.js — streaming source plugin bridge (renderer side)
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;
  const api = window.muonium;

  const state = {
    list: [],
    available: false,
    loading: false,
    lastQuery: '',
  };

  function available() {
    return !!(api && api.sources);
  }

  async function init(reload) {
    if (!available()) return [];
    try {
      state.list = await api.sources.list(!!reload);
      state.available = state.list.length > 0;
    } catch {
      state.list = [];
      state.available = false;
    }
    return state.list;
  }

  /* 当前音源：同一时刻只用这一家。
     以前「首选」只影响搜索，账号、歌单、喜欢还是几家混在一起，登录了新的也看不出来。
     现在所有入口都走它——首页、搜索、在线歌单、「我喜欢」、侧栏账号卡。 */
  function activeId() {
    const saved = (MU.state && MU.state.sourceActive) || '';
    // 列表还没读到就别急着判「插件被删了」：那会把用户选好的音源白白清掉
    if (!state.list.length) return saved;
    if (saved && state.list.some((s) => s.id === saved)) return saved;
    /* 没选过 / 选的那家被卸载了：先落到第一家，但不要在这里落盘。
       启动早期 store 可能还没把上次选的音源读回来，这时写盘会把用户的
       选择覆盖成列表第一家（表现为「每次启动都变成汽水」）。 */
    return state.list[0] ? state.list[0].id : '';
  }

  function activeSource() {
    return state.list.find((s) => s.id === activeId()) || null;
  }

  function nameOf(sourceId) {
    const s = state.list.find((x) => x && x.id === sourceId);
    return (s && s.name) || sourceId || '';
  }

  /** 切换当前音源：存盘 + 通知界面重画（首页、账号卡、当前页都跟着换） */
  function setActive(id) {
    const next = String(id || '');
    const changed = (MU.state.sourceActive || '') !== next;
    MU.state.sourceActive = next;
    if (MU.store && MU.store.save) MU.store.save();
    MU.bus.emit('source:active', { sourceId: next, changed });
    return next;
  }

  /** 登录成功后调用：没选过就切过去，已经选了也刷新一遍账号和列表 */
  function adopt(id) {
    if (!id) return;
    // 换了音源，首页的在线板块必须重拉，不能被上一个音源的缓存顶住
    dropDiscoveryCache();
    forgetLogin(id);
    if (!MU.state.sourceActive || MU.state.sourceActive !== id) setActive(id);
    else MU.bus.emit('source:active', { sourceId: id, changed: false });
  }

  async function search(keyword) {
    if (!available() || !keyword) return [];
    if (!state.list.length) await init(true);
    if (!state.list.length) return [];
    state.loading = true;
    state.lastQuery = keyword;
    try {
      // 同一时刻只用当前这一家，不把几家的结果混在一起
      const sid = activeId();
      const results = await api.sources.search(keyword, sid || undefined);
      return Array.isArray(results) ? results : [];
    } catch (err) {
      console.warn('[source] search failed', err);
      return [];
    } finally {
      state.loading = false;
    }
  }

  /** convert a source result into a playable track (url resolved lazily) */
  function toTrack(song) {
    return {
      id: 'src:' + song.sourceId + ':' + song.id,
      path: 'src:' + song.sourceId + ':' + song.id,
      name: song.title,
      ext: '.mp3',
      title: song.title,
      artist: song.artist,
      album: song.album,
      duration: song.duration,
      cover: null,
      coverUrl: song.cover || '',
      language: song.language || '',
      lyricsRaw: '',
      isRemote: true,
      sourceId: song.sourceId,
      raw: song.raw || song,
      parsed: true,
      url: '',
    };
  }

  /* ---------------- 音源健康（冷却） ----------------
     一家取流失败后不是下次还先等它超时：记失败次数和冷却截止时间。
       第 1 次失败 60s，第 2 次 5 分钟，第 3 次及以后 15 分钟；成功一次清零。
     只存在这个会话的内存里，不写盘（重启后重新探测）。 */
  const health = {};
  const COOLDOWN_MS = [0, 60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];

  function healthOf(sourceId) {
    if (!health[sourceId]) health[sourceId] = { fails: 0, downUntil: 0, lastOk: 0 };
    return health[sourceId];
  }

  function markFail(sourceId) {
    if (!sourceId) return;
    const h = healthOf(sourceId);
    h.fails = Math.min(3, h.fails + 1);
    h.downUntil = Date.now() + COOLDOWN_MS[h.fails];
  }

  function markOk(sourceId) {
    if (!sourceId) return;
    const h = healthOf(sourceId);
    h.fails = 0;
    h.downUntil = 0;
    h.lastOk = Date.now();
  }

  function isCooling(sourceId) {
    return !!sourceId && healthOf(sourceId).downUntil > Date.now();
  }

  function healthSnapshot() {
    const out = {};
    for (const id of Object.keys(health)) {
      const h = health[id];
      out[id] = {
        fails: h.fails,
        downUntil: h.downUntil,
        cooling: h.downUntil > Date.now(),
        lastOk: h.lastOk,
      };
    }
    return out;
  }

  function resetHealth() {
    for (const id of Object.keys(health)) delete health[id];
  }

  function autoSwapOn() {
    return (MU.state ? MU.state.autoSwap : true) !== false;
  }

  /** 其它可用音源：没装的、原生不支持的跳过；正在冷却的排后面 */
  function otherSources(exceptId) {
    return state.list
      .filter((s) => s && s.id && s.id !== exceptId && !s.unsupported)
      .slice()
      .sort((a, b) => (isCooling(a.id) ? 1 : 0) - (isCooling(b.id) ? 1 : 0));
  }

  /* ---------------- 跨源匹配 ----------------
     标题归一化（全角转半角、去括号内容与标点）后要求有包含/相等关系；
     时长差超过 20 秒直接判不匹配（宁可报错也不错放）；歌手与 8 秒内时长加分。 */
  function normText(s) {
    return String(s || '')
      .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/\u3000/g, ' ')
      .replace(/[（(\[【][^）)\]】]*[）)\]】]/g, ' ')
      .replace(/[\s\-_·・,，.。!！?？'"“”‘’~～:：;；/\\|&+]/g, '')
      .toLowerCase();
  }

  function matchScore(song, track) {
    if (!song || !track) return -Infinity;
    const a = normText(song.title || song.name);
    const b = normText(track.title || track.name);
    if (!a || !b) return -Infinity;
    let score = 0;
    if (a === b) score += 60;
    else if (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))) score += 42;
    else return -Infinity;

    const sa = normText(song.artist);
    const sb = normText(track.artist);
    if (sa && sb) {
      if (sa === sb || sa.includes(sb) || sb.includes(sa)) score += 20;
      else {
        const ta = sa.split(/[\/、&]/).filter(Boolean);
        const tb = sb.split(/[\/、&]/).filter(Boolean);
        if (ta.some((x) => tb.some((y) => x.includes(y) || y.includes(x)))) score += 14;
      }
    }

    const da = Number(song.duration) || 0;
    const db = Number(track.duration) || 0;
    if (da > 0 && db > 0) {
      const diff = Math.abs(da - db);
      if (diff > 20) return -Infinity;
      if (diff <= 8) score += 20;
      else score += 8;
    }
    return score;
  }

  /** 单曲层面的拒绝（要会员 / 没版权）不该把整个音源记成挂了，冷却只给真正的取流失败 */
  function isTrackScopedError(msg) {
    // 「要登录 / Premium / 会员」是账号层面的事：既不冷却音源，也不该自动换源，
    // 把原因如实告诉用户去登录或开通
    return /会员|版权|vip|privilege|下架|地区|登录|premium|账号/i.test(String(msg || ''));
  }

  /** 去其它源搜同一首并取流；成功就把流信息写回原 track（保留原 sourceId，平台喜欢那边不受影响） */
  async function trySwap(track, failedId) {
    const cands = otherSources(failedId);
    if (!cands.length) return false;
    const keyword = [track.title || track.name, track.artist].filter(Boolean).join(' ');
    if (!keyword) return false;
    const groups = await Promise.all(
      cands.map((s) =>
        Promise.race([
          api.sources.search(keyword, s.id).catch(() => []),
          new Promise((r) => setTimeout(() => r([]), 6500)),
        ])
          .then((list) => ({ sid: s.id, list: Array.isArray(list) ? list : [] }))
          .catch(() => ({ sid: s.id, list: [] }))
      )
    );
    const ranked = [];
    const seen = new Set();
    for (const g of groups) {
      for (const song of g.list) {
        if (!song || !song.id) continue;
        const key = g.sid + ':' + song.id;
        if (seen.has(key)) continue;
        const sc = matchScore(song, track);
        if (sc > 0) {
          seen.add(key);
          ranked.push({ score: sc, song, sid: g.sid });
        }
      }
    }
    if (!ranked.length) return false;
    ranked.sort((a, b) => b.score - a.score);
    /* 最高分的候选未必能放（常见的正是会员 / 版权曲，而且同一首在一家会有好几个 hash）。
       按源轮流取：每家的第 1 名先试一遍，再试各自的第 2 名，最多 10 个，
       不会因为酷狗/QQ 连着几首 VIP 就把网易云的可用版本挡在后面。 */
    const bySource = new Map();
    for (const r of ranked) {
      if (!bySource.has(r.sid)) bySource.set(r.sid, []);
      bySource.get(r.sid).push(r);
    }
    const order = [];
    for (let round = 0; order.length < 10; round++) {
      let added = false;
      for (const list of bySource.values()) {
        if (list[round] && order.length < 10) {
          order.push(list[round]);
          added = true;
        }
      }
      if (!added) break;
    }
    for (const best of order) {
      const cand = toTrack(Object.assign({}, best.song, { sourceId: best.sid }));
      try {
        await resolve(cand, { noSwap: true, quiet: true });
      } catch {
        continue;
      }
      if (!cand.url) continue;
      /* 只给试听片段（网易云没会员时 30~45 秒）不算换源成功：接着试下一个候选。
         以前照单全收 → 界面显示"能放"，实际放到 30 秒就停。 */
      if (cand.trial) continue;
      const fromName = nameOf(failedId);
      const toName = nameOf(best.sid);
      track.url = cand.url;
      track.stream = cand.stream || null;
      track.audio = cand.audio || null;
      track.trial = !!cand.trial;
      track.swapped = { from: failedId, fromName, to: best.sid, toName };
      /* 原曲目没有封面时把换源结果里的封面补过来：
         否则换源成功后播放条/播放页只剩占位图，还要再等一轮 ensureCover。 */
      if (!track.cover && cand.cover && /^https?:/i.test(cand.cover)) {
        track.cover = cand.cover;
        track.coverUrl = '';
      }
      if (!track.lyricsRaw && cand.lyricsRaw) {
        track.lyricsRaw = cand.lyricsRaw;
        track.lyricsSource = cand.lyricsSource || 'source';
        if (cand.credits) track.credits = cand.credits;
        if (!track.language && cand.language) track.language = cand.language;
      }
      /* 换源成功后以前直接 return，跳过了取歌词那一步 —— 换源的歌就永远停在
         「正在获取歌词…」。有换源结果自带的歌词就先用；没有就按换到的那个音源
         补取一次（真正能放的那家往往才有对得上的歌词），实在没有还有 LRCLIB 兜底。 */
      if (!track.lyricsRaw) {
        track.lyricFailed = false;
        track._lyricVia = { sourceId: best.sid, id: cand.id, raw: cand.raw };
        if (!track.__lyricFetching) {
          fetchLyrics(track).then(
            () => MU.bus.emit('player:lyric', track),
            () => MU.bus.emit('player:lyric', track)
          );
        }
      }
      MU.island.notify(`已从${toName}取到这首歌`, 'info');
      MU.bus.emit('player:quality', track);
      MU.bus.emit('player:lyric', track);
      return true;
    }
    return false;
  }

  /** 把一次取流结果写回 track（音质徽标、试听提示、降档提示） */
  function applyStreamRes(track, res, quiet) {
    track.url = res.proxy;
    track.stream = res.stream || null;
    // 实际音质由音源返回，平台降档时这里拿到的是真实值
    if (res.quality && res.quality.label) {
      track.audio = res.quality;
      // 128 档可能只给试听片段，得说清楚，别让人以为放的是整首
      const trial = !!(res.quality.trial || res.trial);
      if (trial) {
        track.trial = true;
        if (!quiet) MU.island.notify('这首歌只提供试听片段', 'info');
      } else {
        track.trial = false;
      }
      if (res.quality.downgraded && !track.__qualityNotified) {
        track.__qualityNotified = true;
        if (!quiet) {
          const reqLabel = res.quality.requestedLabel || res.quality.requested || '所选音质';
          MU.island.notify(`这首没有${reqLabel}，已用${res.quality.label}播放`, 'info');
        }
      }
      // 播放条的音质徽标在 player:track 那一刻还是空的（取流没完成），补一次
      MU.bus.emit('player:quality', track);
    }
  }

  /* ---------------- 歌词翻译 ----------------
     音源给的译文是一份独立的 LRC。做法分两种：
     1) 同源（网易云 tlyric / QQ trans）：时间戳和原文一一对齐 → 按时间戳配对。
     2) 跨源（酷狗歌词只有原文）：另找网易云/QQ 的同一首，把它们的「原文 ↔ 译文」
        按句子文本配好，再套到酷狗的原文上 —— 不靠时间戳，所以两边歌词版本/节奏略有
        差异也不会错位；文本对不上的句子宁可不翻，也不贴错。 */
  function lrcStampMs(line) {
    const m = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/.exec(String(line || '').trim());
    if (!m) return null;
    let f = 0;
    if (m[3] != null) f = parseInt(m[3], 10) / Math.pow(10, m[3].length);
    return Math.round((parseInt(m[1], 10) * 60 + parseInt(m[2], 10) + f) * 1000);
  }
  function rowStamp(line) {
    const m = /^((?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+)/.exec(String(line || '').trim());
    return m ? m[1] : '';
  }
  function lrcRows(raw) {
    const out = [];
    for (const row of String(raw || '').split(/\r?\n/)) {
      const line = row.trim();
      if (!line) continue;
      const st = rowStamp(line);
      if (!st) continue;
      const text = line.slice(st.length).trim();
      if (!text) continue;
      const ms = lrcStampMs(line);
      if (ms == null) continue;
      const one = (st.match(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/) || [''])[0];
      out.push({ ms, text, stamp: one });
    }
    return out;
  }
  function normLine(s) {
    // 译文配对用：全半角统一、去掉标点与空白，避免「don't / don’t」「，/ ,」让整句对不上
    return String(s || '')
      .replace(/<[^>]*>/g, '')
      .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/\u3000/g, ' ')
      .replace(/[\s]+/g, '')
      .replace(/[.,!?;:'"`“”‘’()\[\]{}<>《》〈〉、。，！？；：…—–\-_~～·•]/g, '')
      .toLowerCase();
  }
  /** 把「原文行 → 译文」的词表贴到原文歌词后面（每条译文沿用原文那一行的时间戳） */
  function attachByText(main, transMap) {
    if (!transMap || !transMap.size) return '';
    const out = [];
    let applied = 0;
    for (const row of String(main || '').split(/\r?\n/)) {
      out.push(row);
      const st = rowStamp(row);
      if (!st) continue;
      const text = row.trim().slice(st.length).trim();
      const k = normLine(text);
      if (!k) continue;
      const tr = transMap.get(k);
      if (!tr || normLine(tr) === k) continue;
      const one = (st.match(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/) || [''])[0];
      if (!one) continue;
      out.push(one + tr);
      applied++;
    }
    return applied ? out.join('\n') : '';
  }
  /** 同源译文：按时间戳插到原文行后面；时间戳对不上时退到按顺序逐行配 */
  function mergeTransLrc(main, trans) {
    const rawMain = String(main || '');
    const rawTrans = String(trans || '').trim();
    if (!rawMain || !rawTrans) return rawMain;
    if (/<tt[\s>]|xmlns[^>]*ttml|<ttm:/i.test(rawMain)) return rawMain; // 逐词语法（TTML）不动
    const tmap = new Map();
    for (const row of rawTrans.split(/\r?\n/)) {
      const line = row.trim();
      if (!line) continue;
      const k = lrcStampMs(line);
      if (k == null) continue;
      const body = line.slice(rowStamp(line).length).trim();
      if (!body) continue;
      if (!tmap.has(k)) tmap.set(k, body);
    }
    let merged = 0;
    const out = [];
    if (tmap.size) {
      for (const row of rawMain.split(/\r?\n/)) {
        out.push(row);
        const stamps = String(row).match(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g) || [];
        for (const st of stamps) {
          const kk = lrcStampMs(st);
          if (kk != null && tmap.has(kk)) {
            out.push(st + tmap.get(kk));
            tmap.delete(kk);
            merged++;
          }
        }
      }
      if (merged) return out.join('\n');
    }
    // 时间戳一个都没对上：两边行数一致就按第 1、2、3… 行对
    const a = lrcRows(rawMain);
    const b = lrcRows(rawTrans);
    if (a.length && a.length === b.length) {
      const byText = new Map();
      for (let i = 0; i < a.length; i++) {
        if (normLine(a[i].text) !== normLine(b[i].text)) byText.set(normLine(a[i].text), b[i].text);
      }
      return attachByText(rawMain, byText) || rawMain;
    }
    return rawMain;
  }
  /** 另一家歌词：原文+译文按时间戳配好 → 原文文本 → 译文 词表 */
  function transMapFromPair(lrc, tlyric) {
    const map = new Map();
    const a = lrcRows(lrc);
    const b = lrcRows(tlyric);
    for (const t of b) {
      let best = null;
      let bd = 400;
      for (const m of a) {
        const d = Math.abs(m.ms - t.ms);
        if (d <= bd) { bd = d; best = m; }
      }
      if (!best) continue;
      const k = normLine(best.text);
      if (k && normLine(t.text) !== k) map.set(k, t.text);
    }
    return map;
  }

  /** 贴一段已经合好的歌词（带译文）到曲目上；返回是否发生变化 */
  function applyMerged(track, mergedRaw) {
    if (!track || !mergedRaw) return false;
    const base = track._lyricsBase || track.lyricsRaw || '';
    if (!base || mergedRaw === track.lyricsRaw) return false;
    track._lyricsBase = base;
    track.lyricsTrans = 'merged';
    track.lyricsRaw = mergedRaw;
    return true;
  }

  /* 另一家的歌词跟本家原文「像不像同一首」：对方每一句（≥2 字）能不能在本家歌词里找到 */
  function lyricCoverage(otherLrc, myLrc) {
    const all = normLine(String(myLrc || '').replace(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, ' '));
    const rows = lrcRows(otherLrc).filter((x) => normLine(x.text).length >= 2);
    if (!rows.length || !all) return 0;
    let hit = 0;
    for (const r of rows) if (all.indexOf(normLine(r.text)) >= 0) hit++;
    return hit / rows.length;
  }

  /* 酷狗自带歌词只有原文：去网易云 / QQ 找同一首的译文（异步，不挡歌词先出来）。
     两种贴法：
       a) 覆盖率够高、对方译文完整 → 直接用对方的「原文+译文」（两行对齐，显示最完整）
       b) 只是部分句子对得上 → 按文本把能对上的译文贴到本家歌词上
     查过的结果记在小本子上，同一首再播不再请求。 */
  const transMemo = new Map();
  function applyReplaced(track, base, merged) {
    if (!track || !base || !merged || merged === base) return false;
    if (JSON.stringify(track.lyricsRaw) === JSON.stringify(merged)) return false;
    track._lyricsBase = base;
    track.lyricsTrans = 'merged';
    track.lyricsRaw = merged;
    return true;
  }
  function timed(p, ms) {
    return Promise.race([
      Promise.resolve(p).catch(() => null),
      new Promise((r) => setTimeout(() => r(null), ms)),
    ]);
  }
  /** 去网易云 / QQ 找同一首的译文，贴到 track 上（不阻塞歌词显示）。
      查过记在 transMemo：成功结果整场生效；失败只冷却 60 秒 —— 以前失败会整场记成 null，
      网络抖一下这首到退出前都再也没有译文。 */
  const TRANS_COOLDOWN = 60 * 1000;
  function kickTranslationLookup(track) {
    if (!track || track.__transTrying || track.lyricsTrans) return;
    const base = track._lyricsBase || track.lyricsRaw || '';
    if (!base || /<tt[\s>]|xmlns[^>]*ttml|<ttm:/i.test(base)) return;
    const key = [normText(track.title), normText(track.artist), Math.round(Number(track.duration) || 0)].join('|');
    if (key === '||') return;
    const memo = transMemo.get(key);
    if (memo) {
      if (memo.result && memo.result.raw) {
        if (applyReplaced(track, memo.result.base || base, memo.result.raw)) MU.bus.emit('player:lyric', track);
        return;
      }
      if (Date.now() - (memo.at || 0) < TRANS_COOLDOWN) return;
    }
    track.__transTrying = true;
    const kw = [track.title, String(track.artist || '').split('/')[0]].filter(Boolean).join(' ');
    const myBase = base;
    (async () => {
      let result = null; // { base, raw }
      try {
        const cands = otherSources(track.sourceId).filter((s) => s.id === 'netease' || s.id === 'qq');
        if (!cands.length) return;
        // 两个源同时搜（各 8 秒）：别让第一个源超时把整件事拖到 10 秒开外
        const lists = await Promise.all(
          cands.map((s) => timed(api.sources.search(kw, s.id), 8000))
        );
        outer: for (let si = 0; si < cands.length; si++) {
          const list = lists[si];
          if (!Array.isArray(list) || !list.length) continue;
          const ranked = list
            .map((song) => ({ song, sc: matchScore(song, track) }))
            .filter((x) => x.sc > 0)
            .sort((a, b) => b.sc - a.sc)
            .slice(0, 5);
          for (const { song } of ranked) {
            try {
              const res = await timed(
                api.sources.lyric(cands[si].id, {
                  id: song.id, title: track.title, artist: track.artist, duration: track.duration, raw: song.raw,
                }),
                8000
              );
              const candT = res && typeof res === 'object' ? res.tlyric || '' : '';
              const candL = res && typeof res === 'object' ? res.lyric || '' : '';
              if (!candT || !candL) continue;
              const cover = lyricCoverage(candL, myBase);
              if (cover >= 0.6) {
                // 对方是同一首歌、且有完整双语：直接用它的双语歌词
                const full = mergeTransLrc(candL, candT);
                if (full && full !== candL) {
                  result = { base: candL, raw: full };
                  break outer;
                }
              }
              // 部分对得上：把能配上的译文贴到本家歌词上
              const partial = attachByText(myBase, transMapFromPair(candL, candT));
              if (partial) result = { base: myBase, raw: partial };
              if (result) break outer;
            } catch {}
          }
        }
      } catch {} finally {
        track.__transTrying = false;
        if (transMemo.size > 80) transMemo.clear();
        transMemo.set(key, { at: Date.now(), result });
      }
      if (!result || !result.raw) return;
      const nowBase = track._lyricsBase || track.lyricsRaw || '';
      if (nowBase && nowBase !== myBase) return; // 歌词已换（切歌/重取），这次弃用
      if (applyReplaced(track, result.base, result.raw)) MU.bus.emit('player:lyric', track);
    })();
  }

  function looksInstrumental(text) {
    const bare = String(text || '').replace(/^(\[[^\]]*\]\s*)+/, '').trim();
    if (!bare) return false;
    return (
      /^(纯音乐|请欣赏|此歌曲为没有填词的纯音乐|instrumental)/i.test(bare) ||
      /没有填词的纯音乐|纯音乐.*请欣赏/.test(bare)
    );
  }

  /** 本家没有歌词时去别的可用音源借一首：搜同名曲 → 取歌词 → 核时长/标题分足够高才用。
      QQ / 网易云的歌词库比酷狗全得多，很多「没收录」的歌都是在别家找到的。 */
  async function borrowLyric(track) {
    if (!track || !track.title || !api.sources || typeof api.sources.lyric !== 'function') return false;
    const others = otherSources(track.sourceId).filter((s) => s.id === 'netease' || s.id === 'qq');
    if (!others.length) return false;
    const kw = [track.title, String(track.artist || '').split(/[\/&、,]/)[0]].filter(Boolean).join(' ');
    if (!kw) return false;
    for (const s of others) {
      let list = [];
      try {
        list = await Promise.race([
          api.sources.search(kw, s.id).catch(() => []),
          new Promise((r) => setTimeout(() => r([]), 4500)),
        ]);
      } catch {
        list = [];
      }
      if (!Array.isArray(list) || !list.length) continue;
      const ranked = list
        .map((song) => ({ song, sc: matchScore(song, track) }))
        .filter((x) => x.sc > 30 && x.sc !== -Infinity)
        .sort((a, b) => b.sc - a.sc)
        .slice(0, 2);
      for (const { song } of ranked) {
        try {
          const res = await api.sources.lyric(s.id, {
            id: song.id,
            title: track.title,
            artist: track.artist,
            duration: track.duration,
            raw: song.raw,
          });
          const text = typeof res === 'string' ? res : res && res.lyric;
          if (!text) continue;
          if (looksInstrumental(text)) {
            track.instrumental = true;
            return false;
          }
          const tr = (res && typeof res === 'object' && (res.tlyric || res.trans)) || '';
          const merged = tr ? mergeTransLrc(text, tr) : text;
          if (!merged) continue;
          track._lyricsBase = text;
          track.lyricsRaw = merged;
          track.lyricsTrans = tr && merged !== text ? 'borrowed' : '';
          track.lyricsSource = 'borrowed:' + s.id;
          track.lyricBorrowed = s.id;
          return true;
        } catch {}
      }
    }
    return false;
  }

  async function fetchLyrics(track) {
    if (!track || track.__lyricFetching) return;
    track.__lyricFetching = true;
    let srcError = null;
    try {
      if (!track.language && track.raw && track.raw.language) track.language = track.raw.language;
      // 换源的曲目用换到的那家取歌词；普通曲目就用自己的音源
      const via = track._lyricVia || { sourceId: track.sourceId, id: track.id, raw: track.raw };
      // try to fetch lyric from the plugin
      try {
        const res2 = await api.sources.lyric(via.sourceId, {
          id: via.id,
          title: track.title,
          artist: track.artist,
          duration: track.duration,
          raw: via.raw,
        });
        // 宿主统一回 { lyric, tlyric, credits }；老插件回纯字符串也兼容
        const text = typeof res2 === 'string' ? res2 : res2 && res2.lyric;
        if (text) {
          if (looksInstrumental(text)) {
            track.instrumental = true;
          } else {
            /* 译文：网易云 / QQ 会给一份单独的 tlyric；以前这里只看 lyric 把译文扔了。
               存一份纯原文在 _lyricsBase，以后补到译文（酷狗）时从原文重新合。 */
            const tr = (res2 && typeof res2 === 'object' && res2.tlyric) || '';
            const merged = mergeTransLrc(text, tr);
            track._lyricsBase = text;
            track.lyricsRaw = merged;
            // 只有真贴上了译文才算"有翻译"（时间戳对不上、一行都没配上时不算）
            track.lyricsTrans = tr && merged !== text ? 'source' : '';
            track.lyricsSource = 'source';
            if (res2 && Array.isArray(res2.credits) && res2.credits.length) track.credits = res2.credits;
            // 搜索/歌单接口常缺语言字段，歌词那边知道得更准
            if (!track.language && res2 && res2.language) track.language = res2.language;
            // 有原文没译文：马上开查，不跟后面的流程串行
            if (!track.lyricsTrans) kickTranslationLookup(track);
          }
        }
      } catch (e) {
        srcError = e;
      }
      // 音源没有歌词：同步歌词库（LRCLIB）兜一道，拿到同步 LRC 就补上
      if (!track.lyricsRaw && !track.instrumental && MU.lyricNet) {
        try {
          await MU.lyricNet.enrich(track);
        } catch {}
      }
      // 还是空：去网易云 / QQ 借同一首的歌词
      if (!track.lyricsRaw && !track.instrumental) {
        try {
          await borrowLyric(track);
        } catch {}
      }
      if (track.lyricsRaw) {
        track.lyricFailed = false;
        track._lyricFetchedAt = Date.now();
      } else if (!track.instrumental) {
        track.lyricFailed = true;
      }
      // 没有随歌词带译文：去别家找（异步，查到再通知界面刷新一次）
      if (track.lyricsRaw && !track.lyricsTrans) kickTranslationLookup(track);
      if (srcError) track._lyricError = String((srcError && srcError.message) || srcError);
    } finally {
      track.__lyricFetching = false;
    }
  }

  /** 手动重找歌词：清掉上次的失败标记再走一遍完整链路（音源 → LRCLIB → 跨源借） */
  async function retryLyrics(track) {
    if (!track) return track;
    track.lyricFailed = false;
    track.lyricNetDone = false;
    track._lyricNetAt = 0;
    track.instrumental = false;
    track.__lyricFetching = false;
    if (MU.lyricNet && MU.lyricNet.clear) {
      // 只清这一首的缓存：fetchTrack 自己带 key，这里清全量也只会重查当前这首
      try { MU.lyricNet.clear(); } catch {}
    }
    try {
      await fetchLyrics(track);
    } catch {}
    return track;
  }

  /* 队列里已有 URL / 上次遗留的曲目：没歌词也没取过就补取一次（不阻塞出声）。
     播放器每次 load 都会调它，这样切歌、恢复上次队列也不会卡在「正在获取歌词…」。 */
  function ensureLyrics(track) {
    if (!track || !track.isRemote) return Promise.resolve(track);
    if (track.lyricsRaw || track.lyricFailed || track.__lyricFetching) return Promise.resolve(track);
    return fetchLyrics(track).then(
      () => MU.bus.emit('player:lyric', track),
      () => MU.bus.emit('player:lyric', track)
    );
  }

  async function resolve(track, opts) {
    if (!track || !track.isRemote) return track;
    if (track.url) {
      ensureLyrics(track);
      return track;
    }
    const o = opts || {};
    const origId = track.sourceId;
    const autoOn = autoSwapOn() && !o.noSwap;

    // 当前源还在冷却期，且有别的源可用：不再白等它一次，直接去换源
    if (autoOn && isCooling(origId) && otherSources(origId).length) {
      if (await trySwap(track, origId)) return track;
    }

    const quality = qualityOf(origId);
    let res = null;
    let err = null;
    try {
      res = await api.sources.url(origId, { id: track.id, title: track.title, raw: track.raw }, quality);
      if (!res || !res.ok) throw new Error((res && res.error) || '取流失败');
      // P8-5：HLS 只识别不播放，给一句说得清的错误，别让 <audio> 干等
      if (res.stream && res.stream.hls) {
        track.stream = res.stream;
        throw new Error('这个源返回的是 HLS 清单，手机端暂不支持');
      }
    } catch (e) {
      err = e;
    }

    if (err) {
      if (!isTrackScopedError(err && err.message)) markFail(origId);
      if (autoOn) {
        if (await trySwap(track, origId)) return track;
      }
      throw err;
    }

    markOk(origId);
    track.swapped = null;
    track._lyricVia = null;
    track.lyricFailed = false;
    applyStreamRes(track, res, !!o.quiet);
    /* 歌词不阻塞播放：音源歌词 + LRCLIB 兜底最坏要十几秒，之前 await 在这里，
       用户点歌后干等半天才出声，表现就是「点了播不了」。现在先拿流先出声，
       歌词回来后补一次 player:lyric 通知（不论成败都通知，界面好收掉等待态）。 */
    fetchLyrics(track).then(
      () => MU.bus.emit('player:lyric', track),
      () => MU.bus.emit('player:lyric', track)
    );
    return track;
  }

  async function play(song, contextList) {
    const track = song.__track || toTrack(song);
    MU.island.notify('正在取流…', 'download');
    try {
      await resolve(track);
    } catch (err) {
      const name = track.title || track.name || '这首歌';
      MU.island.notify(`《${name}》无法播放：${err.message}`, 'error');
      return;
    }
    const list = (contextList || [song]).map((s) => s.__track || toTrack(s));
    const i = list.findIndex((t) => t.id === track.id);
    MU.player.setQueue(list, i >= 0 ? i : 0);
    MU.player.load(track, true);
    MU.player.pushRecent(track);
  }

  /* 账号对象归一化：不同音源返回的字段名不一样（vip / isVip、userId / userid、
     avatar / avatarUrl / headpic），头像还常是 http:// 或 // 开头。
     界面只认一套：avatar 必为 https、vip 与 isVip 双写、userId 与 userid 双写。 */
  function normAvatar(u) {
    let s = String(u || '').trim();
    if (!s) return '';
    if (s.indexOf('//') === 0) s = 'https:' + s;
    else if (s.indexOf('http://') === 0) s = 'https://' + s.slice(7);
    return s;
  }

  function normalizeAccount(raw) {
    if (!raw || typeof raw !== 'object' || raw.error) return raw;
    const vip = !!(raw.vip != null ? raw.vip : raw.isVip);
    const level = Number(raw.vipLevel != null ? raw.vipLevel : raw.vip_type != null ? raw.vip_type : 0) || 0;
    const userId = String(raw.userId != null ? raw.userId : raw.userid != null ? raw.userid : '');
    const out = Object.assign({}, raw, {
      loggedIn: !!raw.loggedIn,
      supported: raw.supported !== false,
      nickname: raw.nickname || '',
      avatar: normAvatar(raw.avatar || raw.avatarUrl || raw.headpic || raw.headpicurl || raw.pic),
      vip,
      isVip: vip,
      vipLevel: level,
      userId,
      // 会员详情（酷狗真实查询返回）：到期时间 / SVIP / 红字提示
      vipExpire: raw.vipExpire || raw.vipEndTime || raw.vip_end_time || '',
      svip: !!raw.svip,
      svipLevel: Number(raw.svipLevel || 0) || 0,
      svipExpire: raw.svipExpire || raw.svipEndTime || raw.su_vip_end_time || '',
      vipLabel: raw.vipLabel || '',
    });
    out.userid = userId;
    return out;
  }

  /** 账号信息（头像/昵称/会员）。只问当前音源；未登录返回带 error 的对象或 null。 */
  async function account() {
    if (!available()) return null;
    if (!state.list.length) await init(true);
    const id = activeId();
    if (!id) return null;
    try {
      return normalizeAccount(await api.sources.account(id));
    } catch {
      return null;
    }
  }

  /* 登录态缓存：首页副标题和收纳页都要显示「当前音源 · 已登录/未登录」，
     不能每次渲染都打一遍接口。30 秒内复用，登录/登出/切源时主动作废。 */
  const loginCache = new Map();

  async function loginStatus(sourceId, opts) {
    if (!available()) return { loggedIn: false, supported: false };
    if (!state.list.length) await init(true);
    const sid = sourceId || activeId();
    if (!sid) return { loggedIn: false, supported: false };
    const hit = loginCache.get(sid);
    if (hit && !(opts && opts.force) && Date.now() - hit.at < 30000) return hit.data;
    try {
      const r = await api.sources.loginStatus(sid);
      const n = normalizeAccount(r || {}) || {};
      const data = {
        loggedIn: !!n.loggedIn,
        supported: n.supported !== false,
        nickname: n.nickname || '',
        avatar: n.avatar || '',
        vip: !!n.vip,
        isVip: !!n.vip,
        vipLevel: n.vipLevel || 0,
        userId: n.userId || '',
        vipExpire: n.vipExpire || '',
        svip: !!n.svip,
        svipLevel: n.svipLevel || 0,
        svipExpire: n.svipExpire || '',
        vipLabel: n.vipLabel || '',
      };
      loginCache.set(sid, { at: Date.now(), data });
      return data;
    } catch {
      return { loggedIn: false, supported: false };
    }
  }

  function forgetLogin(sourceId) {
    if (sourceId) loginCache.delete(String(sourceId));
    else loginCache.clear();
  }

  /** 当前音源的账号歌单（插件可选能力）。未登录时返回带 error 的项，由界面提示。 */
  async function playlists() {
    if (!available()) return [];
    if (!state.list.length) await init(true);
    const id = activeId();
    if (!id) return [];
    try {
      return await api.sources.playlists(id);
    } catch {
      return [];
    }
  }

  /* 首页在线板块的缓存。
     没有它的时候，每次从详情页返回首页都会重拉三个接口（榜单列表 / 榜单曲目 / 推荐歌单），
     1~2 秒里首页是空的 —— 用户感受到的「返回后卡一下」就是这个。
     5 分钟足够：榜单和歌单本来也不是秒级更新。 */
  const discCache = new Map();
  const discPending = new Map(); // sourceId -> 进行中的 Promise：首页卡与发现流共用一次请求
  const DISC_TTL = 5 * 60 * 1000;
  /* 首页快照（冷启动秒开）：
     以前 discCache 只在内存里，App 一被杀掉就没了 → 冷启动必须干等联网（实测骨架屏 3.9 秒）。
     现在每拿到一次首页数据就写一份到 localStorage，下次冷启动先拿旧的画出来（≤0.5 秒），
     同时后台去拉新的，回来再通知首页悄悄替换（stale-while-revalidate）。 */
  const DISC_SNAP_PREFIX = 'muonify.discSnap.v1:';
  const DISC_SNAP_TTL = 24 * 60 * 60 * 1000; // 超过一天的旧快照就不要了，免得看到去年今日
  function readDiscSnap(key) {
    try {
      const raw = localStorage.getItem(DISC_SNAP_PREFIX + key);
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (!o || !o.at || !o.data || o.data.ok === false) return null;
      if (Date.now() - o.at > DISC_SNAP_TTL) return null;
      return o;
    } catch {
      return null;
    }
  }
  function writeDiscSnap(key, data) {
    try {
      if (!data || data.ok === false) return;
      localStorage.setItem(DISC_SNAP_PREFIX + key, JSON.stringify({ at: Date.now(), data }));
    } catch {}
  }
  function clearDiscSnap(sourceId) {
    try {
      if (sourceId) localStorage.removeItem(DISC_SNAP_PREFIX + String(sourceId));
      else {
        const dead = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.indexOf(DISC_SNAP_PREFIX) === 0) dead.push(k);
        }
        dead.forEach((k) => localStorage.removeItem(k));
      }
    } catch {}
  }

  function refreshDiscovery(key, sid, stale) {
    if (discPending.has(key)) return discPending.get(key);
    const p = (async () => {
      try {
        const r = await api.sources.discovery(sid);
        const data = r || { ok: false, error: '没有返回内容' };
        if (data.ok !== false) {
          discCache.set(key, { at: Date.now(), data: data });
          writeDiscSnap(key, data);
          // 给的是旧快照：新数据回来了通知首页替换（内容没变就不打扰）
          if (stale && JSON.stringify(stale) !== JSON.stringify(data)) {
            MU.bus.emit('source:discovery', { sourceId: sid, data: data });
          }
        }
        return data;
      } catch (err) {
        // 拉失败时别把旧数据也丢了：有旧的就继续用
        if (stale) return stale;
        return { ok: false, error: String((err && err.message) || err) };
      } finally {
        if (discPending.get(key) === p) discPending.delete(key);
      }
    })();
    discPending.set(key, p);
    return p;
  }

  async function discovery(sourceId, opts) {
    if (!available()) return { ok: false, error: '需要桌面版' };
    if (!state.list.length) await init(true);
    const sid = sourceId || activeId() || null;
    const key = String(sid || '');
    const force = !!(opts && opts.force);
    let hit = discCache.get(key);
    // 内存里没有 → 翻上次存下的首页快照
    if (!hit) {
      const snap = readDiscSnap(key);
      if (snap) {
        hit = { at: snap.at, data: snap.data, stale: true };
        discCache.set(key, hit);
      }
    }
    const fresh = hit && !hit.stale && !force && Date.now() - hit.at < DISC_TTL;
    if (fresh) return hit.data;
    if (hit && !force) {
      // 先把旧内容交出去秒开；后台刷新完通过 source:discovery 通知界面
      refreshDiscovery(key, sid, hit.data).catch(() => {});
      return hit.data;
    }
    return refreshDiscovery(key, sid, null);
  }

  /** 换音源 / 登录后要能让首页立刻刷新，别被 5 分钟缓存和旧快照挡住 */
  function dropDiscoveryCache(sourceId) {
    if (sourceId) {
      discCache.delete(String(sourceId));
      discPending.delete(String(sourceId));
      clearDiscSnap(String(sourceId));
    } else {
      discCache.clear();
      clearDiscSnap();
    }
  }

  /** 当前源是否支持账号「我喜欢」：Audius 没有账号体系，界面隐藏心形 */
  function supportsLike(sourceId) {
    const id = String(sourceId || '');
    return !!id && id !== 'audius';
  }

  /** 歌单曲目一页：返回 { list, total, hasMore, page }（分页要靠 total 算 hasMore） */
  async function playlistTracks(sourceId, listId, page) {
    if (!available()) return { list: [], total: 0, hasMore: false, page: page || 1 };
    /* sourceId 可能来自历史导航参数，某些入口（返回栈、直达详情）会丢。
       丢了就退到当前音源 —— 否则宿主 call(undefined) 直接抛「音源未安装: undefined」，
       界面上只看到「读不到歌单」。 */
    const sid = sourceId || activeId() || null;
    const res = await api.sources.playlistTracks(sid, listId, page || 1);
    if (!res || !res.ok) throw new Error((res && res.error) || '读取歌单失败');
    const list = res.list || [];
    return {
      list,
      total: res.total != null ? Number(res.total) || 0 : list.length,
      hasMore: res.hasMore != null ? !!res.hasMore : false,
      page: res.page || page || 1,
    };
  }

  /* ---------------- 平台喜欢 ----------------
     在线歌曲的心形同步的是平台账号里的「我喜欢」，和本地收藏是两套东西：
     这里只管平台那一侧，缓存的 id 也只在本会话内有效，不写进 state。 */

  const likedCache = new Map(); // sourceId -> { ids:Set, loaded, loading, error, failedAt }

  function cacheOf(sourceId) {
    if (!likedCache.has(sourceId)) {
      likedCache.set(sourceId, { ids: new Set(), loaded: false, loading: null, error: '', failedAt: 0 });
    }
    return likedCache.get(sourceId);
  }

  /** 平台自己的 id：渲染层的 track.id 带 src: 前缀，插件认的是原始 id */
  function platformId(song) {
    if (!song) return '';
    if (song.raw && song.raw.id) return String(song.raw.id);
    const id = String(song.id || '');
    const m = /^src:[^:]+:([\s\S]+)$/.exec(id);
    return m ? m[1] : id;
  }

  function sourceNameOf(sourceId) {
    const s = (state.list || []).find((x) => x && x.id === sourceId);
    return s ? s.name || sourceId : sourceId;
  }

  function isLiked(song) {
    if (!song || !song.sourceId) return false;
    if (song.liked === true) return true;
    return cacheOf(song.sourceId).ids.has(platformId(song));
  }

  /** 拉一次该音源「已喜欢」的 id 集合。失败记下来，60 秒内不重试，免得每次渲染都打一次接口。 */
  async function ensureLikedIds(sourceId) {
    if (!available() || !sourceId) return false;
    const c = cacheOf(sourceId);
    if (c.loaded) return true;
    if (c.loading) return c.loading;
    if (c.failedAt && Date.now() - c.failedAt < 60000) return false;

    c.loading = (async () => {
      try {
        const r = await api.sources.likedIds(sourceId);
        if (r && r.ok) {
          c.ids = new Set((r.ids || []).map(String));
          c.loaded = true;
          c.error = '';
          MU.bus.emit('source:likedLoaded', { sourceId });
          return true;
        }
        c.error = (r && r.error) || '读取喜欢列表失败';
      } catch (err) {
        c.error = String((err && err.message) || err);
      } finally {
        c.failedAt = Date.now();
        c.loading = null;
      }
      return false;
    })();
    return c.loading;
  }

  /** 把喜欢状态写回平台。先动界面，失败再回滚：写接口要一两秒，心形不能卡着不动。 */
  async function likeSong(song, liked) {
    if (!available() || !song || !song.sourceId) return false;
    const id = platformId(song);
    if (!id) return false;
    const c = cacheOf(song.sourceId);
    const want = liked === undefined ? !c.ids.has(id) : !!liked;
    const had = c.ids.has(id);

    if (want) c.ids.add(id);
    else c.ids.delete(id);
    MU.bus.emit('source:like', { sourceId: song.sourceId, id, liked: want });

    try {
      const r = await api.sources.likeSong(song.sourceId, { id, raw: song.raw || song }, want);
      if (!r || !r.ok) throw new Error((r && r.error) || '同步失败');
      const final = !!r.liked;
      if (final) c.ids.add(id);
      else c.ids.delete(id);
      MU.bus.emit('source:like', { sourceId: song.sourceId, id, liked: final });
      const name = sourceNameOf(song.sourceId);
      MU.island.notify(final ? `已同步到${name}的「我喜欢」` : `已从${name}取消喜欢`, final ? 'like' : 'info');
      return final;
    } catch (err) {
      if (had) c.ids.add(id);
      else c.ids.delete(id);
      MU.bus.emit('source:like', { sourceId: song.sourceId, id, liked: had });
      MU.island.notify((err && err.message) || '同步喜欢失败', 'error');
      return had;
    }
  }

  /** 平台账号里的「我喜欢」：每个音源一段，没登录的那段带 error */
  async function likedSongs(sourceId, page) {
    if (!available()) return [];
    if (!state.list.length) await init(true);
    // 不给 sourceId 就是「当前音源的喜欢」，不是所有音源拼在一起
    const sid = sourceId || activeId() || null;
    const r = await api.sources.likedSongs(sid, page || 1);
    if (!r || !r.ok) throw new Error((r && r.error) || '读取失败');
    const groups = r.groups || [];
    for (const g of groups) {
      const c = cacheOf(g.sourceId);
      for (const s of g.list || []) {
        s.liked = true;
        c.ids.add(platformId(s));
      }
    }
    return groups;
  }

  /** 退出登录后清掉缓存，否则心形会停在上一个账号的状态 */
  function invalidateLiked(sourceId) {
    if (sourceId) likedCache.delete(sourceId);
    else likedCache.clear();
  }

  /* ---------------- 音质 ----------------
     每个音源能选的档位不一样（酷狗 无损/320/128，网易云还有 Hi-Res），
     所以档位由插件自己报，选择按音源分别记住，切歌时自动带上去。 */

  const qualityCache = new Map(); // sourceId -> [{id,label,note}]

  function qualityOf(sourceId) {
    const map = (MU.state && MU.state.qualityBySource) || {};
    return (sourceId && map[sourceId]) || '';
  }

  function setQuality(sourceId, id) {
    if (!sourceId || !id) return;
    MU.state.qualityBySource = Object.assign({}, MU.state.qualityBySource || {}, { [sourceId]: String(id) });
    if (MU.store && MU.store.save) MU.store.save();
    MU.bus.emit('source:quality', { sourceId, quality: String(id) });
  }

  async function qualities(sourceId) {
    if (!available() || !sourceId) return [];
    if (qualityCache.has(sourceId)) return qualityCache.get(sourceId);
    try {
      const r = await api.sources.qualities(sourceId);
      const list = (r && r.ok && r.list) || [];
      qualityCache.set(sourceId, list);
      return list;
    } catch {
      return [];
    }
  }

  /* ---------------- 封面兜底 ----------------
     平台偶尔整条不给封面（用户上传的单曲最多）。这里按需去各音源找一张
     歌名对得上、歌手有交集的，找到就写回在线快照（重启后还在）。
     并发压到 2，一屏几十个卡片也不会把接口打爆；找不到也记着，别反复问。 */
  const coverMemo = new Map();
  const COVER_MEMO_MAX = 300;
  const coverWait = new Map();
  const coverQueue = [];
  let coverBusy = 0;

  /** 记住一次封面兜底结果；超过上限淘汰最早的一条（Map 保持插入顺序） */
  function memoCover(id, url) {
    if (coverMemo.has(id)) coverMemo.delete(id);
    coverMemo.set(id, url);
    while (coverMemo.size > COVER_MEMO_MAX) {
      coverMemo.delete(coverMemo.keys().next().value);
    }
  }

  /* 酷狗给的图是 http://imge.kugou.com/…，WebView 按混合内容拦掉，
     表现是「有 url 但图永远加载失败」，然后 error 掉回占位块。
     图床都支持 TLS，统一升到 https 再交给界面。 */
  function httpsImg(u) {
    if (!u) return '';
    const s = String(u);
    return s.indexOf('http://') === 0 ? 'https://' + s.slice(7) : s;
  }

  function coverFor(track) {
    if (!track) return '';
    if (track.coverUrl) return httpsImg(track.coverUrl);
    /* 远端曲目的封面字段叫 cover（音源脚本给的直链）。
       这里以前只读 coverUrl 和 memo，于是榜单/歌单里明明有 cover 也一律走占位块。 */
    if (track.cover && /^https?:/i.test(track.cover)) return httpsImg(track.cover);
    return httpsImg(coverMemo.get(track.id) || '');
  }

  function ensureCover(track) {
    if (!track || !track.isRemote || !track.sourceId) return Promise.resolve('');
    const had = coverFor(track);
    if (had) return Promise.resolve(had);
    if (!available()) return Promise.resolve('');
    if (coverWait.has(track.id)) return coverWait.get(track.id);
    const p = new Promise((resolve) => {
      coverQueue.push({ track, resolve });
      pumpCover();
    });
    coverWait.set(track.id, p);
    return p;
  }

  function pumpCover() {
    while (coverBusy < 2 && coverQueue.length) {
      const job = coverQueue.shift();
      coverBusy += 1;
      Promise.resolve()
        .then(() =>
          api.sources.cover(job.track.sourceId, {
            id: job.track.id,
            title: job.track.title,
            artist: job.track.artist,
            /* raw 必须带上：宿主的 pic 动作只认 musicInfo.raw / musicInfo.cover，
               以前只传 id/title/artist，酷狗那边永远「这首歌没有封面」。
               带上 raw 后能直接命中榜单里的 Image；没带时走 hash 单张兜底。 */
            cover: job.track.cover || '',
            raw: job.track.raw || null,
          })
        )
        .then((res) => {
          const url = res && res.ok && res.url ? res.url : '';
          memoCover(job.track.id, url);
          if (url) {
            job.track.coverUrl = url;
            try {
              if (MU.library && MU.library.rememberRemote) MU.library.rememberRemote(job.track);
            } catch {}
            MU.bus.emit('cover:ready', { id: job.track.id, url });
          }
          job.resolve(url);
        })
        .catch(() => {
          memoCover(job.track.id, '');
          job.resolve('');
        })
        .finally(() => {
          coverBusy -= 1;
          coverWait.delete(job.track.id);
          pumpCover();
        });
    }
  }

  /** 批量补封面（可视区优先）：源端有 covers action 的（酷狗）一次最多 30 首，
     回来就写回 track.cover + memoCover；源端没有就静默跳过。 */
  async function batchCovers(sourceId, tracks) {
    if (!available() || !sourceId || !Array.isArray(tracks) || !tracks.length) return 0;
    const need = [];
    const seen = new Set();
    for (const t of tracks) {
      if (!t || !t.isRemote) continue;
      if (coverFor(t)) continue;
      const id = String((t.raw && (t.raw.hash || t.raw.FileHash)) || t.id || '').toLowerCase();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      need.push({ track: t, hash: id });
    }
    if (!need.length) return 0;
    let filled = 0;
    for (let i = 0; i < need.length; i += 30) {
      const chunk = need.slice(i, i + 30);
      let map = {};
      try {
        map = await api.sources.covers(sourceId, chunk.map((x) => x.hash));
      } catch {
        map = {};
      }
      for (const x of chunk) {
        const url = httpsImg((map && map[x.hash]) || '');
        if (!url) continue;
        x.track.cover = url;
        x.track.coverUrl = url;
        memoCover(x.track.id, url);
        filled += 1;
      }
    }
    return filled;
  }

  /** 搜索页热搜榜（当前音源）：[{keyword, reason}]，源不支持返回 [] */
  async function hot(sourceId) {
    if (!available()) return [];
    if (!state.list.length) await init(true);
    const sid = sourceId || activeId() || null;
    if (!sid) return [];
    try {
      const r = await api.sources.hot(sid);
      return Array.isArray(r) ? r : [];
    } catch {
      return [];
    }
  }

  /** 自建歌单封面兜底：源端用首曲封面补一张 */
  async function playlistCover(sourceId, listId) {
    if (!available() || !listId) return '';
    const sid = sourceId || activeId() || null;
    if (!sid) return '';
    try {
      const u = await api.sources.playlistCover(sid, listId);
      return httpsImg(String(u || ''));
    } catch {
      return '';
    }
  }

  async function openDir() {
    if (!available()) {
      MU.island.notify('音源插件需要桌面版', 'error');
      return;
    }
    // 桌面版是「打开一个目录」，手机版是「选一个 .js 文件」，提示由宿主按实际结果给
    const r = await api.sources.openDir();
    if (r) return;
    MU.island.notify('把 .js 或 .native.cjs 音源脚本放进这个目录', 'info');
  }

  window.addEventListener('DOMContentLoaded', () => {
    setTimeout(() => init(false), 800);
  });

  MU.sources = {
    state,
    init,
    search,
    resolve,
    ensureLyrics,
    ensureTranslation: kickTranslationLookup,
    retryLyrics,
    toTrack,
    play,
    openDir,
    available,
    account,
    playlists,
    discovery,
    dropDiscoveryCache,
    supportsLike,
    playlistTracks,
    activeId,
    activeSource,
    nameOf,
    setActive,
    adopt,
    // 平台喜欢
    likedSongs,
    likeSong,
    isLiked,
    ensureLikedIds,
    invalidateLiked,
    platformId,
    // 音质
    qualityOf,
    setQuality,
    qualities,
    // 登录态（副标题 / 收纳页头部用）
    loginStatus,
    forgetLogin,
    // 封面兜底
    coverFor,
    ensureCover,
    batchCovers,
    playlistCover,
    // 搜索页热搜榜
    hot,
    // 健康状态 / 换源（诊断与设置用）
    health: healthSnapshot,
    resetHealth,
  };
})();
