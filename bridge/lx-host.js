/* ============================================================
   lx-host.js — 音源宿主（页面侧）

   职责：把「装了哪些音源 / 怎么跑起来 / 结果长什么样」这三件事管起来。

     registry（localStorage）
            ↓ 一个源一个 Web Worker（js/lx-worker.js）
     LX 沙箱（lx-shim.js 提供 lx 全局）
            ↓ lx.request
     原生 HttpPlugin（绕 CORS、带 UA/Cookie、跟重定向）
            ↓ 回包
     归一化成 app 认的形状（source.js 用）

   桌面版的 muonium.sources.* 在这层补齐，签名与 electron/preload.js 保持一致，
   所以 app/src/js/source.js 一行不用改。
   ============================================================ */
(function () {
  'use strict';

  if (window.__lxHost) return;

  var STORE_KEY = 'muonify.sources.v1';
  var CALL_TIMEOUT = 25000;

  /* LX 的平台键 → app 用的音源 id（其余原样保留） */
  var ID_MAP = { wy: 'netease', kg: 'kugou', tx: 'qq', kw: 'kuwo', mg: 'migu' };

  var BRAND = {
    netease: { letter: '云', color: '#E60026' },
    kugou: { letter: 'K', color: '#2CA2F0' },
    qq: { letter: 'Q', color: '#1EB236' },
    qishui: { letter: '汽', color: '#00AECB' },
    spotify: { letter: 'S', color: '#1DB954' },
    kuwo: { letter: '我', color: '#F5A623' },
    migu: { letter: '咪', color: '#E8463C' },
    audius: { letter: 'A', color: '#CC0FE0' }
  };

  var QUALITY_LABEL = {
    '128k': '标准 128k',
    '320k': '高品 320k',
    flac: '无损 FLAC',
    flac24bit: 'Hi-Res 24bit'
  };

  /* 取流降档顺序：用户要的档位取不到（报错 / 空地址 / 高码率只给试听），
     就沿这张表往下找，最多降 3 档（flac24bit 一路能退到 128k）。 */
  var LADDER = ['flac24bit', 'flac', '320k', '128k'];
  var URL_BUDGET_MS = 14000;   // 多档合计上限，别让用户等 4 次超时
  var ATTEMPT_TIMEOUT_MS = 10000;

  /* ---------------- 小工具 ---------------- */

  function native(name, method, args) {
    var C = window.Capacitor;
    var P = C && C.Plugins && C.Plugins[name];
    if (!P || typeof P[method] !== 'function') {
      return Promise.reject(new Error('原生插件 ' + name + '.' + method + ' 未就绪'));
    }
    return P[method](args || {});
  }

  /* ============================================================
     登录态中转

     音源脚本跑在 Worker 里，碰不到 Cookie（那是原生的事）。
     所以登录态分两处放：
       宿主内存 auths[id]  —— 当前会话用，注入到每次 action 的 info.auth
       原生 CookieStore    —— 持久化，杀进程重开后 restoreAuth 读回来

     目前只有酷狗走这条（网易云靠平台自己 Set-Cookie，不需要中转）。
     ============================================================ */

  var auths = {};
  var authLoaded = {};

  /* 需要宿主帮忙存登录态的源（Worker 碰不到 Cookie，只能靠宿主中转）。
     以前是塞进原生 CookieStore，但 HttpCookie 的构造函数会校验 value 字符集，
     酷狗那种 token 一旦含 '=' ';' 就抛异常 —— 而且调用方 catch 掉了，
     表现成「刚扫码显示已登录，重启又变未登录」。现在改存独立的 KV。 */
  var AUTH_SOURCES = { kugou: true };

  /* 账号对象归一化在这里做一次：音源面板直接调 bridge 的 loginStatus，
     不走 source.js，所以两侧都要吃同一套字段（avatar 升 https、vip/isVip、
     userId/userid）。 */
  function normAvatarUrl(u) {
    var s = String(u || '').trim();
    if (!s) return '';
    if (s.indexOf('//') === 0) s = 'https:' + s;
    else if (s.indexOf('http://') === 0) s = 'https://' + s.slice(7);
    return s;
  }

  function normAccount(res) {
    if (!res || typeof res !== 'object' || res.error) return res;
    var vip = !!(res.vip != null ? res.vip : res.isVip);
    var level = Number(res.vipLevel != null ? res.vipLevel : res.vip_type != null ? res.vip_type : 0) || 0;
    var uid = String(res.userId != null ? res.userId : res.userid != null ? res.userid : '');
    var out = Object.assign({}, res, {
      loggedIn: !!res.loggedIn,
      supported: res.supported !== false,
      nickname: res.nickname || '',
      avatar: normAvatarUrl(res.avatar || res.avatarUrl || res.headpic || res.headpicurl || res.pic),
      vip: vip,
      isVip: vip,
      vipLevel: level,
      userId: uid,
      vipExpire: res.vipExpire || res.vipEndTime || '',
      svip: !!res.svip,
      svipLevel: Number(res.svipLevel || 0) || 0,
      svipExpire: res.svipExpire || '',
      vipLabel: res.vipLabel || ''
    });
    out.userid = uid;
    return out;
  }

  function persistAuth(id, a) {
    if (!AUTH_SOURCES[id] || !a || !a.token) return Promise.resolve();
    // nickname / vip / avatar 一起存：只存 token 的话，重启后账号卡只有「已登录」没有名字
    var payload = JSON.stringify({
      token: String(a.token),
      userid: String(a.userid || ''),
      nickname: String(a.nickname || ''),
      vip: !!a.vip,
      avatar: String(a.avatar || ''),
      // 会员快照一起存：不然重启后只能等下次 account() 再查
      vipExpire: String(a.vipExpire || ''),
      svip: !!a.svip,
      svipLevel: Number(a.svipLevel || 0) || 0,
      svipExpire: String(a.svipExpire || ''),
      vipLabel: String(a.vipLabel || ''),
      vipLevel: Number(a.vipLevel || 0) || 0,
      // 酷狗 token 与扫码时的设备绑定：guid/mid/dfid 必须跟着登录态一起存
      guid: String(a.guid || ''),
      mid: String(a.mid || ''),
      dfid: String(a.dfid || '')
    });
    return native('Http', 'setStore', { key: 'auth_' + id, value: payload })
      .catch(function () {});
  }

  function restoreAuth(id) {
    if (authLoaded[id]) return Promise.resolve();
    authLoaded[id] = true;
    if (!AUTH_SOURCES[id]) return Promise.resolve();
    return native('Http', 'getStore', { key: 'auth_' + id })
      .then(function (res) {
        var raw = (res && res.value) || '';
        if (!raw) return;
        var o = JSON.parse(raw);
        if (o && o.token) {
          auths[id] = {
            token: String(o.token),
            userid: String(o.userid || ''),
            nickname: String(o.nickname || ''),
            vip: !!o.vip,
            avatar: String(o.avatar || ''),
            vipExpire: String(o.vipExpire || ''),
            svip: !!o.svip,
            svipLevel: Number(o.svipLevel || 0) || 0,
            svipExpire: String(o.svipExpire || ''),
            vipLabel: String(o.vipLabel || ''),
            vipLevel: Number(o.vipLevel || 0) || 0,
            guid: String(o.guid || ''),
            mid: String(o.mid || ''),
            dfid: String(o.dfid || '')
          };
        }
      })
      .catch(function () {});
  }

  function dropAuth(id) {
    delete auths[id];
    delete authLoaded[id];
    native('Http', 'delStore', { key: 'auth_' + id }).catch(function () {});
  }

  function notify(msg, kind) {
    try {
      if (window.MU && MU.island && MU.island.notify) MU.island.notify(msg, kind || 'info');
    } catch (e) {}
    console.log('[sources] ' + msg);
  }

  /* ---------------- registry ---------------- */

  function readAll() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return {};
      var obj = JSON.parse(raw);
      return obj && typeof obj === 'object' ? obj : {};
    } catch (e) {
      return {};
    }
  }

  function writeAll(obj) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(obj));
      return true;
    } catch (e) {
      console.warn('[sources] 写入音源失败', e);
      return false;
    }
  }

  function parseMeta(code, fallbackName) {
    var meta = { name: fallbackName || '', version: '', author: '', description: '', homepage: '' };
    // 取脚本开头的注释块：@name / @version / @author
    var head = String(code).slice(0, 2000);
    var m;
    if ((m = /@name\s+([^\r\n*]+)/.exec(head))) meta.name = m[1].trim();
    if ((m = /@version\s+([^\r\n*]+)/.exec(head))) meta.version = m[1].trim();
    if ((m = /@author\s+([^\r\n*]+)/.exec(head))) meta.author = m[1].trim();
    if ((m = /@description\s+([^\r\n*]+)/.exec(head))) meta.description = m[1].trim();
    if (!meta.name && fallbackName) meta.name = fallbackName.replace(/\.(js|cjs)$/i, '');
    return meta;
  }

  /* ---------------- Worker 池 ---------------- */

  var states = {};      // id -> { worker, ready, caps, pending, broken, spec }

  function killWorker(id) {
    var st = states[id];
    if (!st) return;
    try {
      if (st.worker) st.worker.terminate();
    } catch (e) {}
    Object.keys(st.pending).forEach(function (k) {
      st.pending[k].reject(new Error('音源已卸载'));
    });
    delete states[id];
  }

  function nextId() {
    return 'r' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
  }

  /** 把一个音源跑起来（同一个 id 只起一次） */
  function ensure(id) {
    var st = states[id];
    if (st && st.ready) return st.ready;

    var reg = readAll()[id];
    if (!reg) return Promise.reject(new Error('音源未安装：' + id));

    st = states[id] = {
      worker: null,
      ready: null,
      caps: { actions: [], qualitys: [] },
      pending: {},
      broken: '',
      spec: reg
    };

    st.ready = new Promise(function (resolve, reject) {
      var worker;
      try {
        worker = new Worker('js/lx-worker.js');
      } catch (e) {
        st.ready = null;
        reject(new Error('无法创建沙箱：' + e.message));
        return;
      }
      st.worker = worker;

      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new Error('音源加载超时'));
      }, 12000);

      worker.onerror = function (ev) {
        st.broken = (ev && (ev.message || ev.type)) || '沙箱崩溃';
        Object.keys(st.pending).forEach(function (k) {
          st.pending[k].reject(new Error(st.broken));
          delete st.pending[k];
        });
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(st.broken));
        }
      };

      worker.onmessage = function (e) {
        var msg = e.data || {};
        if (msg.t === 'http') {
          httpRequest(msg, st);
          return;
        }
        if (msg.t === 'inited') {
          var caps = readCaps(msg.data);
          st.caps = caps;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(caps);
          }
          return;
        }
        if (msg.t === 'init-error') {
          st.broken = msg.error || '音源脚本初始化失败';
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(st.broken));
          }
          return;
        }
        if (msg.t === 'res') {
          var job = st.pending[msg.id];
          if (!job) return;
          delete st.pending[msg.id];
          clearTimeout(job.timer);
          if (msg.ok) job.resolve(msg.data);
          else job.reject(new Error(msg.error || '音源返回失败'));
          return;
        }
        if (msg.t === 'log') {
          var line = '[源 ' + id + '] ' + (msg.msg || '');
          if (msg.level === 'error') console.warn(line);
          else console.log(line);
          return;
        }
        if (msg.t === 'updateAlert') {
          console.log('[源 ' + id + '] 更新提示：' + JSON.stringify(msg.data));
        }
      };

      worker.postMessage({
        t: 'init',
        code: reg.code,
        meta: { name: reg.name, version: reg.version, author: reg.author, description: reg.description }
      });
    });

    st.ready.catch(function (err) {
      // 失败的源别留着，下次重试
      delete states[id];
      console.warn('[sources] ' + id + ' 启动失败：' + err.message);
    });

    return st.ready;
  }

  /** 从 inited 的 data 里读出能力表（actions / qualitys） */
  function readCaps(data) {
    var caps = { actions: [], qualitys: [], declared: {} };
    try {
      var sources = (data && data.sources) || {};
      Object.keys(sources).forEach(function (k) {
        var id = ID_MAP[k] || k;
        var s = sources[k] || {};
        caps.declared[id] = {
          name: s.name || '',
          actions: (s.actions || []).slice(),
          qualitys: (s.qualitys || []).slice()
        };
        (s.actions || []).forEach(function (a) {
          if (caps.actions.indexOf(a) < 0) caps.actions.push(a);
        });
        (s.qualitys || []).forEach(function (q) {
          if (caps.qualitys.indexOf(q) < 0) caps.qualitys.push(q);
        });
      });
    } catch (e) {}
    return caps;
  }

  /** 原生 HTTP 回包送回沙箱（st 是发这条消息的那个 worker 的状态） */
  function httpRequest(msg, st) {
    var o = msg.options || {};
    var args = {
      url: msg.url,
      method: o.method || 'GET',
      headers: o.headers || {},
      timeout: o.timeout || 20000,
      // 默认跟随（取流那类 302 到 CDN 的必须跟），音源显式传 false 才关
      followRedirects: o.followRedirects !== false
    };
    if (o.body != null) args.body = o.body;
    if (o.bodyBase64 != null) args.bodyBase64 = o.bodyBase64;
    if (o.form != null) args.form = o.form;

    function postBack(payload) {
      if (!st.worker) return;
      try {
        st.worker.postMessage(payload);
      } catch (e) {}
    }

    native('Http', 'request', args)
      .then(function (r) {
        postBack({
          t: 'http-res',
          id: msg.id,
          status: r.status,
          statusMessage: r.statusMessage || '',
          headers: r.headers || {},
          bodyBase64: r.bodyBase64 || '',
          url: r.url || msg.url,
          error: r.error || (r.status ? '' : '请求失败')
        });
      })
      .catch(function (err) {
        postBack({ t: 'http-res', id: msg.id, error: String((err && err.message) || err) });
      });
  }

  /* ---------------- 调用一次 action ---------------- */

  /** Spotify：token 由原生 SpotifyAuth 插件维护（浏览器授权 + 自动刷新），
      每次取流/搜索前问它要一次当前 access token，再注入到 payload.auth。 */
  function spotifyAuthToken() {
    return native('SpotifyAuth', 'token', {}).then(function (r) {
      if (r && r.ok && r.token) {
        auths.spotify = { token: String(r.token), expiresAt: Number(r.expiresAt) || 0 };
        return auths.spotify;
      }
      delete auths.spotify;
      return null;
    }).catch(function () {
      return auths.spotify || null;
    });
  }

  function call(id, action, info) {
    var reg = readAll()[id];
    if (reg && reg.unsupported) {
      return Promise.reject(new Error(reg.note || '这个音源需要 Node 运行时，手机端跑不了'));
    }
    return restoreAuth(id).then(function () {
      return ensure(id);
    }).then(function (caps) {
      if (id !== 'spotify') return caps;
      return spotifyAuthToken().then(function () { return caps; });
    }).then(function (caps) {
      /* 注意：LX 标准里 sources[id].actions 只写 [EVENT_NAMES.request]，
         意思是「所有请求都进同一个 handler」，并不列举具体 action。
         所以不能拿它当能力白名单来拦，只能事后看脚本有没有返回东西。 */
      var st = states[id];
      if (!st || !st.worker) throw new Error('音源沙箱不可用');
      var reqId = nextId();
      var payload = Object.assign({}, info || {});
      // 登录态由宿主注入：Worker 拿不到 Cookie，但每个 action 都可能要用它
      if (auths[id]) payload.auth = auths[id];
      return new Promise(function (resolve, reject) {
        st.pending[reqId] = {
          resolve: resolve,
          reject: reject,
          timer: setTimeout(function () {
            delete st.pending[reqId];
            reject(new Error('音源超时（' + ACTION_LABEL[action] + '）'));
          }, CALL_TIMEOUT)
        };
        st.worker.postMessage({ t: 'req', id: reqId, payload: { source: id, action: action, info: payload } });
      });
    });
  }

  var ACTION_LABEL = {
    musicSearch: '搜索',
    musicUrl: '取链接',
    lyric: '歌词',
    pic: '封面',
    account: '账号',
    loginStart: '扫码登录',
    loginPoll: '登录状态',
    loginStatus: '登录状态',
    logout: '退出登录',
    playlists: '歌单',
    playlistTracks: '歌单内容',
    liked: '我喜欢',
    like: '同步喜欢',
    discovery: '首页推荐'
  };

  /* ---------------- 结果归一化 ---------------- */

  function num(v, def) {
    var n = Number(v);
    return isFinite(n) && n > 0 ? n : def || 0;
  }

  function toSong(raw, sourceId) {
    if (!raw) return null;
    var id = raw.id != null ? String(raw.id) : raw.songmid || raw.hash || raw.mid || '';
    if (!id) return null;
    var artists = raw.artist || raw.singer || raw.artistsText || '';
    if (!artists && Array.isArray(raw.artists)) {
      artists = raw.artists.map(function (a) { return (a && a.name) || a; }).join('/');
    }
    return {
      id: id,
      title: raw.title || raw.name || raw.songname || '未知曲目',
      artist: String(artists || '未知歌手'),
      album: raw.album || (raw.albumName || ''),
      duration: num(raw.duration || raw.interval || raw.dt),
      cover: raw.cover || raw.pic || raw.picUrl || raw.img || '',
      language: raw.language || '',
      sourceId: sourceId,
      raw: raw.raw || raw
    };
  }

  function toSongList(res, sourceId) {
    var list = Array.isArray(res) ? res : (res && (res.list || res.songs)) || [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var s = toSong(list[i], sourceId);
      if (s) out.push(s);
    }
    return out;
  }

  /** discovery 统一成 sections 协议；旧字段（daily/picks/ranks/recommends/hot）自动转换，Spotify 等旧脚本不用改 */
  function normalizeDiscovery(id, res) {
    if (!res || res.ok === false) return res || { ok: false };
    var out = {};
    for (var k in res) out[k] = res[k];
    var secs = [];
    function pushTracks(s, i, list) {
      var items = toSongList(list, id);
      if (items.length) secs.push({ id: s.id || 'sec' + i, title: s.title || '推荐', hint: s.hint || '', kind: 'tracks', needLogin: !!s.needLogin, items: items });
    }
    function pushCards(s, i, list) {
      var items = [];
      (list || []).forEach(function (c) {
        if (!c) return;
        var cid = c.id != null ? String(c.id) : '';
        var listId = c.listId || (c.kind === 'rank' ? 'rank:' + cid : cid);
        if (!cid && !listId) return;
        items.push({
          id: cid,
          name: c.name || c.title || '未命名',
          cover: c.cover || c.pic || '',
          intro: c.intro || c.sub || '',
          count: Number(c.count) || 0,
          playCount: Number(c.playCount || c.playcount) || 0,
          kind: c.kind || 'playlist',
          listId: String(listId),
          sourceId: c.sourceId || id
        });
      });
      if (items.length) secs.push({ id: s.id || 'sec' + i, title: s.title || '推荐', hint: s.hint || '', kind: 'cards', needLogin: !!s.needLogin, items: items });
    }
    function pushChips(s, i, list) {
      var items = [];
      (list || []).forEach(function (x) {
        var v = typeof x === 'string' ? x : String((x && (x.keyword || x.name || x.first)) || '');
        v = v.trim();
        if (v) items.push(v);
      });
      if (items.length) secs.push({ id: s.id || 'sec' + i, title: s.title || '热搜', hint: s.hint || '', kind: 'chips', needLogin: !!s.needLogin, items: items });
    }

    if (Array.isArray(res.sections) && res.sections.length) {
      res.sections.forEach(function (s, i) {
        if (!s) return;
        var kind = s.kind || 'tracks';
        if (kind === 'tracks') pushTracks(s, i, s.items);
        else if (kind === 'cards') pushCards(s, i, s.items);
        else if (kind === 'chips') pushChips(s, i, s.items);
      });
    } else {
      if (res.daily) pushTracks({ id: 'daily', title: '每日推荐', hint: '每天更新' }, 0, res.daily);
      if (res.picks && res.picks.list) pushTracks({ id: 'picks', title: res.picks.title || '精选', hint: res.picks.hint || '' }, 1, res.picks.list);
      if (res.ranks) pushCards({ id: 'ranks', title: '排行榜' }, 2, res.ranks);
      if (res.recommends) pushCards({ id: 'recommends', title: '推荐歌单' }, 3, res.recommends);
      if (res.hot) pushChips({ id: 'hot', title: '热搜' }, 4, res.hot);
    }
    out.sections = secs;
    if (res.guess && res.guess.items && res.guess.items.length) {
      var gItems = toSongList(res.guess.items, id);
      if (gItems.length) out.guess = { title: res.guess.title || '猜你喜欢', items: gItems };
      else delete out.guess;
    } else {
      delete out.guess;
    }
    if (!secs.length) {
      return { ok: false, error: res.error || '这个音源没有首页推荐', sourceId: id };
    }
    return out;
  }

  /* ---------------- 对外 API ---------------- */

  /** 内置源：代码跟着 app 走，首次运行落盘，之后按内容比对更新。
   *  一张表管所有内置源，加一家只加一行。 */
  var BUILTIN_SOURCES = [
    {
      id: 'netease',
      file: 'netease.js',
      hasLogin: true,
      desc: '搜索 / 取流 / 歌词 / 扫码登录，走公开接口'
    },
    {
      id: 'kugou',
      file: 'kugou.js',
      hasLogin: true,
      desc: '搜索 / 取流 / 歌词 / 扫码登录；未登录只给 60 秒试听'
    },
    {
      id: 'qq',
      file: 'qq.js',
      hasLogin: true,
      // 搜索只有 4 条是接口限制（老的 client_search_cp 已 500），不是偷懒
      desc: '搜索（一次 4 条）/ 取流 / 歌词 / 扫码登录；会员音质要登录'
    },
    {
      id: 'audius',
      file: 'audius.js',
      hasLogin: false,
      desc: '零鉴权国际曲库（电子 / hip-hop / remix），三家全挂时的备用源'
    },
    {
      id: 'spotify',
      file: 'spotify.js',
      hasLogin: true,
      desc: '浏览器授权登录；搜索 / 歌单 / 喜欢（播放通道后续接 librespot）'
    }
  ];

  function seedOne(def) {
    return fetch('sources/' + def.file)
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function (text) {
        var meta = parseMeta(text, def.file);
        var all = readAll();
        var cur = all[def.id];
        if (cur && !cur.builtin) return all;            // 用户自己装的同 id 源，不动
        if (cur && cur.code === text) return all;       // 内容一样，免写盘
        if (cur) killWorker(def.id);                    // 换了代码就得重启沙箱
        all[def.id] = {
          id: def.id,
          name: meta.name || def.id,
          version: meta.version || '1.0.0',
          author: meta.author || '内置',
          description: meta.description || def.desc,
          code: text,
          builtin: true,
          installedAt: (cur && cur.installedAt) || Date.now(),
          /* 以代码为准：脚本里实现了 loginStart/loginPoll 就说明它支持扫码，
             不靠手写配置。以前这里写死 def.hasLogin，导致酷狗补上扫码之后
             面板还显示「这个音源不需要登录」，登录入口根本出不来。 */
          hasLogin: /loginStart|loginPoll/.test(text) || !!def.hasLogin,
          unsupported: false,
          note: ''
        };
        writeAll(all);
        return all;
      })
      .catch(function (err) {
        console.warn('[sources] 内置源 ' + def.id + ' 装载失败：' + (err && err.message));
        return readAll();
      });
  }


  /* Spotify 取流：音频是 AES 加密的 Ogg，脚本拿不到（Web API 不给音频），
     由原生 SpotifyStream 插件（librespot-java）解密后经本地媒体服务 /sp 吐出来。
     返回的 url 与 proxy 都是本地地址，<audio> 直接读，不再套 /sr 中转。 */
  function spotifyUrl(info, want) {
    var id = String((info && (info.id || (info.raw && info.raw.id))) || '').trim();
    if (!id) return Promise.reject(new Error('缺少歌曲 id'));
    return native('SpotifyStream', 'resolve', { id: id, quality: want }).then(function (r) {
      if (!r || !r.ok) {
        var err = new Error((r && r.error) || 'Spotify 取流失败');
        if (r && r.needLogin) err.needLogin = true;
        throw err;
      }
      return mediaBase().then(function (base) {
        if (!base) throw new Error('本地媒体服务还没就绪');
        var local = base + (r.path || ('/sp?t=' + encodeURIComponent(r.ticket || '')));
        var q = r.quality || {};
        var actual = q.id || '320k';
        var req = q.requested || want;
        return {
          ok: true,
          url: local,
          proxy: local,
          stream: {
            hls: false,
            chunked: false,
            contentLength: Number(r.contentLength) > 0 ? Number(r.contentLength) : null,
            mimeType: r.mime || 'audio/ogg',
            expiresAt: null
          },
          quality: {
            id: actual,
            requested: req,
            label: QUALITY_LABEL[actual] || actual,
            requestedLabel: QUALITY_LABEL[req] || req,
            downgraded: !!q.downgraded,
            trial: false,
            trialSeconds: 0
          }
        };
      });
    });
  }

  var host = {
    /* -------- 列表 -------- */

    list: function () {
      var all = readAll();
      return Object.keys(all).map(function (id) {
        var r = all[id];
        var brand = BRAND[id] || { letter: String(r.name || id).slice(0, 1), color: '#7c6cff' };
        return {
          id: id,
          name: r.name || id,
          version: r.version || '',
          author: r.author || '',
          brand: brand,
          hasLogin: r.hasLogin !== false,
          builtin: !!r.builtin,
          unsupported: !!r.unsupported,
          note: r.note || ''
        };
      });
    },

    dir: function () { return Promise.resolve('应用私有目录（点「打开音源目录」可导入 .js）'); },

    /** 导入一个音源脚本：从文件管理器选，或者直接给文本 */
    openDir: function () {
      return native('Saf', 'pickSource', {})
        .then(function (r) {
          if (!r || !r.text) return { ok: false, cancelled: true };
          return host.install(r.text, r.name);
        })
        .catch(function (err) {
          notify('导入失败：' + ((err && err.message) || err), 'error');
          return { ok: false, error: String((err && err.message) || err) };
        });
    },

    install: function (code, fileName) {
      var text = String(code || '');
      var name = String(fileName || '');

      if (!text.trim()) {
        notify('这个文件是空的', 'error');
        return Promise.resolve({ ok: false, error: '空文件' });
      }
      // .native.cjs 需要 Node 运行时（fs / net / 原生模块），WebView 里没有
      var isNative = /\.native\.cjs$/i.test(name) || /process\.versions\.node|require\(['"]fs['"]\)/.test(text);
      var meta = parseMeta(text, name);
      var id = detectId(text, meta, name);

      var all = readAll();
      all[id] = {
        id: id,
        name: meta.name || id,
        version: meta.version,
        author: meta.author,
        description: meta.description,
        code: text,
        installedAt: Date.now(),
        hasLogin: /loginStart|loginPoll/.test(text),
        unsupported: isNative,
        note: isNative ? '需要 Node 运行时（.native.cjs），手机端不支持' : ''
      };
      writeAll(all);
      killWorker(id);

      if (isNative) {
        notify('《' + all[id].name + '》是 Node 原生音源，手机端跑不了，已标记为不支持', 'error');
        return Promise.resolve({ ok: false, id: id, unsupported: true, error: all[id].note });
      }

      notify('已导入音源：' + all[id].name, 'ok');
      // 立刻装载一次，好让界面上「未登录/已登录」和可用性有真值
      return ensure(id)
        .then(function () { return { ok: true, id: id, name: all[id].name }; })
        .catch(function (err) { return { ok: false, id: id, error: err.message }; });
    },

    remove: function (id) {
      var all = readAll();
      if (!all[id]) return Promise.resolve(false);
      delete all[id];
      writeAll(all);
      killWorker(id);
      return Promise.resolve(true);
    },

    seedBuiltins: function () {
      return BUILTIN_SOURCES.reduce(function (chain, def) {
        return chain.then(function () { return seedOne(def); });
      }, Promise.resolve()).then(function () { return readAll(); });
    },

    /* -------- 能力 -------- */

    qualities: function (id) {
      return ensure(id).then(function (caps) {
        var qs = (caps.declared[id] && caps.declared[id].qualitys) || caps.qualitys;
        return {
          ok: true,
          list: (qs || []).map(function (q) {
            return { id: q, label: QUALITY_LABEL[q] || q, note: '' };
          })
        };
      }).catch(function () {
        return { ok: true, list: [] };
      });
    },

    /* -------- 搜索 -------- */

    search: function (keyword, id) {
      var sid = id || 'netease';
      return call(sid, 'musicSearch', { keyword: String(keyword || ''), page: 1, limit: 30 })
        .then(function (res) {
          // 纯 LX 源只实现 musicUrl/lyric/pic，对 musicSearch 一般返回 undefined
          if (res == null) throw new Error('这个音源不支持搜索（LX 标准源只提供取流）');
          return toSongList(res, sid);
        });
    },

    /* -------- 取流 -------- */

    url: function (id, info, quality) {
      var info2 = info || {};
      var want = quality || '128k';
      // Spotify 不走脚本（脚本拿不到加密音频），也不走下面的多档降级链
      if (id === 'spotify') return spotifyUrl(info2, want);
      var start = LADDER.indexOf(want);
      var levels = start < 0 ? [want] : LADDER.slice(start, start + 4);
      var deadline = Date.now() + URL_BUDGET_MS;
      var lastErr = null;
      var lastTrial = null;

      /** 给单次 musicUrl 套一层预算超时：call() 自己的 25s 太宽，多档时会等很久 */
      function attemptCall(q, ms) {
        var p = call(id, 'musicUrl', { musicInfo: info2.raw || info2, type: q });
        return new Promise(function (resolve, reject) {
          var done = false;
          var timer = setTimeout(function () {
            if (done) return;
            done = true;
            reject(new Error('取流超时（' + (QUALITY_LABEL[q] || q) + '）'));
          }, ms);
          p.then(function (v) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(v);
          }, function (e) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            reject(e);
          });
        });
      }

      /** 从 requested 档开始逐档往下试；某档只给试听不算成功，继续降档 */
      function step(i) {
        if (i >= levels.length) return Promise.reject(lastErr || new Error('取流失败'));
        var left = deadline - Date.now();
        if (left <= 300) return Promise.reject(new Error('取流超时（多档都试过了）'));
        var q = levels[i];
        return attemptCall(q, Math.min(ATTEMPT_TIMEOUT_MS, left)).then(function (res) {
          var real = typeof res === 'string' ? res : (res && (res.url || res.data));
          if (!real || !/^https?:/i.test(real)) throw new Error('音源没有返回可播放的地址');
          var trial = !!(res && res.trial);
          // 高码率档只给试听片段：这一档当没拿到，降档再试（128k 的 trial 是版权限制，降无可降）
          if (trial && q !== '128k' && i + 1 < levels.length) {
            if (!lastTrial) lastTrial = { res: res, real: real, q: q };
            return step(i + 1);
          }
          return { res: res, real: real, actual: q, trial: trial };
        }, function (err) {
          lastErr = err;
          return step(i + 1);
        });
      }

      return step(0).catch(function (err) {
        // 各档都失败，但之前有一档给过试听：把试听交出去，好过整首不能放
        if (lastTrial) {
          return { res: lastTrial.res, real: lastTrial.real, actual: lastTrial.q, trial: true };
        }
        var msg = (lastErr && lastErr.message) || err.message || '取流失败';
        throw new Error('三档都取不到流：' + msg);
      }).then(function (win) {
        var res = win.res;
        var real = win.real;
        var actual = win.actual;
        var trial = win.trial;
        var obj = res && typeof res === 'object' ? res : {};
        var path = String(real).replace(/[?#].*$/, '').toLowerCase();
        var len = Number(obj.contentLength || obj.contentLengthBytes || 0);
        var mime = typeof obj.mimeType === 'string' && obj.mimeType
          ? obj.mimeType
          : (typeof obj.type === 'string' && /^(audio|video|application)\//i.test(obj.type) ? obj.type : null);
        var stream = {
          // 源显式声明优先；否则按去掉 query 的路径判，MediaServer 还会按 Content-Type 兜底
          hls: obj.hls === true || /\.m3u8$/.test(path),
          chunked: obj.chunked === true,
          contentLength: len > 0 ? len : null,
          mimeType: mime,
          expiresAt: Number(obj.expiresAt) > 0 ? Number(obj.expiresAt) : null
        };
        return mediaBase().then(function (base) {
          return {
            ok: true,
            url: real,
            // <audio> 走本地中转：平台 CDN 普遍校验 UA/Referer，直连会 403
            // Referer 由音源自己声明（网易云 / 酷狗 / 以后别家都不一样），
            // 没声明才退回网易云那个默认值
            proxy: base
              ? base + '/sr?u=' + encodeURIComponent(real) +
                '&r=' + encodeURIComponent(obj.referer || 'https://music.163.com/')
              : real,
            stream: stream,
            quality: {
              id: actual,
              requested: want,
              label: QUALITY_LABEL[actual] || actual,
              requestedLabel: QUALITY_LABEL[want] || want,
              downgraded: actual !== want,
              trial: trial,
              trialSeconds: trial ? Number(obj.duration) || 0 : 0
            }
          };
        });
      });
    },

    lyric: function (id, info) {
      var i = info || {};
      /* 曲名 / 时长 / hash 一起带进沙箱：酷狗按 hash 搜歌词会搜到别的歌，
         音源脚本要拿这些字段核对候选歌词对不对得上这首。 */
      var raw = Object.assign({}, i.raw || i);
      if (i.title) raw.title = i.title;
      if (i.duration) raw.duration = i.duration;
      if (i.id != null && raw.hash == null) raw.hash = i.id;
      if (i.id != null && raw.id == null) raw.id = i.id;
      return call(id, 'lyric', { musicInfo: raw }).then(function (res) {
        if (!res) return null;
        if (typeof res === 'string') return { lyric: res };
        return {
          lyric: res.lyric || res.lrc || '',
          tlyric: res.tlyric || '',
          lxlyric: res.lxlyric || res.yrc || '',
          credits: res.credits || null,
          language: res.language || ''
        };
      });
    },

    cover: function (id, info) {
      var i = info || {};
      var mi = { musicInfo: i.raw || i };
      function pick(res) {
        return typeof res === 'string' ? res : ((res && res.url) || '');
      }
      /* 先问音源自己的 cover（榜单/歌单只有 hash，脚本内部会去补图）；
         老脚本没有这个 action 时再退回 pic。两条都空就返回 ok:false，
         前端保留占位块，下次进页面再要。 */
      return call(id, 'cover', mi).then(function (res) {
        var url = pick(res);
        if (url) return { ok: true, url: url };
        return call(id, 'pic', mi).then(function (r2) {
          var u = pick(r2);
          return { ok: !!u, url: u };
        });
      }).catch(function () {
        return call(id, 'pic', mi).then(function (r2) {
          var u = pick(r2);
          return { ok: !!u, url: u };
        }).catch(function () {
          return { ok: false, url: '' };
        });
      });
    },

    /* -------- 账号 / 登录 -------- */

    account: function (id) {
      return call(id, 'account', {}).then(function (res) {
        if (!res || res.error) return res || null;
        /* 音源查到真实会员信息时会把补丁放 res.authPatch：
           宿主负责合进 auths 并落盘，下次启动 applyAuth 就不会再被旧 vip:false 覆盖。 */
        var a = auths[id];
        var patch = res.authPatch;
        if (a && res.loggedIn && patch) {
          var changed = a.vip !== !!patch.vip
            || (a.vipExpire || '') !== (patch.vipExpire || '')
            || !!a.svip !== !!patch.svip
            || (a.vipLabel || '') !== (patch.vipLabel || '');
          if (changed) {
            a.vip = !!patch.vip;
            a.vipExpire = patch.vipExpire || '';
            a.svip = !!patch.svip;
            a.svipLevel = Number(patch.svipLevel || 0) || 0;
            a.svipExpire = patch.svipExpire || '';
            a.vipLabel = patch.vipLabel || '';
            a.vipLevel = Number(patch.vipLevel || 0) || 0;
            persistAuth(id, a);
          }
        }
        try { delete res.authPatch; } catch (e) {}
        return normAccount(res);
      }).catch(function (err) {
        return { error: err.message };
      });
    },

    loginStatus: function (id) {
      if (id === 'spotify') {
        return native('SpotifyAuth', 'status', {}).then(function (r) {
          return normAccount(r || { supported: true, loggedIn: false });
        }).catch(function () {
          return { supported: false, loggedIn: false };
        });
      }
      return call(id, 'loginStatus', {}).then(function (res) {
        var a = auths[id];
        var patch = res && res.authPatch;
        if (a && patch) {
          var changed = a.vip !== !!patch.vip
            || (a.vipExpire || '') !== (patch.vipExpire || '')
            || !!a.svip !== !!patch.svip;
          if (changed) {
            a.vip = !!patch.vip;
            a.vipExpire = patch.vipExpire || '';
            a.svip = !!patch.svip;
            a.svipLevel = Number(patch.svipLevel || 0) || 0;
            a.svipExpire = patch.svipExpire || '';
            a.vipLabel = patch.vipLabel || '';
            a.vipLevel = Number(patch.vipLevel || 0) || 0;
            persistAuth(id, a);
          }
        }
        try { if (res) delete res.authPatch; } catch (e) {}
        return normAccount(res || { supported: true, loggedIn: false });
      }).catch(function () {
        return { supported: false, loggedIn: false };
      });
    },

    loginStart: function (id, opts) {
      if (id === 'spotify') {
        return native('SpotifyAuth', 'authStart', opts || {}).then(function (r) {
          if (!r || !r.ok || !r.url) {
            return { ok: false, error: (r && r.error) || '启动 Spotify 授权失败' };
          }
          return {
            ok: true,
            mode: 'browser',
            url: r.url,
            key: r.key || '',
            hint: '在浏览器里登录 Spotify 并点「同意」，完成后回到应用'
          };
        }).catch(function (err) {
          return { ok: false, error: String((err && err.message) || err) };
        });
      }
      return call(id, 'loginStart', opts || {}).then(function (res) {
        /* 两种二维码形态：
           text —— 音源只给「码里装什么」，宿主用内置编码器画（网易云、酷狗）；
           img  —— 平台直接下发 PNG（QQ 的 ptqrshow），原样交给界面，
                   111×111 靠 CSS 的 image-rendering:pixelated 放大也不糊。 */
        if (res && res.img) {
          return { ok: true, qr: res.img, key: res.key || '', hint: res.hint || '' };
        }
        if (!res || !res.text) return { ok: false, error: '音源没有给出二维码内容' };
        var dataUrl = '';
        try {
          dataUrl = window.QRCodeLite ? QRCodeLite.dataUrl(res.text, { scale: 8, margin: 3 }) : '';
        } catch (e) {
          return { ok: false, error: '二维码生成失败：' + e.message };
        }
        return { ok: true, qr: dataUrl, key: res.key || '', hint: res.hint || '' };
      }).catch(function (err) {
        return { ok: false, error: err.message };
      });
    },

    loginPoll: function (id, key) {
      if (id === 'spotify') {
        return native('SpotifyAuth', 'authPoll', { key: key }).then(function (r) {
          return r ? Object.assign({ ok: true }, r) : { ok: true, state: 'pending' };
        }).catch(function (err) {
          return { ok: false, error: String((err && err.message) || err) };
        });
      }
      return call(id, 'loginPoll', { key: key }).then(function (res) {
        // 扫码成功：把 token/userid 记到宿主内存，并写进原生 CookieStore 持久化。
        // 之后每次 call 都会自动带上 info.auth，音源脚本不用自己管登录态。
        if (res && res.state === 'done' && res.auth && res.auth.token) {
          auths[id] = {
            token: String(res.auth.token),
            userid: String(res.auth.userid || ''),
            nickname: String(res.auth.nickname || ''),
            vip: !!res.auth.vip,
            avatar: String(res.auth.avatar || ''),
            vipExpire: String(res.auth.vipExpire || ''),
            svip: !!res.auth.svip,
            svipLevel: Number(res.auth.svipLevel || 0) || 0,
            svipExpire: String(res.auth.svipExpire || ''),
            vipLabel: String(res.auth.vipLabel || ''),
            vipLevel: Number(res.auth.vipLevel || 0) || 0,
            guid: String(res.auth.guid || ''),
            mid: String(res.auth.mid || ''),
            dfid: String(res.auth.dfid || '')
          };
          if (res.account) res.account = normAccount(res.account);
          return persistAuth(id, res.auth).then(function () { return res; });
        }
        return res || { ok: true, state: 'pending' };
      }).catch(function (err) {
        return { ok: false, error: err.message };
      });
    },

    loginCancel: function (id, key) {
      if (id === 'spotify') {
        return native('SpotifyAuth', 'cancel', { key: key || '' }).catch(function () { return { ok: true }; });
      }
      return call(id, 'loginCancel', { key: key }).catch(function () { return true; });
    },

    logout: function (id) {
      if (id === 'spotify') {
        return native('SpotifyAuth', 'logout', {}).then(function () {
          delete auths.spotify;
          return { ok: true };
        }).catch(function (err) {
          return { ok: false, error: String((err && err.message) || err) };
        });
      }
      return call(id, 'logout', {}).then(function (res) {
        dropAuth(id);
        if (res && res.clearCookies) {
          // 登录态就是一个 MUSIC_U，清 Cookie 等于退出
          return native('Http', 'clearCookies', {}).then(function () {
            return { ok: true };
          }).catch(function () { return { ok: true }; });
        }
        return res || { ok: true };
      }).catch(function (err) {
        return { ok: false, error: err.message };
      });
    },

    /* -------- 歌单 / 喜欢 / 推荐（音源实现了才有内容） -------- */

    playlists: function (id) {
      return call(id, 'playlists', {}).then(function (res) {
        var list = Array.isArray(res) ? res : (res && res.list) || [];
        return list.map(function (p) {
          if (!p || typeof p !== 'object') return p;
          if (p.sourceId == null) p.sourceId = id;
          return p;
        });
      }).catch(function (err) {
        return [{ error: String((err && err.message) || err || '读取歌单失败'), sourceId: id }];
      });
    },

    playlistTracks: function (id, listId, page) {
      return call(id, 'playlistTracks', { id: listId, page: page || 1 }).then(function (res) {
        var rawList = Array.isArray(res) ? res : (res && (res.list || res.songs)) || [];
        var out = { ok: true, list: toSongList(rawList, id) };
        if (res && !Array.isArray(res)) {
          if (res.total != null) out.total = Number(res.total) || 0;
          if (res.hasMore != null) out.hasMore = !!res.hasMore;
          if (res.page != null) out.page = Number(res.page) || page || 1;
        }
        return out;
      }).catch(function (err) {
        return { ok: false, error: err.message, list: [] };
      });
    },

    likedSongs: function (id, page) {
      return call(id, 'liked', { page: page || 1 }).then(function (res) {
        var rawList = Array.isArray(res) ? res : (res && res.list) || [];
        var list = toSongList(rawList, id);
        var group = { sourceId: id, list: list };
        if (res && !Array.isArray(res)) {
          if (res.total != null) group.total = Number(res.total) || 0;
          if (res.hasMore != null) group.hasMore = !!res.hasMore;
        }
        return { ok: true, groups: [group] };
      }).catch(function (err) {
        return { ok: false, error: String((err && err.message) || err || '读取喜欢失败'), groups: [] };
      });
    },

    likedIds: function (id) {
      return call(id, 'liked', { idsOnly: true }).then(function (res) {
        var ids = (res && res.ids) || [];
        return { ok: true, ids: ids.map(String) };
      }).catch(function (err) {
        return { ok: false, error: String((err && err.message) || err || '读取喜欢失败'), ids: [] };
      });
    },

    likeSong: function (id, info, liked) {
      var payload = { id: (info && info.id) || '', liked: !!liked };
      if (info && info.raw) payload.raw = info.raw;
      if (info && info.title) payload.title = info.title;
      return call(id, 'like', payload).then(function (res) {
        if (res && res.ok === false) {
          return { ok: false, error: String(res.error || '同步喜欢失败') };
        }
        return { ok: !!(res && res.ok), liked: !!(res && res.liked) };
      }).catch(function (err) {
        return { ok: false, error: String((err && err.message) || err || '同步喜欢失败') };
      });
    },

    discovery: function (id) {
      return call(id, 'discovery', {}).then(function (res) {
        if (!res || res.ok === false) return { ok: false, error: (res && res.error) || '这个音源没有首页推荐' };
        var out = normalizeDiscovery(id, res);
        if (out && out.ok !== false) {
          out.sourceId = id;
          out.sourceName = out.sourceName || res.sourceName || '';
        }
        return out;
      }).catch(function (err) {
        return { ok: false, error: err.message };
      });
    },

    /** 搜索页热搜榜：返回 [{keyword, reason}]；源没实现 hot 就给空数组 */
    hot: function (id) {
      return call(id, 'hot', {}).then(function (res) {
        var arr = Array.isArray(res) ? res : [];
        return arr.map(function (x) {
          if (typeof x === 'string') return { keyword: x, reason: '' };
          return { keyword: String((x && x.keyword) || '').trim(), reason: String((x && x.reason) || '').trim() };
        }).filter(function (x) { return x.keyword; }).slice(0, 12);
      }).catch(function () {
        return [];
      });
    },

    /** 批量补封面：只补源端缓存里没有的，返回 { hash: url } */
    covers: function (id, hashes) {
      var list = Array.isArray(hashes) ? hashes.slice(0, 30).map(String) : [];
      if (!list.length) return Promise.resolve({});
      return call(id, 'covers', { hashes: list }).then(function (res) {
        return res && typeof res === 'object' ? res : {};
      }).catch(function () {
        return {};
      });
    },

    /** 单个歌单封面兜底（自建歌单接口常不回封面）：取首曲封面 */
    playlistCover: function (id, listId) {
      return call(id, 'playlistCover', { id: String(listId || '') }).then(function (res) {
        return String(res || '');
      }).catch(function () {
        return '';
      });
    },

    /* -------- 诊断 -------- */

    /** 主机侧自检：给控制台和调试脚本用 */
    debug: function (id) {
      return ensure(id).then(function (caps) {
        return { ok: true, caps: caps, spec: states[id] && states[id].spec };
      }).catch(function (err) { return { ok: false, error: err.message }; });
    }
  };

  /** 本地媒体服务的基址（端口是原生随机给的，要先就绪） */
  function mediaBase() {
    var m = window.muonium;
    if (!m) return Promise.resolve('');
    var p = m.mediaReady ? m.mediaReady() : Promise.resolve(0);
    return p.then(function () {
      return (m.__mediaBase && m.__mediaBase()) || '';
    }).catch(function () { return ''; });
  }

  /** 猜一个音源 id：优先 @name / 代码里的 platform 字段，最后退回文件名 */
  function detectId(code, meta, fileName) {
    var m = /platform\s*:\s*['"]([a-zA-Z0-9_]+)['"]/.exec(code);
    if (m) {
      var raw = m[1].toLowerCase();
      if (ID_MAP[raw]) return ID_MAP[raw];
      if (BRAND[raw]) return raw;
    }
    var n = String(meta.name || '');
    if (/网易|netease/i.test(n)) return 'netease';
    if (/酷狗|kugou/i.test(n)) return 'kugou';
    if (/QQ/i.test(n)) return 'qq';
    if (/汽水|qishui/i.test(n)) return 'qishui';
    if (/spotify/i.test(n)) return 'spotify';
    var base = String(fileName || '').replace(/\.(js|cjs)$/i, '').replace(/[^a-zA-Z0-9_]/g, '');
    return base ? base.toLowerCase() : 'source' + Date.now().toString(36);
  }

  window.__lxHost = host;
  window.LXHost = host;

  /* ---------------- 首次启动：把内置源落盘 ---------------- */

  function boot() {
    host
      .seedBuiltins()
      .then(function (all) {
        var ids = Object.keys(all || {});
        if (!ids.length) return;
        try {
          // 只在用户从没选过音源时定默认值，别覆盖已有选择
          if (window.MU && MU.state && !MU.state.sourceActive) {
            MU.state.sourceActive = all.netease ? 'netease' : ids[0];
            if (MU.store && MU.store.save) MU.store.save();
          }
        } catch (e) {}
        try {
          if (window.MU && MU.bus) MU.bus.emit('source:ready', { ids: ids });
        } catch (e) {}
      })
      .catch(function () {});
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    setTimeout(boot, 0);
  }
})();
