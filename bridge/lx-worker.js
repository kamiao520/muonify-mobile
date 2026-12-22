/* ============================================================
   lx-worker.js — 一个音源一个 Worker，这里只做「宿主 ⇄ 垫片」的搬运

   为什么要 Worker：
   1. 音源脚本是第三方代码，跑在页面主线程上崩一次整个界面就白屏；
   2. request 可能几百毫秒，主线程不能被占；
   3. 一个源一个 Worker 天然做了隔离，各自的全局变量互不污染。

   协议（父 → 子）：
     { t:'init', code, meta }        装载脚本
     { t:'req', id, payload }        派发一次 action
     { t:'http-res', id, res }       原生 HTTP 的回包
   （子 → 父）：
     { t:'ready' } / { t:'inited', data } / { t:'init-error', error }
     { t:'res', id, ok, data, error }
     { t:'http', id, url, options }
     { t:'log', level, msg }
   ============================================================ */
(function () {
  'use strict';

  /* 垫片是同一个 origin 下的普通脚本，importScripts 走 CSP 的 'self'，不需要 eval */
  importScripts('lx-shim.js');

  var Shim = self.LXShim;
  var post = function (m) { self.postMessage(m); };

  function log(level, msg) {
    post({ t: 'log', level: level, msg: String(msg).slice(0, 500) });
  }

  /* ---------------- 传输层 ---------------- */

  var pending = Object.create(null);   // httpId -> callback
  var installed = false;
  var transport = {
    pending: pending,
    http: function (id, url, options) {
      post({ t: 'http', id: id, url: url, options: options });
    },
    emit: function (msg) {
      post(msg);
    }
  };

  var runtime = null;   // { lx, handlers, isInited }

  /* ---------------- HTTP 回包 → LX 的 callback 形状 ---------------- */

  function onHttpRes(msg) {
    var cb = pending[msg.id];
    delete pending[msg.id];
    if (typeof cb !== 'function') return;

    if (msg.error) {
      try { cb.call(null, new Error(msg.error), null, null); } catch (e) { log('error', e && e.message); }
      return;
    }

    var bytes = Shim.b64ToBytes(msg.bodyBase64 || '');
    // 对齐桌面版：body 先是 utf8 文本，能解析成 JSON 就给对象
    var text = Shim.utf8Str(bytes);
    var body = text;
    if (text && (text.charAt(0) === '{' || text.charAt(0) === '[')) {
      try { body = JSON.parse(text); } catch (e) { body = text; }
    }
    var resp = {
      statusCode: msg.status,
      statusMessage: msg.statusMessage || '',
      headers: msg.headers || {},
      bytes: bytes.length,
      body: body,
      raw: text,
      /* 二进制响应（二维码 PNG、封面图）经 utf8Str 之后不可逆，
         原样留一份 base64 给需要的音源自己转。JSON 响应下这个字段
         只是字符串引用，不额外占内存。 */
      bodyBase64: msg.bodyBase64 || ''
    };
    try {
      cb.call(null, null, resp, body);
    } catch (e) {
      log('error', '回调里抛错：' + (e && e.message));
    }
  }

  /* ---------------- 装载脚本 ---------------- */

  function install(msg) {
    if (installed) {
      post({ t: 'init-error', error: '脚本已装载' });
      return;
    }
    installed = true;

    var meta = msg.meta || {};
    runtime = Shim.createLx(transport, {
      name: meta.name,
      description: meta.description,
      version: meta.version,
      author: meta.author,
      homepage: meta.homepage,
      rawScript: msg.code
    });

    // 脚本里普遍这么写：const { EVENT_NAMES, request, on, send, utils } = globalThis.lx
    self.lx = runtime.lx;
    self.Buffer = Shim.Buffer;
    self.process = self.process || { env: {}, platform: 'android', version: '' };
    self.global = self;
    self.require = function (name) {
      if (name === 'crypto') {
        return {
          createHash: function () {
            var acc = '';
            return {
              update: function (v) { acc += typeof v === 'string' ? v : Shim.utf8Str(Shim.toBytes(v)); return this; },
              digest: function (fmt) {
                var hex = Shim.md5(acc);
                return fmt === 'hex' ? hex : Shim.Buf(Shim.hexToBytes(hex));
              }
            };
          }
        };
      }
      throw new Error('手机端没有 Node 的 ' + name + ' 模块');
    };

    try {
      // 用 blob 让脚本在全局作用域执行（和桌面版一致：顶层 const 是全局词法绑定）。
      // CSP 若不允许 blob:，退回到 Function 包裹（等价于桌面版的 webFrame.executeJavaScript）。
      var url = URL.createObjectURL(new Blob([msg.code], { type: 'text/javascript' }));
      try {
        importScripts(url);
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      try {
        (0, eval)(msg.code);
      } catch (e2) {
        post({ t: 'init-error', error: String((e2 && e2.message) || e2 || err) });
        return;
      }
    }

    if (!runtime.isInited()) {
      // 老格式脚本可能只注册 request 不发 inited；给一拍再看
      setTimeout(function () {
        if (!runtime.isInited()) {
          post({
            t: 'init-error',
            error: '脚本没有调用 send(EVENT_NAMES.inited)，不是合法的 LX 音源'
          });
        }
      }, 800);
    }
  }

  /* ---------------- 派发 action ---------------- */

  function handleRequest(msg) {
    if (!runtime) {
      post({ t: 'res', id: msg.id, ok: false, error: '沙箱还没装载' });
      return;
    }
    var handler = runtime.handlers.request;
    if (typeof handler !== 'function') {
      post({ t: 'res', id: msg.id, ok: false, error: '脚本没有注册 request 事件' });
      return;
    }

    var result;
    try {
      result = handler.call(null, msg.payload);
    } catch (e) {
      post({ t: 'res', id: msg.id, ok: false, error: String((e && e.message) || e) });
      return;
    }

    Promise.resolve(result).then(function (value) {
      post({ t: 'res', id: msg.id, ok: true, data: normalize(value) });
    }, function (e) {
      post({ t: 'res', id: msg.id, ok: false, error: String((e && e.message) || e) });
    });
  }

  /** postMessage 只认结构化克隆能过的东西：Buffer 转 base64，其余原样 */
  function normalize(value) {
    if (value == null) return null;
    if (value instanceof Uint8Array) {
      return { __buf: Shim.bytesToB64(value) };
    }
    if (Array.isArray(value)) {
      return value.map(normalize);
    }
    if (typeof value === 'object') {
      var out = {};
      for (var k in value) {
        if (!Object.prototype.hasOwnProperty.call(value, k)) continue;
        var v = value[k];
        out[k] = v instanceof Uint8Array ? { __buf: Shim.bytesToB64(v) } : v;
      }
      return out;
    }
    return value;
  }

  /* ---------------- 入口 ---------------- */

  /* 脚本里的异步错误（版本检查、初始化请求）经常是「发出去就不管」的 Promise，
     不接住的话宿主只能干等到超时，报「音源加载超时」等于什么都没说。 */
  function onGlobalError(name, fn) {
    try {
      if (typeof self.addEventListener === 'function') self.addEventListener(name, fn);
    } catch (e) {}
  }

  onGlobalError('unhandledrejection', function (ev) {
    var reason = ev && ev.reason;
    var msg = (reason && (reason.message || reason.msg)) || String(reason || '未知错误');
    if (runtime && !runtime.isInited()) post({ t: 'init-error', error: msg.slice(0, 300) });
    else log('error', '未捕获的异步错误：' + msg.slice(0, 300));
  });
  onGlobalError('error', function (ev) {
    var msg = (ev && ev.message) || '脚本运行出错';
    if (runtime && !runtime.isInited()) post({ t: 'init-error', error: msg.slice(0, 300) });
    else log('error', msg.slice(0, 300));
  });

  self.onmessage = function (e) {
    var msg = e.data || {};
    try {
      if (msg.t === 'init') install(msg);
      else if (msg.t === 'req') handleRequest(msg);
      else if (msg.t === 'http-res') onHttpRes(msg);
      else if (msg.t === 'ping') post({ t: 'pong' });
    } catch (err) {
      log('error', 'worker 内部错误：' + ((err && err.stack) || err));
    }
  };

  post({ t: 'ready' });
})();
