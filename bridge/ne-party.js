/* ============================================================
   ne-party.js — 网易云「一起听」房间（安卓侧实现）

   上游 electron/netease-party.js 用的是 weapi（AES-128-CBC 两层 + RSA 无填充）
   加一份 .netease-session.json。搬到手机上改了两处：

   1. 登录态不再读文件：扫码登录后 MUSIC_U 落在原生 CookieStore 里，
      这里直接问 HttpPlugin 要 cookie，登录一次两边都认。
   2. fetch 换成原生 Http 插件：页面源是 https://localhost，直连会被 CORS 挡；
      而且 weapi 必须带 Referer 和固定 UA。

   加解密复用音源沙箱那份 lx-shim（AES/RSA/MD5 已经在 P5 与 Node 原生逐字节对过）。
   ============================================================ */
(function (global) {
  'use strict';

  var S = global.LXShim;
  var BASE = 'https://music.163.com/weapi';
  var IV = '0102030405060708';
  var PRESET_KEY = '0CoJUm6Qyw8W8jud';
  var BASE62 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  var PUBLIC_KEY = [
    '-----BEGIN PUBLIC KEY-----',
    'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDgtQn2JZ34ZC28NWYpAUd98iZ3',
    '7BUrX/aKzmFbt7clFSs6sXqHauqKWqdtLkF2KexO40H1YTX8z2lSgBBOAxLsvakl',
    'V8k4cBFK9snQXE9/DDaFt6Rr7iVZMldczhC0JNgTz+SHXT6CBHuX3e9SdB1Ua44',
    'oncaTWz7OBGLbCiK45wIDAQAB',
    '-----END PUBLIC KEY-----'
  ].join('\n');
  var SHARE_BASE = 'https://st.music.163.com/listen-together/share/';
  var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

  function native(name, method, args) {
    var C = global.Capacitor;
    var P = C && C.Plugins && C.Plugins[name];
    if (!P || typeof P[method] !== 'function') {
      return Promise.reject(new Error('原生插件 ' + name + '.' + method + ' 未就绪'));
    }
    return P[method](args || {});
  }

  function b64ToText(b64) {
    if (!b64) return '';
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }

  function text(v) {
    return v === null || v === undefined ? '' : String(v);
  }

  function num(v) {
    var n = Number(v);
    return isFinite(n) ? n : 0;
  }

  /* ---------------- weapi ---------------- */

  function aesB64(plain, key) {
    var out = S.aesEncrypt(S.utf8Bytes(plain), 'cbc', S.utf8Bytes(key), S.utf8Bytes(IV));
    return S.bytesToB64(out);
  }

  function weapi(obj) {
    var plain = JSON.stringify(obj || {});
    var secret = '';
    for (var i = 0; i < 16; i++) secret += BASE62[Math.floor(Math.random() * 62)];

    var params = aesB64(aesB64(plain, PRESET_KEY), secret);

    // RSA 无填充：16 字节明文要左补零到 128 字节
    var block = new Uint8Array(128);
    var rev = secret.split('').reverse().join('');
    block.set(S.utf8Bytes(rev), 128 - 16);
    var encSecKey = S.bytesToHex(S.rsaEncrypt(block, PUBLIC_KEY));
    return { params: params, encSecKey: encSecKey };
  }

  /* ---------------- 房间 ---------------- */

  function memberList(users, ownerId) {
    return (Array.isArray(users) ? users : []).map(function (u) {
      return {
        userId: text(u && u.userId),
        nickname: text((u && u.nickname) || '网易云用户'),
        avatarUrl: text(u && u.avatarUrl),
        host: text(u && u.userId) === text(ownerId)
      };
    });
  }

  function NeteaseParty() {
    this.roomId = '';
    this.role = '';
    this.ownerId = 0;
    this.roomName = '';
    this.nickname = '';
    this.members = [];
    this.lastError = '';
    this.seq = 0;
    this._auth = null;
    this._authAt = 0;
    this._joinAt = 0;
    // 手机端有实现；界面据此决定要不要显示这个 tab
    this.available = true;
  }

  /** 登录态：原生 CookieStore 里有没有 MUSIC_U */
  NeteaseParty.prototype.auth = function (force) {
    var self = this;
    if (!force && this._auth && Date.now() - this._authAt < 8000) {
      return Promise.resolve(this._auth);
    }
    return native('Http', 'cookies', { url: 'https://music.163.com/' })
      .then(function (r) {
        var cookie = (r && r.cookie) || '';
        var map = (r && r.map) || {};
        if (!map.MUSIC_U && !/(?:^|;\s*)MUSIC_U=/.test(cookie)) {
          self._auth = null;
          self._authAt = Date.now();
          return null;
        }
        self._auth = { cookie: cookie, csrf: text(map.__csrf || '') };
        self._authAt = Date.now();
        return self._auth;
      })
      .catch(function () {
        return null;
      });
  };

  NeteaseParty.prototype.post = function (apiPath, data) {
    var self = this;
    return this.auth().then(function (auth) {
      if (!auth) throw new Error('需要先登录网易云账号');

      var enc = weapi(data || {});
      var url = BASE + apiPath +
        (apiPath.indexOf('?') >= 0 ? '&' : '?') +
        'csrf_token=' + encodeURIComponent(auth.csrf);
      var body = 'params=' + encodeURIComponent(enc.params) +
        '&encSecKey=' + encodeURIComponent(enc.encSecKey);

      return native('Http', 'request', {
        url: url,
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: 'https://music.163.com',
          'User-Agent': UA,
          Cookie: auth.cookie
        },
        body: body,
        timeout: 15000,
        followRedirects: true
      }).then(function (res) {
        var raw = b64ToText(res && res.bodyBase64);
        var json;
        try {
          json = JSON.parse(raw);
        } catch (e) {
          throw new Error('网易云返回了非 JSON（HTTP ' + ((res && res.status) || 0) + '）');
        }
        /* 301 = 没登录 / 登录态过期，-462 = 触发风控。
           两种情况都要把 cookie 缓存作废，否则接下来几十秒会一直拿着旧态重试，
           报出来的错误也会串成「风控」，把真正的原因盖掉。 */
        if (json && json.code === 301) {
          self._auth = null;
          throw new Error('登录态已失效，到音源面板重新扫码登录');
        }
        if (json && json.code === -462) {
          self._auth = null;
          throw new Error('请求被网易云风控拦截，过一会儿再试');
        }
        if (json && json.code !== undefined && json.code !== 200 && json.code !== 201) {
          throw new Error(text(json.message || json.msg) || ('网易云接口返回 ' + json.code));
        }
        return json;
      });
    });
  };

  NeteaseParty.prototype.invite = function () {
    if (!this.roomId) return '';
    return 'netease:' + this.roomId + ':' + this.ownerId;
  };

  NeteaseParty.prototype.shareUrl = function (songId) {
    if (!this.roomId) return '';
    var q = 'songId=' + encodeURIComponent(text(songId || '')) +
      '&roomId=' + encodeURIComponent(this.roomId) +
      '&inviterId=' + encodeURIComponent(text(this.ownerId));
    return SHARE_BASE + '?' + q;
  };

  NeteaseParty.prototype.status = function () {
    var self = this;
    return this.auth(true).then(function (auth) {
      return {
        loggedIn: !!auth,
        nickname: self.nickname || '',
        inRoom: !!self.roomId,
        roomId: self.roomId,
        role: self.role,
        roomName: self.roomName,
        invite: self.invite(),
        shareUrl: self.shareUrl(),
        error: self.lastError
      };
    });
  };

  NeteaseParty.prototype.create = function (start) {
    var self = this;
    var opts = start || {};
    return this.post('/listen/together/room/create', { refer: 'songplay_more' })
      .then(function (root) {
        var info = root && root.data && root.data.roomInfo;
        var roomId = text(info && info.roomId);
        if (!roomId) throw new Error((root && root.message) || '建房没有拿到房间号');

        self.roomId = roomId;
        self.role = 'host';
        self.ownerId = num(info.creatorId);
        self.roomName = text(opts.name || '一起听房间').slice(0, 30);
        self.members = memberList(info.roomUsers, self.ownerId);
        self.nickname = text(
          (info.roomUsers && info.roomUsers[0] && info.roomUsers[0].nickname) || self.nickname
        );
        self.lastError = '';
        self.seq = 0;

        var songId = num(opts.songId);
        var songs = (Array.isArray(opts.songs) ? opts.songs : []).map(num).filter(Boolean);

        // 歌单和播放状态分开推：任一步失败都不该让建房整个失败，
        // 房间已经开出来了，对面进来照样能看到人。
        var chain = Promise.resolve();
        if (songs.length || songId) {
          chain = chain.then(function () {
            return self.sync(songs.length ? songs : [songId]).catch(function (e) {
              console.warn('[ne-party] 初始化歌单失败：' + (e && e.message));
            });
          });
        }
        if (songId) {
          chain = chain.then(function () {
            return self.command({
              type: 'GOTO',
              progress: Math.max(0, num(opts.progress)),
              playing: opts.playing !== false,
              formerSongId: 0,
              targetSongId: songId
            }).catch(function (e) {
              console.warn('[ne-party] 初始化播放状态失败：' + (e && e.message));
            });
          });
        }

        return chain.then(function () {
          return {
            ok: true,
            roomId: self.roomId,
            invite: self.invite(),
            shareUrl: self.shareUrl(songId),
            name: self.roomName
          };
        });
      })
      .catch(function (err) {
        self.lastError = (err && err.message) || String(err);
        return { ok: false, error: self.lastError };
      });
  };

  NeteaseParty.prototype.parseInvite = function (invite) {
    var raw = text(invite).trim();
    if (!raw) return { roomId: '', inviterId: 0 };
    if (raw.indexOf('netease:') === 0) {
      var parts = raw.split(':');
      return { roomId: text(parts[1]), inviterId: num(parts[2]) };
    }
    if (/^https?:\/\//i.test(raw)) {
      var m = /[?&]roomId=([^&#]+)/.exec(raw);
      var i = /[?&]inviterId=([^&#]+)/i.exec(raw);
      return {
        roomId: m ? decodeURIComponent(m[1]) : '',
        inviterId: i ? num(decodeURIComponent(i[1])) : 0
      };
    }
    // 纯数字也认，房主 ID 从房间信息里补
    if (/^\d{6,}$/.test(raw)) return { roomId: raw, inviterId: 0 };
    return { roomId: '', inviterId: 0 };
  };

  NeteaseParty.prototype.join = function (invite) {
    var self = this;
    var parsed = this.parseInvite(invite);
    if (!parsed.roomId) {
      return Promise.resolve({ ok: false, error: '认不出房间号，粘贴网易云一起听邀请码或链接' });
    }
    if (!parsed.inviterId) {
      return Promise.resolve({ ok: false, error: '邀请码缺少房主 ID，让房主复制完整邀请码' });
    }
    return this.post('/listen/together/play/invitation/accept', {
      refer: 'inbox_invite',
      roomId: parsed.roomId,
      inviterId: parsed.inviterId
    }).then(function (root) {
      if (root && root.code !== undefined && root.code !== 200) {
        throw new Error(text(root.message) || '加入房间失败');
      }
      self.roomId = parsed.roomId;
      self.role = 'guest';
      self.ownerId = parsed.inviterId;
      self.roomName = '一起听房间';
      self.members = [];
      self.lastError = '';
      self.seq = 0;
      self._joinAt = Date.now();
      // accept 之后服务端状态有一两秒延迟，先返回本地房间，让界面开始轮询
      return {
        ok: true,
        roomId: self.roomId,
        invite: self.invite(),
        shareUrl: self.shareUrl(),
        state: { ok: true, inRoom: true, members: [], playCommand: null, playlistIds: [] }
      };
    }).catch(function (err) {
      self.lastError = (err && err.message) || String(err);
      return { ok: false, error: self.lastError };
    });
  };

  NeteaseParty.prototype.leave = function () {
    var self = this;
    var roomId = this.roomId;
    var wasHost = this.role === 'host';
    this.roomId = '';
    this.role = '';
    this.ownerId = 0;
    this.roomName = '';
    this.members = [];
    this.lastError = '';
    if (!roomId || !wasHost) return Promise.resolve({ ok: true });
    return this.post('/listen/together/end/v2', { roomId: roomId })
      .then(function () { return { ok: true }; })
      .catch(function (err) {
        console.warn('[ne-party] 解散房间失败：' + (err && err.message));
        return { ok: true };
      });
  };

  NeteaseParty.prototype.state = function () {
    var self = this;
    if (!this.roomId) return Promise.resolve({ ok: true, inRoom: false });

    return this.post('/listen/together/status/get', {}).then(function (root) {
      var data = (root && root.data) || {};
      if (!data.inRoom) {
        // 房客刚 accept 时服务端有延迟，给 4 秒宽限，别刚进来就被判「房间结束」
        if (self.role === 'guest' && Date.now() - (self._joinAt || 0) < 4000) {
          return {
            ok: true, inRoom: true, roomId: self.roomId, role: self.role,
            members: self.members, playCommand: null, playlistIds: []
          };
        }
        var ended = self.role === 'host';
        self.roomId = '';
        self.role = '';
        self.members = [];
        return { ok: true, inRoom: false, ended: ended };
      }

      var info = data.roomInfo || {};
      self.ownerId = num(info.creatorId) || self.ownerId;
      self.members = memberList(info.roomUsers, self.ownerId);
      self.nickname = text(
        (info.roomUsers && info.roomUsers[0] && info.roomUsers[0].nickname) || self.nickname
      );

      return self.post('/listen/together/sync/playlist/get', { roomId: self.roomId })
        .then(function (pl) {
          var body = (pl && pl.data) || {};
          var display = body.playlist && body.playlist.displayList;
          var random = body.playlist && body.playlist.randomList;
          var ids = (display && Array.isArray(display.result) && display.result) ||
            (random && Array.isArray(random.result) && random.result) || [];
          return {
            ok: true,
            inRoom: true,
            roomId: self.roomId,
            role: self.role,
            members: self.members,
            playCommand: body.playCommand || null,
            playlistIds: ids.map(text).filter(Boolean)
          };
        })
        .catch(function () {
          // 刚建好还没同步歌单时这里会失败，不影响成员显示
          return {
            ok: true, inRoom: true, roomId: self.roomId, role: self.role,
            members: self.members, playCommand: null, playlistIds: []
          };
        });
    }).catch(function (err) {
      self.lastError = (err && err.message) || String(err);
      return { ok: false, error: self.lastError };
    });
  };

  NeteaseParty.prototype.sync = function (ids) {
    var songIds = (Array.isArray(ids) ? ids : []).map(num).filter(Boolean);
    if (!this.roomId || !songIds.length) return Promise.resolve({ ok: true });
    var playlistParam = JSON.stringify({
      commandType: 'REPLACE',
      version: [{ userId: this.ownerId, version: ++this.seq }],
      anchorSongId: '',
      anchorPosition: -1,
      randomList: songIds,
      displayList: songIds
    });
    return this.post('/listen/together/sync/list/command/report', {
      roomId: this.roomId,
      playlistParam: playlistParam
    }).then(function () { return { ok: true }; });
  };

  NeteaseParty.prototype.command = function (cmd) {
    if (!this.roomId) return Promise.resolve({ ok: false, error: '还没有加入房间' });
    var c = cmd || {};
    var targetSongId = num(c.targetSongId);
    if (!targetSongId) return Promise.resolve({ ok: false, error: '没有目标歌曲' });
    var commandInfo = JSON.stringify({
      commandType: text(c.type || 'GOTO'),
      progress: Math.max(0, num(c.progress)),
      playStatus: c.playing === false ? 'PAUSE' : 'PLAY',
      formerSongId: text(num(c.formerSongId)),
      targetSongId: text(targetSongId),
      clientSeq: ++this.seq
    });
    return this.post('/listen/together/play/command/report', {
      roomId: this.roomId,
      commandInfo: commandInfo
    }).then(function () { return { ok: true }; });
  };

  NeteaseParty.prototype.heartbeat = function (data) {
    if (!this.roomId) return Promise.resolve({ ok: false, error: '还没有加入房间' });
    var d = data || {};
    return this.post('/listen/together/heartbeat', {
      roomId: this.roomId,
      songId: num(d.songId),
      playStatus: d.playing === false ? 'PAUSE' : 'PLAY',
      progress: Math.max(0, num(d.progress))
    }).then(function () { return { ok: true }; });
  };

  NeteaseParty.prototype.details = function (ids) {
    var list = [];
    (Array.isArray(ids) ? ids : []).forEach(function (id) {
      var n = num(id);
      if (n && list.indexOf(n) < 0) list.push(n);
    });
    list = list.slice(0, 50);
    if (!list.length) return Promise.resolve({ ok: true, songs: [] });

    return this.post('/v3/song/detail', {
      c: JSON.stringify(list.map(function (id) { return { id: id }; }))
    }).then(function (root) {
      var songs = (Array.isArray(root && root.songs) ? root.songs : []).map(function (s) {
        return {
          id: text(s.id),
          title: text(s.name),
          artist: (Array.isArray(s.ar) ? s.ar : []).map(function (a) { return text(a && a.name); })
            .filter(Boolean).join(' / '),
          album: text(s.al && s.al.name),
          duration: num(s.dt) / 1000,
          cover: text(s.al && s.al.picUrl),
          raw: s
        };
      });
      return { ok: true, songs: songs };
    }).catch(function (err) {
      return { ok: false, songs: [], error: (err && err.message) || String(err) };
    });
  };

  global.NeteaseParty = NeteaseParty;
})(window);
