/* ============================================================
   library.js — folder import, metadata hydration, track model
   Electron: fs scan via IPC | Web: File System Access / webkitdirectory
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;
  const api = window.muonium;

  const AUDIO_EXT = new Set(['.mp3', '.flac', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.wma', '.aiff', '.ape']);
  /* 1MB 覆盖 ID3 + FLAC comments + 多数 PICTURE 块。
     安卓桥接层会声明 headBytes 覆盖它：SAF 读一块的固定往返约 30ms，
     1MB 单首 164ms，三千首就是十几分钟，必须按平台收窄。 */
  const HEAD_BYTES = (api && api.headBytes) || 1024 * 1024;
  const TAIL_BYTES = 256;

  /* 元数据缓存：按「路径 + size + mtime」复用上次解析结果。
     缓存只是加速层：对不上就重新读标签，删掉缓存也能完整重建。 */
  const CACHE_VERSION = 1;
  const CACHE_SAVE_MS = 800;
  let metaCache = null;        // { version, entries: { [path]: entry } }
  let cacheLoaded = false;
  let cacheTimer = 0;
  const cacheStats = { hits: 0, misses: 0, saves: 0 };

  const lib = {
    tracks: [],
    byId: new Map(),
    scanning: false,
    scanned: 0,
    total: 0,
    webFiles: new Map(),   // path -> File (web mode only)
  };

  function trackIdForPath(p) {
    // stable short id from path string
    let h = 2166136261;
    for (let i = 0; i < p.length; i++) {
      h ^= p.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'tr' + (h >>> 0).toString(36) + '_' + U.baseName(p).length.toString(36);
  }

  function extOf(name) {
    const i = name.lastIndexOf('.');
    return i < 0 ? '' : name.slice(i).toLowerCase();
  }

  /** 兼容两种扫描结果：旧通道给字符串，新通道给 { path, size, mtime } */
  function normalizeScan(list) {
    return (Array.isArray(list) ? list : [])
      .map((x) => (typeof x === 'string' ? { path: x } : x))
      .filter((x) => x && typeof x.path === 'string' && x.path);
  }

  /** 优先用带 size/mtime 的新扫描；主进程还是旧版时自动回退 */
  async function scanLibrary(roots) {
    /* 媒体库权限只影响首次导入速度：有权限时一次 query 拿全库元数据，
       没有就逐个开文件读标签。被拒绝也照常往下走。 */
    if (api && api.ensureMediaPermission) {
      try { await api.ensureMediaPermission(); } catch {}
    }
    /* 本地媒体服务的端口要先就位：makeTrack 里 mediaUrl() 是同步调用 */
    if (api && api.mediaReady) {
      try { await api.mediaReady(); } catch {}
    }
    if (api && api.scanEntries) {
      try {
        return normalizeScan(await api.scanEntries(roots));
      } catch {}
    }
    return normalizeScan(await api.scan(roots));
  }

  /** 把扫描拿到的 size/mtime 挂到 track 上，供元数据缓存比对 */
  function attachScan(track, entry) {
    if (!track || !entry) return track;
    const size = Number(entry.size);
    const mtime = Number(entry.mtime);
    if (Number.isFinite(size) && Number.isFinite(mtime)) track._meta = { size, mtime };
    /* 媒体库已收录的条目直接带着标题/歌手/时长回来，不必再开文件 */
    if (entry.title || entry.artist || entry.duration) track._media = entry;
    return track;
  }

  function makeTrack(path, name, file) {
    const ext = extOf(name);
    const stem = name.slice(0, name.length - ext.length);
    const guess = MU.lyricParser.guessFromName(stem);
    const track = {
      id: trackIdForPath(path),
      path,
      name,
      ext,
      title: guess.title || stem,
      artist: guess.artist || '',
      album: '',
      albumArtist: '',
      trackNo: '',
      year: '',
      genre: '',
      cover: null,
      lyricsRaw: '',
      lyricsSource: '',
      duration: 0,
      url: '',
      file: null,
      parsed: false,
    };
    if (file) {
      track.file = file;
      try {
        track.url = URL.createObjectURL(file);
      } catch {}
    } else if (api && api.mediaUrl) {
      track.url = api.mediaUrl(path);
    }
    return track;
  }

  async function readHead(track) {
    try {
      if (api && api.readRange) {
        const buf = await api.readRange(track.path, 0, HEAD_BYTES);
        let tail = null;
        if (api.stat) {
          const st = await api.stat(track.path);
          if (st && st.size > HEAD_BYTES) {
            tail = await api.readRange(track.path, Math.max(0, st.size - TAIL_BYTES), TAIL_BYTES);
          }
        }
        return { head: buf, tail };
      }
      if (track.file) {
        const head = await track.file.slice(0, HEAD_BYTES).arrayBuffer();
        const tail = await track.file.slice(Math.max(0, track.file.size - TAIL_BYTES)).arrayBuffer();
        return { head, tail };
      }
    } catch (err) {
      console.warn('[library] read failed', track.path, err);
    }
    return { head: new ArrayBuffer(0), tail: null };
  }

  async function readLrc(track) {
    /* 安卓端一次调用试完三个候选（.lrc/.LRC/.txt），
       否则每首三次 bridge 往返，三千首就是九千次排队。 */
    if (api && api.readLrc) {
      try {
        const r = await api.readLrc(track.path);
        if (r && r.text && r.text.trim()) {
          track.lyricsRaw = r.text;
          track.lyricsSource = 'lrc';
        }
      } catch {}
      return;
    }

    const sep = track.path.includes('\\') ? '\\' : '/';
    const base = track.path.slice(0, track.path.lastIndexOf(sep) + 1);
    const stem = track.name.slice(0, track.name.length - track.ext.length);
    const candidates = [base + stem + '.lrc', base + stem + '.LRC', base + stem + '.txt'];

    if (api && api.readText) {
      for (const c of candidates) {
        try {
          const text = await api.readText(c);
          if (text && text.trim()) {
            track.lyricsRaw = text;
            track.lyricsSource = 'lrc';
            return;
          }
        } catch {}
      }
    }
  }

  /* ---------------- metadata cache ---------------- */

  async function loadMetaCache() {
    if (cacheLoaded) return metaCache;
    cacheLoaded = true;
    metaCache = { version: CACHE_VERSION, entries: {} };
    if (!api || !api.loadLibraryCache) return metaCache;
    try {
      const raw = await api.loadLibraryCache();
      if (raw && Number(raw.version) === CACHE_VERSION && raw.entries && typeof raw.entries === 'object') {
        metaCache.entries = raw.entries;
      }
    } catch {}
    return metaCache;
  }

  /** 缓存命中：size + mtime 都对得上才采用；侧车歌词不缓存，稍后重新读 */
  function applyCacheEntry(track, entry) {
    const meta = track && track._meta;
    if (!entry || !meta) return false;
    if (Number(entry.size) !== Number(meta.size) || Number(entry.mtime) !== Number(meta.mtime)) return false;
    const str = (v) => (typeof v === 'string' ? v : '');
    if (str(entry.title)) track.title = entry.title;
    track.artist = str(entry.artist);
    track.album = str(entry.album);
    track.albumArtist = str(entry.albumArtist);
    track.trackNo = entry.trackNo || '';
    track.year = entry.year || '';
    track.genre = str(entry.genre);
    track.duration = Number(entry.duration) || 0;
    track.coverPath = str(entry.coverPath);
    if (entry.albumId) track.albumId = entry.albumId;   // 保持字符串：long 转 Number 会丢精度
    track.cover = null;
    const embedded = entry.lyricsSource === 'embedded';
    track.lyricsRaw = embedded ? str(entry.lyricsRaw) : '';
    track.lyricsSource = embedded ? 'embedded' : '';
    track.parsed = true;
    return true;
  }

  /** 原生标签结果落到 track 上（只填空缺，不覆盖媒体库已给的值） */
  function applyNativeTags(track, t) {
    if (t.title && !track.title) track.title = t.title;
    if (t.artist && !track.artist) track.artist = t.artist;
    if (t.album && !track.album) track.album = t.album;
    if (t.albumArtist && !track.albumArtist) track.albumArtist = t.albumArtist;
    if (t.track && !track.trackNo) track.trackNo = t.track;
    if (t.year && !track.year) track.year = t.year;
    if (t.genre && !track.genre) track.genre = t.genre;
    if (Number(t.duration) > 0) track.duration = Number(t.duration);
    if (t.coverPath) {
      track.coverPath = t.coverPath;
      track.cover = null;
    }
    if (t.lyrics) {
      track.lyricsRaw = t.lyrics;
      track.lyricsSource = 'embedded';
    }
  }

  /** 媒体库给的元数据直接落到 track 上（字段与缓存条目同构） */
  function applyMediaMeta(track, m) {
    if (m.title) track.title = m.title;
    track.artist = m.artist || '';
    track.album = m.album || '';
    track.albumArtist = m.albumArtist || '';
    track.trackNo = m.track || '';
    track.year = m.year || '';
    track.genre = m.genre || '';
    track.duration = Number(m.duration) || 0;
    if (m.albumId) track.albumId = m.albumId;
  }

  /** 解析完成后写一条缓存；封面另外落盘，缓存里只留路径 */
  async function cacheTrack(track) {
    const meta = track && track._meta;
    if (!meta || !metaCache) return;
    const entry = {
      size: meta.size,
      mtime: meta.mtime,
      title: track.title || '',
      artist: track.artist || '',
      album: track.album || '',
      albumArtist: track.albumArtist || '',
      trackNo: track.trackNo || '',
      year: track.year || '',
      genre: track.genre || '',
      duration: Number(track.duration) || 0,
      lyricsSource: track.lyricsSource === 'embedded' ? 'embedded' : '',
      lyricsRaw: track.lyricsSource === 'embedded' ? track.lyricsRaw || '' : '',
      coverPath: track.coverPath || '',
      coverName: '',
      albumId: track.albumId || 0,
    };
    if (!entry.coverPath && track.cover && track.cover.data && api && api.saveLibraryCover) {
      try {
        const r = await api.saveLibraryCover(track.path, track.cover.mime || 'image/jpeg', track.cover.data);
        if (r && r.ok && r.path) {
          entry.coverPath = r.path;
          entry.coverName = r.name || '';
          track.coverPath = r.path;
        }
      } catch {}
    } else if (entry.coverPath) {
      const i = Math.max(entry.coverPath.lastIndexOf('\\'), entry.coverPath.lastIndexOf('/'));
      entry.coverName = i >= 0 ? entry.coverPath.slice(i + 1) : entry.coverPath;
    }
    metaCache.entries[track.path] = entry;
    scheduleCacheSave();
  }

  function scheduleCacheSave() {
    // 并发 hydrate 时只保留一个计时器：第一次排上就够，hydrateAll 结束还会再存一次
    if (!api || !api.saveLibraryCache || !metaCache || cacheTimer) return;
    cacheTimer = setTimeout(() => {
      cacheTimer = 0;
      saveMetaCache();
    }, CACHE_SAVE_MS);
  }

  /** 只保留当前库里的条目；文件删掉后对应缓存和封面文件一起消失 */
  async function saveMetaCache() {
    if (!metaCache || !api || !api.saveLibraryCache) return;
    clearTimeout(cacheTimer);
    cacheTimer = 0;
    const entries = {};
    for (const t of lib.tracks) {
      if (!t || t.isDemo || t.file || !t.path || !t._meta) continue;
      const e = metaCache.entries[t.path];
      if (e) entries[t.path] = e;
    }
    metaCache.entries = entries;
    try {
      const r = await api.saveLibraryCache({ version: CACHE_VERSION, entries });
      if (r && r.ok) cacheStats.saves++;
    } catch {}
    if (api.pruneLibraryCovers) {
      const keep = Object.values(entries)
        .map((e) => e.coverName)
        .filter(Boolean);
      api.pruneLibraryCovers(keep).catch(() => {});
    }
  }

  /** 按需补「详情」：内嵌歌词 + 内嵌封面。
   *
   * MediaStore 命中路径只拿标题/歌手/时长这些轻量字段 —— 那是首次导入能到秒级的原因。
   * 但 MediaStore 里没有内嵌歌词（USLT）和内嵌封面（APIC），而且它给的专辑封面
   * 对部分文件查不到。所以不在导入时读，等真正要看（打开歌词页）时补一次。
   * 结果会写进元数据缓存，下次直接命中。 */
  async function ensureDetail(track) {
    if (!track || track._detailDone) return track;
    track._detailDone = true;
    if (!track._media || !api || !api.readTags) return track;
    // 已有内嵌歌词或封面路径就不用再开文件
    if (track.lyricsRaw && track.coverPath) return track;
    try {
      const t = await api.readTags(track.path);
      if (t) {
        applyNativeTags(track, t);
        await readLrc(track);
        await cacheTrack(track);
      }
    } catch {}
    return track;
  }

  async function hydrate(track) {
    const entry = metaCache && metaCache.entries ? metaCache.entries[track.path] : null;
    if (applyCacheEntry(track, entry)) {
      cacheStats.hits++;
      /* 侧车歌词不进缓存：重新读一次，.lrc 改了能立即生效；
         内嵌歌词随音频文件 mtime 失效，命中时可以放心复用。 */
      await readLrc(track);
      track.parsed = true;
      return;
    }
    cacheStats.misses++;

    /* 媒体库已经收录：元数据随扫描一起返回，一次文件都不用开。
       这是三千首规模下把首次导入压到秒级的关键路径。 */
    if (track._media) {
      applyMediaMeta(track, track._media);
      /* MediaStore 对解不了码或刚收录的文件给不出时长（DURATION=0），
         这时补一次原生解析拿时长和内嵌封面，否则列表上是一排「—」 */
      if (!track.duration && api && api.readTags) {
        const t = await api.readTags(track.path);
        if (t) applyNativeTags(track, t);
      }
      await readLrc(track);
      track.parsed = true;
      await cacheTrack(track);
      return;
    }

    /* 安卓再走原生解析：SAF 每读一块都有固定往返成本，把 1MB 字节搬到 JS
       里解析在三千首规模下是十几分钟的量级。原生只回传字段和封面路径。 */
    if (api && api.readTags) {
      const t = await api.readTags(track.path);
      if (t) {
        if (t.title) track.title = t.title;
        track.artist = t.artist || '';
        track.album = t.album || '';
        track.albumArtist = t.albumArtist || '';
        track.trackNo = t.track || '';
        track.year = t.year || '';
        track.genre = t.genre || '';
        track.duration = Number(t.duration) || 0;
        if (t.coverPath) {
          track.coverPath = t.coverPath;
          track.cover = null;
        }
        if (t.lyrics) {
          track.lyricsRaw = t.lyrics;
          track.lyricsSource = 'embedded';
        }
        await readLrc(track);
        track.parsed = true;
        await cacheTrack(track);
        return;
      }
    }

    const { head, tail } = await readHead(track);
    if (head && head.byteLength > 0) {
      const tags = MU.tags.parse(head, track.ext, tail);
      if (tags.title) track.title = tags.title;
      if (tags.artist) track.artist = tags.artist;
      if (tags.album) track.album = tags.album;
      if (tags.albumArtist) track.albumArtist = tags.albumArtist;
      if (tags.track) track.trackNo = tags.track;
      if (tags.year) track.year = tags.year;
      if (tags.genre) track.genre = tags.genre;
      if (tags.cover) track.cover = { mime: tags.cover.mime, data: tags.cover.data };
      if (tags.lyrics) {
        track.lyricsRaw = tags.lyrics;
        track.lyricsSource = 'embedded';
      }
    }
    // sidecar .lrc wins over embedded
    await readLrc(track);
    track.parsed = true;
    await cacheTrack(track);
  }

  /** bounded-concurrency hydration so the UI stays responsive */
  async function hydrateAll(tracks, onProgress) {
    await loadMetaCache();
    const CONCURRENCY = 6;
    let cursor = 0;
    let done = 0;
    const total = tracks.length;
    let lastTick = 0;

    async function worker() {
      while (cursor < total) {
        const i = cursor++;
        const t = tracks[i];
        try {
          await hydrate(t);
        } catch {}
        done++;
        const now = performance.now();
        if (now - lastTick > 120 || done === total) {
          lastTick = now;
          if (onProgress) onProgress(done, total, t);
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, worker));
    await saveMetaCache();
  }

  /* ---------------- Electron path ---------------- */
  async function addFolderElectron() {
    const dir = await api.pickFolder();
    if (!dir) return { added: 0 };
    return importPaths([dir]);
  }

  async function importPaths(dirs) {
    if (!api || !api.scan) return { added: 0 };
    lib.scanning = true;
    MU.bus.emit('library:scanstart', {});
    const files = await scanLibrary(dirs);
    const known = new Set(lib.tracks.map((t) => t.path));
    const fresh = files.filter((f) => !known.has(f.path) && AUDIO_EXT.has(extOf(f.path)));
    const newTracks = fresh.map((f) => attachScan(makeTrack(f.path, U.baseName(f.path)), f));
    lib.tracks = lib.tracks.concat(newTracks);
    for (const t of newTracks) lib.byId.set(t.id, t);

    // record folder entries
    for (const d of dirs) {
      if (!MU.state.folders.some((f) => f.path === d)) {
        MU.state.folders.push({ id: U.uid('fd'), path: d, name: U.baseName(d) || d, count: files.filter((x) => U.dirName(x.path) === d).length });
      }
    }
    MU.store.save();

    MU.bus.emit('library:changed', lib.tracks);
    await hydrateAll(newTracks, (done, total) => {
      MU.bus.emit('library:progress', { done, total });
      MU.bus.emit('library:hydrated', { track: newTracks[done - 1], done, total });
    });
    lib.scanning = false;
    MU.bus.emit('library:scanend', { added: newTracks.length });
    return { added: newTracks.length };
  }

  async function restore() {
    const folders = MU.state.folders || [];
    if (!folders.length || !api || !api.scan) return;
    const paths = folders.map((f) => f.path).filter(Boolean);
    if (!paths.length) return;
    lib.scanning = true;
    MU.bus.emit('library:scanstart', {});
    const files = await scanLibrary(paths);
    const tracks = files
      .filter((f) => AUDIO_EXT.has(extOf(f.path)))
      .map((f) => attachScan(makeTrack(f.path, U.baseName(f.path)), f));
    lib.tracks = tracks;
    lib.byId = new Map(tracks.map((t) => [t.id, t]));
    MU.bus.emit('library:changed', lib.tracks);
    await hydrateAll(tracks, (done, total) => {
      MU.bus.emit('library:progress', { done, total });
      if (done % 12 === 0 || done === total) MU.bus.emit('library:hydrated', { track: tracks[done - 1], done, total });
    });
    lib.scanning = false;
    MU.bus.emit('library:scanend', { added: tracks.length });
  }

  /* ---------------- Web / drag & drop path ---------------- */
  function walkEntry(entry, out, depth) {
    return new Promise((resolve) => {
      if (!entry || depth > 8) return resolve();
      if (entry.isFile) {
        entry.file(
          (file) => {
            const ext = extOf(file.name);
            if (AUDIO_EXT.has(ext)) out.push({ file, path: entry.fullPath || file.name });
            resolve();
          },
          () => resolve()
        );
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const all = [];
        const readBatch = () => {
          reader.readEntries(async (entries) => {
            if (!entries.length) {
              for (const e of all) await walkEntry(e, out, depth + 1);
              return resolve();
            }
            all.push(...entries);
            readBatch();
          }, () => resolve());
        };
        readBatch();
      } else resolve();
    });
  }

  async function importDropped(items) {
    const collected = [];
    const entries = [];
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const entry = item.webkitGetAsEntry && item.webkitGetAsEntry();
      if (entry) entries.push(entry);
      else {
        const f = item.getAsFile();
        if (f && AUDIO_EXT.has(extOf(f.name))) collected.push({ file: f, path: f.name });
      }
    }
    for (const e of entries) await walkEntry(e, collected, 0);
    if (!collected.length) return { added: 0 };

    lib.scanning = true;
    MU.bus.emit('library:scanstart', {});
    const known = new Set(lib.tracks.map((t) => t.path));
    const fresh = collected.filter((c) => !known.has(c.path));
    const newTracks = fresh.map((c) => makeTrack(c.path, c.file.name, c.file));
    newTracks.forEach((t, i) => {
      t.file = fresh[i].file;
      lib.webFiles.set(t.path, fresh[i].file);
    });
    lib.tracks = lib.tracks.concat(newTracks);
    for (const t of newTracks) lib.byId.set(t.id, t);
    MU.bus.emit('library:changed', lib.tracks);
    await hydrateAll(newTracks, (done, total) => {
      MU.bus.emit('library:progress', { done, total });
      MU.bus.emit('library:hydrated', { track: newTracks[done - 1], done, total });
    });
    lib.scanning = false;
    MU.bus.emit('library:scanend', { added: newTracks.length });
    return { added: newTracks.length };
  }

  async function importFromInput(fileList) {
    const files = Array.from(fileList || []);
    const collected = files
      .filter((f) => AUDIO_EXT.has(extOf(f.name)))
      .map((f) => ({ file: f, path: f.webkitRelativePath || f.name }));
    if (!collected.length) return { added: 0 };
    const known = new Set(lib.tracks.map((t) => t.path));
    const fresh = collected.filter((c) => !known.has(c.path));
    const newTracks = fresh.map((c) => makeTrack(c.path, c.file.name, c.file));
    lib.tracks = lib.tracks.concat(newTracks);
    for (const t of newTracks) lib.byId.set(t.id, t);
    MU.bus.emit('library:changed', lib.tracks);
    await hydrateAll(newTracks, (done, total) => {
      MU.bus.emit('library:progress', { done, total });
      MU.bus.emit('library:hydrated', { track: newTracks[done - 1], done, total });
    });
    MU.bus.emit('library:scanend', { added: newTracks.length });
    return { added: newTracks.length };
  }

  /* ---------------- demo tracks ---------------- */
  function loadDemo() {
    if (!MU.demoTracks || !MU.demoTracks.length) return 0;
    const known = new Set(lib.tracks.map((t) => t.path));
    const added = [];
    MU.demoTracks.forEach((d) => {
      const path = 'demo/' + d.file;
      if (known.has(path)) return;
      const t = makeTrack(path, d.file);
      t.url = 'demo/' + encodeURIComponent(d.file);
      t.title = d.title;
      t.artist = d.artist;
      t.album = d.album;
      t.duration = d.duration;
      t.lyricsRaw = d.lrc;
      t.lyricsSource = 'demo';
      t.parsed = true;
      t.isDemo = true;
      added.push(t);
    });
    lib.tracks = lib.tracks.concat(added);
    for (const t of added) lib.byId.set(t.id, t);
    if (added.length) MU.bus.emit('library:changed', lib.tracks);
    return added.length;
  }

  /* ---------------- queries ---------------- */
  function sortedTracks() {
    return lib.tracks.slice().sort((a, b) => {
      const ca = (a.artist || '').toLowerCase();
      const cb = (b.artist || '').toLowerCase();
      if (ca !== cb) return ca < cb ? -1 : 1;
      const aa = (a.album || '').toLowerCase();
      const ab = (b.album || '').toLowerCase();
      if (aa !== ab) return aa < ab ? -1 : 1;
      const ta = parseInt(a.trackNo, 10) || 0;
      const tb = parseInt(b.trackNo, 10) || 0;
      if (ta !== tb) return ta - tb;
      return (a.title || '').localeCompare(b.title || '', 'zh');
    });
  }

  function albums() {
    const map = new Map();
    for (const t of lib.tracks) {
      const key = (t.album || '未知专辑') + '\u0000' + (t.albumArtist || t.artist || '未知歌手');
      if (!map.has(key)) {
        map.set(key, {
          id: key,
          title: t.album || '未知专辑',
          artist: t.albumArtist || t.artist || '未知歌手',
          cover: t.cover,
          coverPath: t.coverPath || '',
          tracks: [],
          year: t.year,
        });
      }
      const album = map.get(key);
      if (!album.cover && t.cover) album.cover = t.cover;
      if (!album.coverPath && t.coverPath) album.coverPath = t.coverPath;
      album.tracks.push(t);
    }
    return Array.from(map.values()).sort((a, b) => a.title.localeCompare(b.title, 'zh'));
  }

  function artists() {
    const map = new Map();
    for (const t of lib.tracks) {
      const name = t.artist || '未知歌手';
      if (!map.has(name)) map.set(name, { name, tracks: [], cover: t.cover, coverPath: t.coverPath || '' });
      const artist = map.get(name);
      if (!artist.cover && t.cover) artist.cover = t.cover;
      if (!artist.coverPath && t.coverPath) artist.coverPath = t.coverPath;
      artist.tracks.push(t);
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  }

  function search(q) {
    const needle = (q || '').trim().toLowerCase();
    if (!needle) return [];
    return lib.tracks
      .map((t) => {
        const hay = [t.title, t.artist, t.album, t.name].join(' ').toLowerCase();
        if (!hay.includes(needle)) return null;
        let score = 0;
        if ((t.title || '').toLowerCase().startsWith(needle)) score += 100;
        if ((t.title || '').toLowerCase().includes(needle)) score += 40;
        if ((t.artist || '').toLowerCase().includes(needle)) score += 20;
        if ((t.album || '').toLowerCase().includes(needle)) score += 8;
        return { t, score };
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score)
      .slice(0, 300)
      .map((x) => x.t);
  }

  /* ---------------- remote snapshots ----------------
     最近播放 / 我喜欢的只存 id，本地曲库能查到就查到。在线歌曲播完、点了心形，
     那个 id 在 lib.byId 里根本没有，就被静默丢掉了。这里给在线曲目留一份精简
     快照（够取流、够显示封面就行），两个列表才对本地和在线一视同仁。 */
  const REMOTE_LIMIT = 400;

  /** 丢掉快照里的大字段，只留取流和展示需要的标量 */
  function slimRaw(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const k of Object.keys(raw)) {
      const v = raw[k];
      if (v == null) continue;
      if (typeof v === 'string') {
        if (v.length <= 300) out[k] = v;
      } else if (typeof v === 'number' || typeof v === 'boolean') {
        out[k] = v;
      }
    }
    return out;
  }

  function snapshotRemote(track) {
    if (!track || !track.isRemote || !track.id) return;
    if (!MU.state.remoteTracks || typeof MU.state.remoteTracks !== 'object') MU.state.remoteTracks = {};
    MU.state.remoteTracks[track.id] = {
      id: track.id,
      sourceId: track.sourceId || '',
      title: track.title || track.name || '',
      artist: track.artist || '',
      album: track.album || '',
      duration: track.duration || 0,
      coverUrl: track.coverUrl || '',
      language: track.language || '',
      raw: slimRaw(track.raw),
      savedAt: Date.now(),
    };
  }

  function rememberRemote(track) {
    if (!track || !track.isRemote || !track.id) return;
    snapshotRemote(track);
    pruneRemote();
  }

  /** 整批入队时先存快照：没播放过的歌没有快照，重启后队列会缩水 */
  function rememberRemotes(tracks) {
    if (!Array.isArray(tracks)) return;
    for (const t of tracks) snapshotRemote(t);
    pruneRemote();
  }

  function reviveRemote(snap) {
    return {
      id: snap.id,
      path: snap.id,
      name: snap.title,
      ext: '.mp3',
      title: snap.title,
      artist: snap.artist,
      album: snap.album,
      duration: snap.duration || 0,
      cover: null,
      coverUrl: snap.coverUrl || '',
      language: snap.language || '',
      lyricsRaw: '',
      isRemote: true,
      sourceId: snap.sourceId,
      raw: snap.raw || {},
      parsed: true,
      url: '',
    };
  }

  /** 本地优先，其次是在线快照 —— 重启后还能找回在线歌曲 */
  function findTrack(id) {
    if (!id) return null;
    const local = lib.byId.get(id);
    if (local) return local;
    const snap = MU.state.remoteTracks && MU.state.remoteTracks[id];
    return snap ? reviveRemote(snap) : null;
  }

  /** 快照上限：只淘汰既不在喜欢也不在最近播放里的旧条目 */
  function pruneRemote() {
    const map = MU.state.remoteTracks;
    if (!map) return;
    const keys = Object.keys(map);
    if (keys.length <= REMOTE_LIMIT) return;
    const keep = new Set([...(MU.state.liked || []), ...(MU.state.recent || [])]);
    const drop = keys
      .filter((id) => !keep.has(id))
      .sort((a, b) => (map[a].savedAt || 0) - (map[b].savedAt || 0));
    for (const id of drop.slice(0, keys.length - REMOTE_LIMIT)) delete map[id];
  }

  function likedTracks() {
    const out = [];
    // 按 liked 自己的顺序走：后喜欢的排前面，和界面上「已加入」的语感一致
    for (const id of MU.state.liked || []) {
      const t = findTrack(id);
      if (t) out.push(t);
    }
    return out;
  }

  function recentTracks() {
    const out = [];
    for (const id of MU.state.recent || []) {
      const t = findTrack(id);
      if (t) out.push(t);
    }
    return out;
  }

  function isLiked(id) {
    return (MU.state.liked || []).includes(id);
  }

  /**
   * 旧版本只往 recent / liked 里塞 id，没存快照。这些 id 本地库查不到，
   * 在列表里占着位置却显示不出来（「最近播放只有一条」就是这么来的）。
   * 只清「src: 开头且没有快照」的，不会误伤任何本地曲目。
   */
  function dropOrphanRemote() {
    const map = MU.state.remoteTracks || {};
    const orphan = (id) => typeof id === 'string' && id.startsWith('src:') && !map[id];
    let dropped = 0;
    const keep = (id) => {
      if (orphan(id)) {
        dropped++;
        return false;
      }
      return true;
    };
    MU.state.recent = (MU.state.recent || []).filter(keep);
    MU.state.liked = (MU.state.liked || []).filter(keep);
    if (dropped) MU.store.save();
    return dropped;
  }

  function toggleLike(idOrTrack, maybeTrack) {
    // 兼容 toggleLike(id) 与 toggleLike(track)：只有拿到 track 对象才能存快照
    const track = maybeTrack || (idOrTrack && typeof idOrTrack === 'object' ? idOrTrack : null);
    const id = track ? track.id : idOrTrack;
    if (!id) return false;
    const list = MU.state.liked || [];
    const i = list.indexOf(id);
    if (i >= 0) {
      list.splice(i, 1);
      MU.island.notify('已取消喜欢', 'info');
      // 不在最近播放里的在线快照，取消喜欢后就没用了
      const map = MU.state.remoteTracks;
      if (map && map[id] && !(MU.state.recent || []).includes(id)) delete map[id];
    } else {
      list.unshift(id);
      if (track) rememberRemote(track);
      MU.island.notify('已加入我喜欢的音乐', 'like');
    }
    MU.state.liked = list;
    MU.store.save();
    MU.bus.emit('library:like', { id, liked: i < 0 });
    return i < 0;
  }

  function removeFolder(folderPath) {
    MU.state.folders = (MU.state.folders || []).filter((f) => f.path !== folderPath);
    MU.store.save();
    lib.tracks = lib.tracks.filter((t) => !t.path.startsWith(folderPath + (folderPath.includes('\\') ? '\\' : '/')));
    lib.byId = new Map(lib.tracks.map((t) => [t.id, t]));
    MU.bus.emit('library:changed', lib.tracks);
  }

  MU.library = {
    lib,
    addFolderElectron,
    importPaths,
    importDropped,
    importFromInput,
    restore,
    loadDemo,
    sortedTracks,
    albums,
    artists,
    search,
    likedTracks,
    recentTracks,
    findTrack,
    rememberRemote,
    rememberRemotes,
    pruneRemote,
    dropOrphanRemote,
    isLiked,
    toggleLike,
    removeFolder,
    hydrate,
    ensureDetail,
    // 诊断用：命中/未命中/落盘次数与缓存条目数
    cacheStats: () => ({
      hits: cacheStats.hits,
      misses: cacheStats.misses,
      saves: cacheStats.saves,
      entries: metaCache ? Object.keys(metaCache.entries).length : 0,
      loaded: cacheLoaded,
    }),
  };
})();
