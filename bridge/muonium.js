/* ============================================================
   muonium.js — 安卓侧 window.muonium 兼容层
   目标：签名与 electron/preload.js 一一对应，实现分阶段补齐。
   P2：全部方法存在且不抛错。
   P3：库（选目录/扫描/读文件/缓存/封面）换成 Saf 原生插件。
   ============================================================ */
(function () {
  'use strict';

  if (window.muonium && window.muonium.__bridge) return;

  // 1x1 透明 GIF：封面还没就绪时别让 <img> 打一串 404
  var BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

  var KEY = 'muonify.state.v1';

  function readState() {
    try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; }
  }
  function writeState(data) {
    try { localStorage.setItem(KEY, JSON.stringify(data)); return true; } catch (e) { return false; }
  }

  /* ---------------- 原生插件代理 ---------------- */

  function native(name, method, args) {
    var C = window.Capacitor;
    var P = C && C.Plugins && C.Plugins[name];
    if (!P || typeof P[method] !== 'function') {
      return Promise.reject(new Error('原生插件 ' + name + '.' + method + ' 未就绪'));
    }
    return P[method](args || {});
  }

  var hasSaf = false;
  try {
    hasSaf = !!(window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Saf);
  } catch (e) {}

  /* ---------------- 本地媒体服务 ---------------- */

  /* 端口由原生随机分配，mediaUrl 又是同步调用，所以这里做一次性准备：
     业务侧（library.js 的扫描入口）先 await mediaReady()，之后的 makeTrack
     才能拿到带端口的地址。 */
  var mediaPort = 0;
  var mediaReadyPromise = null;

  /* 有侧车歌词的目录集合。null 表示还不清楚（不能跳过）。
     实测 305 首里绝大多数目录根本没有 .lrc，逐首探测纯属浪费往返。 */
  var lrcMap = null;

  function mediaReady() {
    if (mediaPort) return Promise.resolve(mediaPort);
    if (!mediaReadyPromise) {
      mediaReadyPromise = native('Saf', 'mediaPort')
        .then(function (r) { mediaPort = (r && r.port) || 0; return mediaPort; })
        .catch(function () { return 0; });
    }
    return mediaReadyPromise;
  }

  function mediaBase() {
    return mediaPort ? 'http://127.0.0.1:' + mediaPort : '';
  }

  function bgUrl(p) {
    var name = String(p);
    if (name.indexOf('bg:/') === 0) name = name.slice(4);
    var base = mediaBase();
    return base ? base + '/bg?p=' + encodeURIComponent(name) : '';
  }

  /* 自定义背景的地址是同步拼的，端口得早点拿到（不必等用户去扫描一次曲库） */
  setTimeout(function () { try { mediaReady(); } catch (e) {} }, 0);

  /* ---------------- 编解码 ---------------- */

  function b64ToBuf(b64) {
    if (!b64) return new ArrayBuffer(0);
    var bin = atob(b64);
    var n = bin.length;
    var bytes = new Uint8Array(n);
    for (var i = 0; i < n; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function bufToB64(data) {
    if (!data) return '';
    var bytes = data instanceof Uint8Array ? data
      : (data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data));
    var s = '';
    var CH = 0x8000;
    for (var i = 0; i < bytes.length; i += CH) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return btoa(s);
  }

  function warn(tag, err) {
    console.warn('[bridge] ' + tag, err && (err.message || err));
  }

  /* ---------------- 曲库：原生实现 ---------------- */

  var lib = {
    pickFolder: function () {
      if (!hasSaf) return Promise.resolve(null);
      return native('Saf', 'pickFolder')
        .then(function (r) { return (r && r.path) || null; })
        .catch(function (e) { warn('pickFolder', e); return null; });
    },

    scanEntries: function (roots) {
      if (!hasSaf) return Promise.resolve([]);
      return native('Saf', 'scanEntries', { roots: roots || [] })
        .then(function (r) {
          lrcMap = (r && r.lrcMap) || null;
          var st = r && r.stats;
          if (st) {
            console.log('[bridge] 扫描 ' + st.audio + ' 首 / ' + st.dirs + ' 目录 / '
              + st.queries + ' 次查询 ' + st.queryMs + 'ms，总耗时 ' + st.totalMs + 'ms'
              + '｜媒体库 ' + st.mediaMatched + '/' + st.mediaRows + ' 命中 ' + st.mediaMs + 'ms');
          }
          if (r && r.errors && r.errors.length) warn('scan', r.errors.join('; '));
          return (r && r.entries) || [];
        })
        .catch(function (e) { warn('scanEntries', e); return []; });
    },

    scan: function (roots) {
      return lib.scanEntries(roots).then(function (list) {
        return list.map(function (x) { return x.path; });
      });
    },

    stat: function (path) {
      if (!hasSaf) return Promise.resolve(null);
      return native('Saf', 'stat', { path: path })
        .then(function (r) { return r && typeof r.size === 'number' ? r : null; })
        .catch(function () { return null; });
    },

    readRange: function (path, start, len) {
      if (!hasSaf) return Promise.resolve(new ArrayBuffer(0));
      return native('Saf', 'readRange', { path: path, start: start | 0, len: (len | 0) || 65536 })
        .then(function (r) { return b64ToBuf(r && r.data); })
        .catch(function (e) { warn('readRange ' + path, e); return new ArrayBuffer(0); });
    },

    readText: function (path) {
      if (!hasSaf) return Promise.resolve('');
      return native('Saf', 'readText', { path: path })
        .then(function (r) { return (r && r.text) || ''; })
        .catch(function () { return ''; });
    },

    exists: function (path) {
      if (!hasSaf) return Promise.resolve(false);
      return native('Saf', 'exists', { path: path })
        .then(function (r) { return !!(r && r.exists); })
        .catch(function () { return false; });
    },

    loadLibraryCache: function () {
      if (!hasSaf) return Promise.resolve(null);
      return native('Saf', 'loadLibraryCache')
        .then(function (r) { return r && r.version ? r : null; })
        .catch(function () { return null; });
    },

    saveLibraryCache: function (data) {
      if (!hasSaf) return Promise.resolve({ ok: false });
      return native('Saf', 'saveLibraryCache', { payload: data })
        .then(function (r) { return r || { ok: false }; })
        .catch(function () { return { ok: false }; });
    },

    saveLibraryCover: function (path, mime, data) {
      if (!hasSaf) return Promise.resolve(null);
      return native('Saf', 'saveLibraryCover', { path: path, mime: mime, data: bufToB64(data) })
        .then(function (r) { return r && r.ok ? r : null; })
        .catch(function () { return null; });
    },

    pruneLibraryCovers: function (keep) {
      if (!hasSaf) return Promise.resolve(0);
      return native('Saf', 'pruneLibraryCovers', { keep: keep || [] })
        .then(function (r) { return (r && r.removed) || 0; })
        .catch(function () { return 0; });
    },

    removeRoot: function (path) {
      if (!hasSaf) return Promise.resolve();
      return native('Saf', 'removeRoot', { path: path }).catch(function () {});
    },

    roots: function () {
      if (!hasSaf) return Promise.resolve([]);
      return native('Saf', 'roots')
        .then(function (r) { return (r && r.roots) || []; })
        .catch(function () { return []; });
    },

    diag: function (probe) {
      if (!hasSaf) return Promise.resolve(null);
      return native('Saf', 'diag', { probe: probe || '' }).catch(function () { return null; });
    },

    /* 读媒体库权限只问一次，结果常驻；用户拒绝也不影响后续流程（只是慢一些） */
    ensureMediaPermission: (function () {
      var once = null;
      return function () {
        if (!hasSaf) return Promise.resolve({ granted: false });
        if (!once) {
          once = native('Saf', 'ensureMediaPermission').catch(function () { return { granted: false }; });
        }
        return once;
      };
    })()
  };

  var api = {
    __bridge: 'android',
    isElectron: false,
    platform: 'android',
    canPickFolder: hasSaf,          // app.js 用它决定走原生选目录还是 <input webkitdirectory>
    headBytes: 256 * 1024,          // 见 library.js 注释：SAF 每次读都有固定往返成本
    pathSep: '/',
    joinPath: function () {
      return [].slice.call(arguments).filter(Boolean).join('/');
    },

    /* ---------------- 窗口：安卓没有窗口概念 ---------------- */
    minimize: function () { return Promise.resolve(); },
    toggleMaximize: function () { return Promise.resolve(); },
    close: function () { return Promise.resolve(); },
    getWindowState: function () { return Promise.resolve({ maximized: false, fullscreen: false, visible: true }); },
    onWindowState: function () { return function () {}; },
    setFullscreen: function () { },
    onVisibility: function (cb) {
      if (typeof cb === 'function') { try { cb({ visible: true }); } catch (e) {} }
      return function () {};
    },

    /* ---------------- 本地库 ---------------- */
    pickFolder: lib.pickFolder,
    scan: lib.scan,
    scanEntries: lib.scanEntries,
    loadLibraryCache: lib.loadLibraryCache,
    saveLibraryCache: lib.saveLibraryCache,
    saveLibraryCover: lib.saveLibraryCover,
    pruneLibraryCovers: lib.pruneLibraryCovers,
    libraryRoots: lib.roots,
    libraryRemoveRoot: lib.removeRoot,
    libraryDiag: lib.diag,
    ensureMediaPermission: lib.ensureMediaPermission,

    readAudioFile: function (path) {
      return lib.stat(path).then(function (st) {
        if (!st || !(st.size > 0)) return new ArrayBuffer(0);
        return lib.readRange(path, 0, st.size);
      });
    },
    fetchAudioBytes: function (path, start, len) {
      return lib.readRange(path, start || 0, len || 65536);
    },
    /* 节拍网格落盘：安卓端存 filesDir，重启后不用重算整曲 */
    loadBeatCache: function () {
      if (!hasSaf) return Promise.resolve(null);
      return native('Saf', 'loadBeatCache')
        .then(function (r) { return r && r.entries ? r : null; })
        .catch(function () { return null; });
    },
    saveBeatCache: function (payload) {
      if (!hasSaf) return Promise.resolve(false);
      return native('Saf', 'saveBeatCache', { payload: payload })
        .then(function (r) { return !!(r && r.ok); })
        .catch(function () { return false; });
    },
    readFile: function (path) { return lib.readRange(path, 0, 8 * 1024 * 1024); },
    readRange: lib.readRange,
    stat: lib.stat,
    readText: lib.readText,
    exists: lib.exists,

    /** 一次拿侧车歌词（原生内部试 .lrc/.LRC/.txt），省掉三次往返 */
    readLrc: function (path) {
      if (!hasSaf) return Promise.resolve(null);
      if (lrcMap) {
        var i = path.lastIndexOf('/');
        var dir = i > 0 ? path.slice(0, i) : '';
        var bag = lrcMap[dir];
        if (!bag) return Promise.resolve(null);            // 该目录一个歌词文件都没有
        // 目录里有歌词，但绝大多数歌并没有配：不带文件名的话，一个目录藏一个 .lrc
        // 就会让目录里每首歌各问一次原生（206 首实测慢一倍）。
        var stem = path.slice(i + 1).replace(/\.[^.]+$/, '');
        if (bag.indexOf(stem) < 0) return Promise.resolve(null);
      }
      return native('Saf', 'readLrc', { path: path })
        .then(function (r) { return r && r.text ? r : null; })
        .catch(function () { return null; });
    },

    /** 原生标签解析：一次只传几百字节结果，封面给的是文件路径 */
    readTags: function (path) {
      if (!hasSaf) return Promise.resolve(null);
      return native('Saf', 'readTags', { path: path })
        .then(function (r) { return r && r.format ? r : null; })
        .catch(function (e) { warn('readTags ' + path, e); return null; });
    },

    /**
     * 媒体地址。音频走本地 HTTP（<audio> 读不了 content://，且需要 Range 才能拖动）；
     * 封面这类已有本地文件的，交给 Capacitor 的本地资源代理。
     */
    mediaUrl: function (p) {
      if (!p) return '';
      // 自定义背景：BgPlugin 存进 filesDir/bg 的文件，走本地 /bg 服务（支持 Range）
      if (typeof p === 'string' && p.indexOf('bg:/') === 0) return bgUrl(p);
      if (typeof p === 'string' && p.indexOf('saf:/') === 0) {
        var base = mediaBase();
        return base ? base + '/a?p=' + encodeURIComponent(p) : '';
      }
      try {
        if (typeof p === 'string' && p.indexOf('cover://') === 0) {
          var b2 = mediaBase();
          return b2 ? b2 + '/art?id=' + encodeURIComponent(p.substring(8)) : '';
        }
        var C = window.Capacitor;
        if (C && typeof C.convertFileSrc === 'function') return C.convertFileSrc(p);
      } catch (e) {}
      return '';
    },
    mediaReady: mediaReady,
    /** 给音源宿主拼 /sr 中转地址用（端口要等 mediaReady 之后才有效） */
    __mediaBase: mediaBase,
    videoUrl: function (p) {
      if (typeof p === 'string' && p.indexOf('bg:/') === 0) return bgUrl(p);
      return '';
    },

    /* ---------------- 屏幕方向 / 沉浸式 ----------------
       歌词页要靠它「横过来 + 收起状态栏」。原生插件缺席时静默降级，
       页面照样能开，只是不转向、不隐藏系统栏。 */
    orientationLock: function (mode) {
      return native('Orientation', 'lock', { mode: mode || 'auto' })
        .catch(function () { return null; });
    },
    orientationImmersive: function (on) {
      return native('Orientation', 'immersive', { on: !!on })
        .catch(function () { return null; });
    },

    /* ---------------- 背景 / 壁纸（第十一轮：BgPlugin 真实现） ---------------- */
    lyricsPickBg: function () {
      return native('Bg', 'lyricsPickBg', {})
        .then(function (r) { return r || { ok: false }; })
        .catch(function () { return { ok: false }; });
    },
    lyricsWeWallpaper: function () { return Promise.resolve({ reason: 'no-we' }); },
    bgLibrary: function () {
      return native('Bg', 'bgLibrary', {})
        .then(function (r) { return r || { ok: true, items: [] }; })
        .catch(function () { return { ok: true, items: [] }; });
    },
    bgWeLibrary: function () { return Promise.resolve({ list: [], reason: 'no-we' }); },
    bgImportWe: function () { return Promise.resolve([]); },
    bgImportFiles: function () {
      return native('Bg', 'bgImportFiles', {})
        .then(function (r) { return r || { ok: false, added: [] }; })
        .catch(function () { return { ok: false, added: [] }; });
    },
    bgRemove: function (id) {
      return native('Bg', 'bgRemove', { id: id })
        .then(function (r) { return r || { ok: false }; })
        .catch(function () { return { ok: false }; });
    },
    bgReveal: function () { return Promise.resolve(); },

    /* ---------------- 状态 ---------------- */
    loadState: function () { return Promise.resolve(readState()); },
    saveState: function (data) { return Promise.resolve(writeState(data)); },
    saveStateSync: function (data) { writeState(data); return true; },

    /* ---------------- 杂项 ---------------- */
    openExternal: function (url) {
      var u = String(url || '');
      var P = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SpotifyAuth;
      if (P && typeof P.openUrl === 'function') {
        return P.openUrl({ url: u }).catch(function () {
          try { window.open(u, '_system'); } catch (e) {}
        });
      }
      try { window.open(u, '_system'); } catch (e) {}
      return Promise.resolve();
    },
    // 版本号以原生包信息为准；拿不到就退回一个能认出来的占位，别显示空白
    version: function () {
      return native('Playback', 'appInfo', {})
        .then(function (r) {
          if (r && r.versionName) return r.versionName + ' (' + r.versionCode + ')';
          return 'unknown';
        })
        .catch(function () { return 'unknown'; });
    },
    cache: {
      info: function () { return Promise.resolve({ groups: [], total: 0 }); },
      clear: function () { return Promise.resolve(true); }
    },
    localIp: function () { return Promise.resolve('127.0.0.1'); },

    /* ---------------- 一起听：P6 ---------------- */
    partyStart: function () { return Promise.resolve({ ok: false, error: '手机端暂不支持自建房间' }); },
    partyStop: function () { return Promise.resolve({ ok: true }); },
    partyInfo: function () { return Promise.resolve(null); },

    /* ---------------- 音源：P5 接 Worker 沙箱 ----------------
       实现在 js/lx-host.js（一个音源一个 Worker，LX 脚本原样跑）。
       这里只做一层转发，签名和桌面版 preload 保持一致。 */
    sources: (function () {
      var HOST_METHODS = [
        'list', 'dir', 'openDir', 'install', 'remove', 'seedBuiltins', 'debug',
        'search', 'url', 'lyric', 'cover', 'qualities',
        'account', 'loginStatus', 'loginStart', 'loginPoll', 'loginCancel', 'logout',
        'playlists', 'playlistTracks', 'likedSongs', 'likedIds', 'likeSong', 'discovery',
        'hot', 'covers', 'playlistCover'
      ];
      var EMPTY = {
        list: [], dir: '', playlists: [], playlistTracks: [], likedSongs: [], likedIds: [],
        qualities: [], discovery: null, account: null, lyrics: null
      };
      var o = {};
      HOST_METHODS.forEach(function (m) {
        o[m] = function () {
          var host = window.LXHost || window.__lxHost;
          if (!host || typeof host[m] !== 'function') {
            var fb = EMPTY[m];
            return Promise.resolve(fb === undefined ? null : fb);
          }
          try {
            return Promise.resolve(host[m].apply(host, arguments));
          } catch (e) {
            return Promise.reject(e);
          }
        };
      });
      return o;
    })(),

    /* ---------------- 桌面悬浮窗：安卓不做 ---------------- */
    mini: {
      open: function () { return Promise.resolve(false); },
      close: function () { return Promise.resolve(); },
      sync: function () { return Promise.resolve(); },
      info: function () { return Promise.resolve({ open: false }); },
      move: function () {},
      expand: function () {},
      commit: function () {},
      push: function () {},
      cmd: function () {},
      onMoved: function () { return function () {}; },
      onState: function () { return function () {}; },
      onCmd: function () { return function () {}; },
      onClosed: function () { return function () {}; }
    }
  };

  /* 酷狗 / 网易云房间：把方法名补齐，P6 换成真实实现 */
  function partyStub(names, label) {
    var o = {};
    names.forEach(function (n) {
      o[n] = function () { return Promise.resolve({ ok: false, error: label + '尚未接入' }); };
    });
    // 手机端没有官方房间的接口实现，界面据此直接显示「桌面版可用」而不是给个假入口
    o.available = false;
    o.status = function () { return Promise.resolve({ joined: false }); };
    o.state = function () { return Promise.resolve(null); };
    o.members = function () { return Promise.resolve([]); };
    o.history = function () { return Promise.resolve([]); };
    return o;
  }

  /* 酷狗房间：手机端没接。应用里也没有酷狗音源，房间推歌只认酷狗 hash，
     接进来是条死路，界面据此直接标「桌面版可用」。 */
  api.kgParty = partyStub(['create', 'join', 'leave', 'square', 'init', 'add', 'switch',
    'progress', 'playstate', 'heartbeat', 'chat', 'sendMeta', 'lastMeta'], '酷狗房间');

  /* 网易云房间：真实实现（weapi 走原生 HTTP，登录态用原生 CookieStore 里的 MUSIC_U） */
  if (window.NeteaseParty) {
    api.neParty = new window.NeteaseParty();
  } else {
    api.neParty = partyStub(['create', 'join', 'leave', 'sync', 'command', 'heartbeat', 'details'], '网易云房间');
  }

  /* ============================================================
     系统媒体会话（P4）
     Web 播放器是唯一的状态源，这里只做「镜像 + 接收控制」：
     换歌/播放态变化/每 2.5 秒的进度推给原生，锁屏和通知栏的操作再回来驱动 MU.player。
     ============================================================ */

  var hasPlayback = false;
  try {
    hasPlayback = !!(window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Playback);
  } catch (e) {}

  var sessionPushedAt = 0;
  var sessionHadTrack = false;
  /* 启动时 player 会恢复上次的曲目（但没在播），这时推会话会平白起一个前台服务
     和一条空通知。只有真正播过一次才认为「用户要这个通知」。 */
  var everPlayed = false;

  function sessionUpdate(info) {
    if (!hasPlayback) return Promise.resolve(false);
    return native('Playback', 'update', info)
      .then(function (r) { return !!(r && r.ok); })
      .catch(function () { return false; });
  }

  function pushSession(force) {
    if (!hasPlayback || !everPlayed) return;
    var P = window.MU && window.MU.player;
    if (!P) return;
    var now = Date.now();
    if (!force && now - sessionPushedAt < 1000) return;
    sessionPushedAt = now;

    var t = P.current;
    if (!t) {
      /* 没有曲目就不碰原生：update() 会拉起前台服务，一启动 App 就挂个空通知很难看。
         只有在「曾经推过曲目」之后（队列被清空）才需要主动收通知。 */
      if (sessionHadTrack) {
        sessionHadTrack = false;
        api.mediaSessionStop();
      }
      return;
    }
    sessionHadTrack = true;
    var a = P.audio || {};
    var cover = '';
    try { cover = (window.MU.tags && MU.tags.coverUrl) ? MU.tags.coverUrl(t) : ''; } catch (e) {}
    /* 锁屏歌词字段（ColorOS 等系统读 MediaMetadata 的 lyricInfo）：
       每次推会话带上当前句 + 下一句 + 译文的小 JSON，系统不支持就当普通字符串忽略。 */
    var lyricInfo = '';
    try {
      var lv = window.MU.lyricsView;
      var doc = lv && lv.doc;
      if (doc && doc.lines && doc.lines.length) {
        var idx = lv._curLine >= 0 && lv._curLine < doc.lines.length ? lv._curLine : 0;
        var cur = doc.lines[idx] || {};
        var nxt = doc.lines[idx + 1] || {};
        lyricInfo = JSON.stringify({
          songName: t.title || '',
          artist: t.artist || '',
          lyric: String(cur.text || ''),
          translation: String(cur.translation || ''),
          nextLyric: String(nxt.text || ''),
          timestamp: Math.round((a.currentTime || 0) * 1000)
        });
      }
    } catch (e) {}
    sessionUpdate({
      title: t.title || t.name || '',
      artist: t.artist || '',
      album: t.album || '',
      // 封面给两条路：原生优先读文件（coverPath 是应用私有目录的绝对路径），
      // coverUrl 可能是 https://localhost/_capacitor_file_/… 这种 WebView 内部 scheme，
      // 原生 HTTP 客户端取不到，只作兜底。
      coverPath: t.coverPath || '',
      coverUrl: cover,
      lyric: lyricInfo,
      playing: !!P.playing,
      positionMs: Math.round((a.currentTime || 0) * 1000),
      durationMs: Math.round(((a.duration || t.duration) || 0) * 1000)
    });
  }

  function bindPlayback() {
    if (!hasPlayback || !window.MU || !MU.bus || !MU.player) return false;
    if (window.__playbackBound) return true;
    window.__playbackBound = true;

    MU.bus.on('player:track', function () { pushSession(true); });
    MU.bus.on('player:playstate', function (playing) {
      if (playing) everPlayed = true;
      pushSession(true);
    });
    MU.bus.on('player:duration', function () { pushSession(true); });
    MU.bus.on('player:time', function () { pushSession(false); });

    try {
      window.Capacitor.Plugins.Playback.addListener('control', function (d) {
        var act = d && d.action;
        var P = MU.player;
        if (act === 'play') P.play();
        else if (act === 'pause') P.pause();
        else if (act === 'next') P.next();
        else if (act === 'prev') P.prev();
        else if (act === 'stop') P.pause();
        else if (act === 'seek' && d.seekMs != null) P.seek(d.seekMs / 1000);
        // 系统的播放态不会自己回到 JS，操作完立刻回推一次
        setTimeout(function () { pushSession(true); }, 260);
      });
    } catch (e) {}

    pushSession(true);

    /* Activity 现在可见，趁这时候把服务实例建出来（普通 startService，不进前台）。
       锁屏后再首次播放时，就没有「后台启动前台服务」的限制了。 */
    native('Playback', 'prepare').catch(function () {});
    return true;
  }

  api.mediaSessionUpdate = function (info) {
    everPlayed = true;
    sessionPushedAt = Date.now();
    return sessionUpdate(info || {});
  };
  api.mediaSessionStop = function () {
    if (!hasPlayback) return Promise.resolve();
    return native('Playback', 'stop').catch(function () {});
  };

  /* ============================================================
     桌面歌词（Android 系统悬浮窗 · D2 经典双行）
     JS 是唯一的数据源：歌词文档变了推整份行（带逐词时间），
     播放进度每 ~220ms 推一次，原生按本地时钟外推逐字高亮。
     开关/字号/配色/透明度/锁定由原生持久化，这里只镜像一份。
     ============================================================ */

  var hasDeskLyric = false;
  try {
    hasDeskLyric = !!(window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.DesktopLyric);
  } catch (e) {}

  var dlState = { on: false, locked: false, size: 1, tone: 0, opacity: 100, canDraw: false, visible: false };
  var dlBound = false, dlStateCbs = [], dlPermCbs = [];
  var dlDocTrackId = '', dlDocRef = null, dlLastDoc = '';
  var dlLastClockAt = 0, dlClockTimer = 0;

  function dlNative(method, args) {
    if (!hasDeskLyric) return Promise.resolve(null);
    return native('DesktopLyric', method, args || {}).catch(function () { return null; });
  }

  function r3(n) {
    n = Number(n) || 0;
    return Math.round(n * 1000) / 1000;
  }

  function dlApplyState(s) {
    if (!s) return;
    dlState = {
      on: !!s.on,
      locked: !!s.locked,
      size: Number(s.size) | 0,
      tone: Number(s.tone) | 0,
      opacity: Number(s.opacity) || 100,
      canDraw: !!s.canDraw,
      visible: !!s.visible
    };
    for (var i = 0; i < dlStateCbs.length; i++) {
      try { dlStateCbs[i]({ on: dlState.on, locked: dlState.locked, size: dlState.size, tone: dlState.tone, opacity: dlState.opacity, canDraw: dlState.canDraw, visible: dlState.visible }); } catch (e) {}
    }
  }

  /* 把当前曲目的歌词压成 [[t, end, text, [[t, d, text], ...]], ...]。
     只认属于当前曲目的文档：切歌瞬间歌词页还拿着上一首的 doc，不能推出去。 */
  function dlDocJson(track) {
    if (!track) return '';
    var doc = null;
    var lv = window.MU && MU.lyricsView;
    if (lv && lv.doc && lv.track && lv.track.id === track.id) doc = lv.doc;
    if (!doc && track.lyricsRaw && window.MU && MU.lyricParser) {
      try { doc = MU.lyricParser.parse(track.lyricsRaw); } catch (e) { doc = null; }
    }
    if (!doc || !doc.synced || !doc.lines || !doc.lines.length) return '';
    var out = [];
    for (var i = 0; i < doc.lines.length; i++) {
      var l = doc.lines[i] || {};
      var text = String(l.text || '');
      if (!text) continue;
      var end = l.end != null ? l.end : l.time + 4;
      var words = [];
      if (l.words && l.words.length) {
        for (var k = 0; k < l.words.length; k++) {
          var w = l.words[k];
          if (!w || !w.text) continue;
          words.push([r3(w.t), r3(w.d || 0.3), String(w.text)]);
        }
      } else {
        /* 没有逐词时间：和歌词页同一套切词规则，每块按长度均分行时长 */
        var chars = Array.from(text);
        var per = Math.max(0.03, (end - l.time) / Math.max(1, chars.length));
        var tokens = text.match(/[A-Za-z0-9\u00C0-\u024F'\u2019\-]+[ \t]*|[\u4e00-\u9fff]|[^\s]/gu) || chars;
        var cursor = 0;
        for (var j = 0; j < tokens.length; j++) {
          var tk = tokens[j];
          var len = Math.max(1, Array.from(tk).length);
          words.push([r3(l.time + cursor * per), r3(Math.max(0.03, len * per)), tk]);
          cursor += len;
        }
      }
      out.push([r3(l.time), r3(end), text, words]);
    }
    return out.length ? JSON.stringify(out) : '';
  }

  function dlPushDoc(force) {
    if (!hasDeskLyric) return;
    var P = window.MU && MU.player;
    var t = P && P.current;
    var lv = window.MU && MU.lyricsView;
    var ref = lv ? lv.doc : null;
    if (!ref && t && t.lyricsRaw && t.lyricsRaw !== dlLastRaw) {
      /* 歌词页还没挂上这首的 doc（刚启动/切歌），用 track 上的原始歌词兜底；
         raw 变了就算 doc 引用没变也要重推 */
      force = true;
    }
    dlLastRaw = t ? (t.lyricsRaw || '') : '';
    var id = t ? String(t.id) : '';
    if (!force && id === dlDocTrackId && ref === dlDocRef) return;
    dlDocTrackId = id;
    dlDocRef = ref;
    var json = t ? dlDocJson(t) : '';
    if (!force && json === dlLastDoc) return;
    dlLastDoc = json;
    dlNative('doc', { json: json });
  }
  var dlLastRaw = '';

  /* 与歌词页 / 锁屏歌词同一套时间：currentTime + 输出延迟 - 用户歌词偏移 */
  function dlPushClock(force) {
    if (!hasDeskLyric || !dlState.on) return;
    var P = window.MU && MU.player;
    if (!P || !P.audio) return;
    var now = Date.now();
    if (!force && now - dlLastClockAt < 200) return;
    dlLastClockAt = now;
    var lead = 0.03;
    try { lead = P.audioLead ? P.audioLead() : 0.03; } catch (e) {}
    var off = (window.MU.state && MU.state.lyricOffset) || 0;
    var pos = (P.audio.currentTime || 0) + lead - off / 1000;
    dlNative('clock', { pos: r3(pos), playing: !!P.playing });
  }

  function dlOnTick() {
    if (!hasDeskLyric || !dlState.on) return;
    dlPushDoc(false);
    dlPushClock(false);
  }

  function dlBind() {
    if (!hasDeskLyric || dlBound || !window.MU || !MU.bus || !MU.player) return dlBound;
    dlBound = true;
    try {
      var P = window.Capacitor.Plugins.DesktopLyric;
      P.addListener('state', function (s) {
        dlApplyState(s);
        if (dlState.on) {
          dlPushDoc(true);
          dlPushClock(true);
        }
      });
      P.addListener('permission', function (s) {
        dlApplyState(s);
        if (dlState.on) {
          dlPushDoc(true);
          dlPushClock(true);
        }
        for (var i = 0; i < dlPermCbs.length; i++) {
          try { dlPermCbs[i]({ granted: !!(s && s.granted), autoEnabled: !!(s && s.autoEnabled) }); } catch (e) {}
        }
      });
    } catch (e) {}

    MU.bus.on('player:track', function () {
      dlDocTrackId = '\u0000'; // 强制下一次重建（切歌先把旧歌词撤下）
      dlPushDoc(true);
      dlPushClock(true);
    });
    MU.bus.on('player:playstate', function () { dlPushClock(true); });
    MU.bus.on('player:duration', function () { dlPushClock(true); });
    MU.bus.on('player:time', dlOnTick);
    MU.bus.on('lyrics:doc', function () {
      if (!dlState.on) return;
      dlPushDoc(true);
    });

    /* 节奏/暂停时没有 player:time，用低频巡检兜住异步补歌词（在线歌词、翻译） */
    if (!dlClockTimer) {
      dlClockTimer = setInterval(function () {
        if (!dlState.on) return;
        dlPushDoc(false);
        dlPushClock(false);
      }, 1200);
    }

    dlNative('getState').then(function (s) {
      if (!s) return;
      dlApplyState(s);
      if (dlState.on) {
        dlPushDoc(true);
        dlPushClock(true);
      }
    });
    return true;
  }

  api.deskLyric = {
    available: hasDeskLyric,
    getState: function () {
      return dlNative('getState').then(function (s) { if (s) dlApplyState(s); return s; });
    },
    set: function (patch) {
      return dlNative('set', patch || {}).then(function (s) {
        if (s && (s.ok || s.needPermission)) dlApplyState(s);
        return s;
      });
    },
    openPermissionSettings: function (enable) {
      return dlNative('openPermissionSettings', { enable: enable !== false });
    },
    checkPermission: function () {
      return dlNative('checkPermission').then(function (r) { return !!(r && r.granted); });
    },
    /** 设置面板改了字号/透明度/配色后也可以主动触发一次同步 */
    refresh: function (force) { dlPushDoc(!!force); dlPushClock(true); },
    state: function () {
      return { on: dlState.on, locked: dlState.locked, size: dlState.size, tone: dlState.tone, opacity: dlState.opacity, canDraw: dlState.canDraw, visible: dlState.visible };
    },
    onState: function (cb) {
      if (typeof cb !== 'function') return function () {};
      dlStateCbs.push(cb);
      return function () {
        var i = dlStateCbs.indexOf(cb);
        if (i >= 0) dlStateCbs.splice(i, 1);
      };
    },
    onPermission: function (cb) {
      if (typeof cb !== 'function') return function () {};
      dlPermCbs.push(cb);
      return function () {
        var i = dlPermCbs.indexOf(cb);
        if (i >= 0) dlPermCbs.splice(i, 1);
      };
    }
  };

  /**
   * 系统栏实际占掉多少，交给 CSS。
   *
   * 安卓 WebView 的 env(safe-area-inset-*) 只报刘海，不报状态栏/导航栏
   * （真机实测竖屏四项全 0），而 targetSdk 35 又是强制 edge-to-edge，
   * 页面从物理 0 点开始画，结果标题栏被状态栏压住。这里问原生要一次
   * 真实值写进 :root，CSS 里用 max(var(--sys-top), env(...)) 兜底。
   */
  var insetsApplied = null;
  api.systemInsets = function () {
    return native('Orientation', 'insets', {}).catch(function () { return null; });
  };
  api.syncInsets = function () {
    return api.systemInsets().then(function (r) {
      if (!r) return null;
      var s = document.documentElement.style;
      var px = function (v) { return Math.round(v || 0) + 'px'; };
      s.setProperty('--sys-top', px(r.top));
      s.setProperty('--sys-bottom', px(r.bottom));
      s.setProperty('--sys-left', px(r.left));
      s.setProperty('--sys-right', px(r.right));
      insetsApplied = r;
      return r;
    });
  };

  /* 启动时写一次；旋转会改内边距（横屏刘海转到侧边），resize 后再补
     两次采样：一次立刻（布局已按新方向重排），一次 350ms 后（动画结束）。 */
  var insetsTimer = 0;
  var lastSize = innerWidth + 'x' + innerHeight;
  var scheduleInsets = function () {
    api.syncInsets();
    clearTimeout(insetsTimer);
    insetsTimer = setTimeout(function () { api.syncInsets(); }, 350);
    /* 转屏之后 WebView 的合成层会停在旧的那一帧（实测：DOM 已是新布局，
       截出来还是旧画面，要等用户点一下才刷新）。换一个合成层值一帧再撤回，
       强制它重绘一次；只在视口尺寸真的变了时做，平时不打扰渲染。 */
    var size = innerWidth + 'x' + innerHeight;
    if (size === lastSize) return;
    lastSize = size;
    var b = document.body;
    if (!b) return;
    setTimeout(function () {
      b.style.transform = 'translateZ(0)';
      requestAnimationFrame(function () {
        requestAnimationFrame(function () { b.style.transform = ''; });
      });
    }, 420);
  };
  scheduleInsets();
  window.addEventListener('resize', scheduleInsets);
  window.addEventListener('orientationchange', scheduleInsets);

  /* load 时机晚于所有业务脚本；MU.bus / MU.player 那时才齐 */
  window.addEventListener('load', function () {
    dlBind();
    if (!bindPlayback()) {
      // app.js 初始化在 load 之后才挂完时，再补一次
      var tries = 0;
      var timer = setInterval(function () {
        if (bindPlayback() || ++tries > 40) clearInterval(timer);
      }, 250);
    }
  });

  /* 老系统（Android 7 等）上的 WebView 可能长期没更新：Chrome < 111 不支持
     color-mix() / dvh，界面会掉一批颜色。不拦着跑，打标记让页面提示去更新 WebView。 */
  try {
    var uaM = String(navigator.userAgent || '').match(/Chrome\/(\d+)/);
    if (uaM && +uaM[1] < 111) {
      document.documentElement.setAttribute('data-legacy-webview', uaM[1]);
    }
  } catch (e) {}

  window.muonium = api;
  document.documentElement.setAttribute('data-shell', 'android');
  console.log('[bridge] window.muonium 安卓兼容层已就位，SAF=' + (hasSaf ? 'on' : 'off'));
})();
