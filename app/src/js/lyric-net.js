/* ============================================================
   lyric-net.js — LRCLIB 在线歌词回源
   ------------------------------------------------------------
   本地/音源都没有同步歌词时，按 曲名 + 歌手 + 时长 去 lrclib.net 找一份。
   优先 syncedLyrics（带时间轴的 LRC），没有再用 plainLyrics。
   严格不覆盖已有的同步歌词（特别是音源返回的逐词 YRC/QRC）。
   接口：GET /api/get?artist_name=&track_name=&album_name=&duration=
         GET /api/search?track_name=&artist_name=
   文档：https://lrclib.net/docs  （公开、无需 key，请带可识别的请求来源）
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const BASE = 'https://lrclib.net/api';
  const TIMEOUT = 7000;
  const cache = new Map();   // key -> { at, val }（只存确定的命中）
  const neg = new Map();     // key -> at（短时间内不重复查同一个没结果的关键词）
  const NEG_TTL = 60 * 1000;
  const inflight = new Map();

  function qs(obj) {
    const p = new URLSearchParams();
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (v != null && v !== '') p.set(k, String(v));
    }
    return p.toString();
  }

  async function get(path, params) {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), TIMEOUT) : 0;
    try {
      const r = await fetch(`${BASE}${path}?${qs(params)}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: ctl ? ctl.signal : undefined,
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /* 搜索结果里挑最像的：时长差 8 秒内优先，其次歌手/曲名命中 */
  function pick(list, track) {
    if (!Array.isArray(list) || !list.length) return null;
    const dur = Number(track.duration) || 0;
    const artist = String(track.artist || '').toLowerCase();
    const title = String(track.title || '').toLowerCase();
    let best = null;
    let bestScore = -Infinity;
    for (const it of list) {
      let score = 0;
      if (it.syncedLyrics) score += 4;
      else if (it.plainLyrics) score += 1;
      else continue;
      if (it.instrumental) score -= 3;
      if (dur > 0 && it.duration) {
        const diff = Math.abs(it.duration - dur);
        if (diff <= 2) score += 5;
        else if (diff <= 5) score += 3;
        else if (diff <= 10) score += 1;
        else if (diff > 25) score -= 4;
      }
      const a = String(it.artistName || '').toLowerCase();
      if (artist && a && (a.includes(artist) || artist.includes(a))) score += 2;
      const t = String(it.trackName || '').toLowerCase();
      if (title && t && (t === title || t.includes(title) || title.includes(t))) score += 2;
      if (score > bestScore) {
        bestScore = score;
        best = it;
      }
    }
    return best;
  }

  function clean(s) {
    return String(s || '')
      .replace(/\s*[（(]\s*(feat\.?|ft\.?|with)[^)）]*[)）]\s*/gi, ' ')
      .replace(/\s*[-–—]\s*(live|remaster(ed)?|版|伴奏|instrumental|remix)\s*$/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * 查一首歌的歌词。返回 { raw, source, instrumental } 或 null。
   * 不写 track，调用方（enrich）决定要不要采用。
   */
  async function fetchTrack(track) {
    if (!track) return null;
    const title = clean(track.title || track.name || '');
    const artist = clean(track.artist || '');
    if (!title) return null;
    if (track.noNetLyrics) return null;
    const dur = Math.round(Number(track.duration) || 0);
    const key = [title.toLowerCase(), artist.toLowerCase(), dur].join('|');
    const hitCache = cache.get(key);
    if (hitCache) return hitCache.val;
    const negAt = neg.get(key);
    if (negAt && Date.now() - negAt < NEG_TTL) return null;
    if (inflight.has(key)) return inflight.get(key);

    const job = (async () => {
      let hit = null;
      // 1) 精确查：get 对 duration 偏差容忍 ±2s，失败再走搜索
      if (artist && dur > 0) {
        try {
          const r = await get('/get', {
            artist_name: artist,
            track_name: title,
            album_name: clean(track.album || ''),
            duration: dur,
          });
          if (r && (r.syncedLyrics || r.plainLyrics)) hit = r;
          else if (r && r.instrumental) hit = r;
        } catch (e) {
          /* 404 或超时：继续走搜索 */
        }
      }
      // 2) 搜索兜底：曲名 + 歌手，必要时去掉括号/feat 再搜一次
      if (!hit) {
        const tries = [
          { track_name: title, artist_name: artist },
          { q: artist ? `${title} ${artist}` : title },
        ];
        const bare = title.replace(/[（(].*?[)）]/g, '').trim();
        if (bare && bare !== title) tries.push({ track_name: bare, artist_name: artist });
        for (const params of tries) {
          try {
            const list = await get('/search', params);
            const best = pick(list, track);
            if (best) {
              hit = best;
              break;
            }
          } catch (e) {
            /* 下一组 */
          }
        }
      }
      if (!hit) return null;
      const raw = hit.syncedLyrics || hit.plainLyrics || '';
      if (!raw.trim()) return hit.instrumental ? { raw: '', source: 'lrclib', instrumental: true } : null;
      return {
        raw,
        source: hit.syncedLyrics ? 'lrclib' : 'lrclib-plain',
        instrumental: !!hit.instrumental,
      };
    })().finally(() => inflight.delete(key));

    inflight.set(key, job);
    let res = null;
    try {
      res = await job;
    } catch (e) {
      res = null;
    }
    // 命中才长缓存；空结果只记 60 秒的「负缓存」，网络抖动不会把一首歌永久拉黑
    if (res) cache.set(key, { at: Date.now(), val: res });
    else neg.set(key, Date.now());
    return res;
  }

  /**
   * 给一首歌补歌词：只有「当前没有同步歌词」时才写回 track。
   * @returns {Promise<boolean>} 是否写入了新歌词
   */
  async function enrich(track) {
    if (!track || !MU.lyricParser) return false;
    const cur = MU.lyricParser.parse(track.lyricsRaw || '');
    if (cur.synced) return false;
    if (track.lyricNetDone) return false;
    track.lyricNetDone = true;
    const got = await fetchTrack(track);
    if (!got) return false;
    if (got.instrumental && !got.raw) {
      track.instrumental = true;
      return false;
    }
    if (!got.raw) return false;
    // 异步期间别的路径可能已经把歌词塞进来了：已有同步歌词就不覆盖
    const now = MU.lyricParser.parse(track.lyricsRaw || '');
    if (now.synced) return false;
    track.lyricsRaw = got.raw;
    track.lyricsSource = got.source;
    // LRCLIB 只有原文：写入后马上触发译文补查（以前要等 fetchLyrics 走完才查，慢十几秒）
    if (MU.sources && MU.sources.ensureTranslation) MU.sources.ensureTranslation(track);
    return true;
  }

  MU.lyricNet = {
    fetchTrack,
    enrich,
    clear() {
      cache.clear();
      neg.clear();
    },
  };
})();
