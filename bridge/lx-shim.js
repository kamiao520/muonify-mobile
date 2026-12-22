/* ============================================================
   lx-shim.js — LX 音源运行时垫片（纯 JS，无宿主依赖）

   LX 桌面版把自定义源脚本丢进一个 Electron 渲染进程，注入了
   globalThis.lx（request / on / send / utils.crypto / utils.buffer / utils.zlib）
   以及 Node 的 Buffer。手机上这两样都没有，这里用纯 JS 补齐：

   - request  → 交给外部 transport（Android 侧走原生 HttpPlugin 绕 CORS）
   - crypto   → AES-128/192/256（ECB/CBC/CTR）+ RSA 公钥裸加密 + MD5 + randomBytes
   - buffer   → Uint8Array 子类，补齐 Buffer 常用子集
   - zlib     → DecompressionStream / CompressionStream

   Node 里也能跑（m0/p5-crypto.test.mjs 用它对比原生 crypto 的输出），
   所以这个文件不碰 window / document，只用 globalThis。
   ============================================================ */
(function () {
  'use strict';

  var G = typeof globalThis !== 'undefined' ? globalThis : self;

  /* ==================== 字节工具 ==================== */

  var enc = new TextEncoder();
  var dec = new TextDecoder('utf-8');

  function utf8Bytes(str) { return enc.encode(String(str)); }
  function utf8Str(bytes) { return dec.decode(bytes); }

  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  function bytesToB64(bytes) {
    var out = '';
    var i = 0;
    var n = bytes.length;
    for (; i + 2 < n; i += 3) {
      var t = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      out += B64[(t >> 18) & 63] + B64[(t >> 12) & 63] + B64[(t >> 6) & 63] + B64[t & 63];
    }
    var left = n - i;
    if (left === 1) {
      var a = bytes[i] << 16;
      out += B64[(a >> 18) & 63] + B64[(a >> 12) & 63] + '==';
    } else if (left === 2) {
      var b = (bytes[i] << 16) | (bytes[i + 1] << 8);
      out += B64[(b >> 18) & 63] + B64[(b >> 12) & 63] + B64[(b >> 6) & 63] + '=';
    }
    return out;
  }

  var B64INV = (function () {
    var m = new Int16Array(256).fill(-1);
    for (var i = 0; i < B64.length; i++) m[B64.charCodeAt(i)] = i;
    m[45] = 62; // '-' url-safe
    m[95] = 63; // '_'
    return m;
  })();

  function b64ToBytes(str) {
    var s = String(str).replace(/[^A-Za-z0-9+/=_-]/g, '');
    var pad = 0;
    while (s.length % 4) { s += '='; pad++; }
    var out = [];
    for (var i = 0; i < s.length; i += 4) {
      var c0 = B64INV[s.charCodeAt(i)];
      var c1 = B64INV[s.charCodeAt(i + 1)];
      var c2 = s.charCodeAt(i + 2) === 61 ? 0 : B64INV[s.charCodeAt(i + 2)];
      var c3 = s.charCodeAt(i + 3) === 61 ? 0 : B64INV[s.charCodeAt(i + 3)];
      var t = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
      out.push((t >> 16) & 255);
      if (s.charCodeAt(i + 2) !== 61) out.push((t >> 8) & 255);
      if (s.charCodeAt(i + 3) !== 61) out.push(t & 255);
    }
    return new Uint8Array(out);
  }

  function bytesToHex(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      var h = bytes[i].toString(16);
      out += h.length === 1 ? '0' + h : h;
    }
    return out;
  }

  function hexToBytes(hex) {
    var s = String(hex).replace(/[^0-9a-fA-F]/g, '');
    if (s.length % 2) s = '0' + s;
    var out = new Uint8Array(s.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
    return out;
  }

  /** 拉丁 1 字符串 → 字节。Node 里 Buffer.from(str, 'binary') 的等价物 */
  function binaryToBytes(str) {
    var s = String(str);
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 255;
    return out;
  }

  function bytesToBinary(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i += 8192) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    }
    return out;
  }

  function concatBytes(list) {
    var total = 0, i;
    for (i = 0; i < list.length; i++) total += list[i].length;
    var out = new Uint8Array(total);
    var off = 0;
    for (i = 0; i < list.length; i++) {
      out.set(list[i], off);
      off += list[i].length;
    }
    return out;
  }

  /* ==================== Buffer 子集 ==================== */

  function Buf(input, encName) {
    if (input instanceof Buf) return input;
    var bytes = toBytes(input, encName);
    var b = new Uint8Array(bytes);
    Object.setPrototypeOf(b, Buf.prototype);
    return b;
  }
  Buf.prototype = Object.create(Uint8Array.prototype);
  Buf.prototype.constructor = Buf;

  function toBytes(input, encName) {
    if (input == null) return new Uint8Array(0);
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (Array.isArray(input)) return new Uint8Array(input);
    var e = (encName || 'utf8').toLowerCase();
    if (e === 'hex') return hexToBytes(input);
    if (e === 'base64') return b64ToBytes(input);
    if (e === 'binary' || e === 'latin1') return binaryToBytes(input);
    return utf8Bytes(input);
  }

  Buf.prototype.toString = function (encName, start, end) {
    var view = start == null ? this : this.subarray(start, end);
    var e = (encName || 'utf8').toLowerCase();
    if (e === 'hex') return bytesToHex(view);
    if (e === 'base64') return bytesToB64(view);
    if (e === 'binary' || e === 'latin1') return bytesToBinary(view);
    return utf8Str(view);
  };
  Buf.prototype.slice = function (a, b) {
    var v = Uint8Array.prototype.slice.call(this, a, b);
    return Buf.from(v);
  };
  Buf.prototype.subarray = function (a, b) {
    var v = Uint8Array.prototype.subarray.call(this, a, b);
    Object.setPrototypeOf(v, Buf.prototype);
    return v;
  };
  Buf.prototype.equals = function (other) {
    var o = toBytes(other);
    if (o.length !== this.length) return false;
    for (var i = 0; i < this.length; i++) if (this[i] !== o[i]) return false;
    return true;
  };
  Buf.isBuffer = function (x) { return x instanceof Uint8Array; };
  Buf.from = function (input, encName) { return Buf(input, encName); };
  Buf.alloc = function (n, fill) {
    var b = Buf(new Uint8Array(n));
    if (fill != null) b.fill(fill);
    return b;
  };
  Buf.concat = function (list, total) {
    var parts = [];
    for (var i = 0; i < list.length; i++) parts.push(toBytes(list[i]));
    var all = concatBytes(parts);
    if (typeof total === 'number' && total > 0) return Buf(all.subarray(0, total));
    return Buf(all);
  };
  Buf.byteLength = function (str, encName) { return toBytes(str, encName).length; };
  Buf.isEncoding = function () { return true; };

  /* ==================== MD5 ==================== */

  function safeAdd(x, y) {
    var lsw = (x & 0xffff) + (y & 0xffff);
    var msw = (x >> 16) + (y >> 16) + (lsw >> 16);
    return (msw << 16) | (lsw & 0xffff);
  }
  function rotl(num, cnt) { return (num << cnt) | (num >>> (32 - cnt)); }
  function cmn(q, a, b, x, s, t) { return safeAdd(rotl(safeAdd(safeAdd(a, q), safeAdd(x, t)), s), b); }
  function ff(a, b, c, d, x, s, t) { return cmn((b & c) | (~b & d), a, b, x, s, t); }
  function gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & ~d), a, b, x, s, t); }
  function hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t); }
  function ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | ~d), a, b, x, s, t); }

  function md5Words(words, len) {
    words[len >> 5] |= 0x80 << (len % 32);
    words[(((len + 64) >>> 9) << 4) + 14] = len;

    var a = 1732584193, b = -271733879, c = -1732584194, d = 271733878;
    for (var i = 0; i < words.length; i += 16) {
      var oa = a, ob = b, oc = c, od = d;
      a = ff(a, b, c, d, words[i], 7, -680876936);
      d = ff(d, a, b, c, words[i + 1], 12, -389564586);
      c = ff(c, d, a, b, words[i + 2], 17, 606105819);
      b = ff(b, c, d, a, words[i + 3], 22, -1044525330);
      a = ff(a, b, c, d, words[i + 4], 7, -176418897);
      d = ff(d, a, b, c, words[i + 5], 12, 1200080426);
      c = ff(c, d, a, b, words[i + 6], 17, -1473231341);
      b = ff(b, c, d, a, words[i + 7], 22, -45705983);
      a = ff(a, b, c, d, words[i + 8], 7, 1770035416);
      d = ff(d, a, b, c, words[i + 9], 12, -1958414417);
      c = ff(c, d, a, b, words[i + 10], 17, -42063);
      b = ff(b, c, d, a, words[i + 11], 22, -1990404162);
      a = ff(a, b, c, d, words[i + 12], 7, 1804603682);
      d = ff(d, a, b, c, words[i + 13], 12, -40341101);
      c = ff(c, d, a, b, words[i + 14], 17, -1502002290);
      b = ff(b, c, d, a, words[i + 15], 22, 1236535329);

      a = gg(a, b, c, d, words[i + 1], 5, -165796510);
      d = gg(d, a, b, c, words[i + 6], 9, -1069501632);
      c = gg(c, d, a, b, words[i + 11], 14, 643717713);
      b = gg(b, c, d, a, words[i], 20, -373897302);
      a = gg(a, b, c, d, words[i + 5], 5, -701558691);
      d = gg(d, a, b, c, words[i + 10], 9, 38016083);
      c = gg(c, d, a, b, words[i + 15], 14, -660478335);
      b = gg(b, c, d, a, words[i + 4], 20, -405537848);
      a = gg(a, b, c, d, words[i + 9], 5, 568446438);
      d = gg(d, a, b, c, words[i + 14], 9, -1019803690);
      c = gg(c, d, a, b, words[i + 3], 14, -187363961);
      b = gg(b, c, d, a, words[i + 8], 20, 1163531501);
      a = gg(a, b, c, d, words[i + 13], 5, -1444681467);
      d = gg(d, a, b, c, words[i + 2], 9, -51403784);
      c = gg(c, d, a, b, words[i + 7], 14, 1735328473);
      b = gg(b, c, d, a, words[i + 12], 20, -1926607734);

      a = hh(a, b, c, d, words[i + 5], 4, -378558);
      d = hh(d, a, b, c, words[i + 8], 11, -2022574463);
      c = hh(c, d, a, b, words[i + 11], 16, 1839030562);
      b = hh(b, c, d, a, words[i + 14], 23, -35309556);
      a = hh(a, b, c, d, words[i + 1], 4, -1530992060);
      d = hh(d, a, b, c, words[i + 4], 11, 1272893353);
      c = hh(c, d, a, b, words[i + 7], 16, -155497632);
      b = hh(b, c, d, a, words[i + 10], 23, -1094730640);
      a = hh(a, b, c, d, words[i + 13], 4, 681279174);
      d = hh(d, a, b, c, words[i], 11, -358537222);
      c = hh(c, d, a, b, words[i + 3], 16, -722521979);
      b = hh(b, c, d, a, words[i + 6], 23, 76029189);
      a = hh(a, b, c, d, words[i + 9], 4, -640364487);
      d = hh(d, a, b, c, words[i + 12], 11, -421815835);
      c = hh(c, d, a, b, words[i + 15], 16, 530742520);
      b = hh(b, c, d, a, words[i + 2], 23, -995338651);

      a = ii(a, b, c, d, words[i], 6, -198630844);
      d = ii(d, a, b, c, words[i + 7], 10, 1126891415);
      c = ii(c, d, a, b, words[i + 14], 15, -1416354905);
      b = ii(b, c, d, a, words[i + 5], 21, -57434055);
      a = ii(a, b, c, d, words[i + 12], 6, 1700485571);
      d = ii(d, a, b, c, words[i + 3], 10, -1894986606);
      c = ii(c, d, a, b, words[i + 10], 15, -1051523);
      b = ii(b, c, d, a, words[i + 1], 21, -2054922799);
      a = ii(a, b, c, d, words[i + 8], 6, 1873313359);
      d = ii(d, a, b, c, words[i + 15], 10, -30611744);
      c = ii(c, d, a, b, words[i + 6], 15, -1560198380);
      b = ii(b, c, d, a, words[i + 13], 21, 1309151649);
      a = ii(a, b, c, d, words[i + 4], 6, -145523070);
      d = ii(d, a, b, c, words[i + 11], 10, -1120210379);
      c = ii(c, d, a, b, words[i + 2], 15, 718787259);
      b = ii(b, c, d, a, words[i + 9], 21, -343485551);

      a = safeAdd(a, oa); b = safeAdd(b, ob); c = safeAdd(c, oc); d = safeAdd(d, od);
    }
    return [a, b, c, d];
  }

  function md5(input, encName) {
    var bytes = toBytes(input, encName);
    var len = bytes.length;
    var words = new Int32Array((((len + 8) >> 6) << 4) + 16);
    for (var i = 0; i < len; i++) words[i >> 2] |= bytes[i] << ((i % 4) * 8);
    var out = md5Words(words, len * 8);
    var hex = '';
    for (var j = 0; j < 4; j++) {
      for (var k = 0; k < 4; k++) {
        var b = (out[j] >> (k * 8)) & 255;
        hex += (b < 16 ? '0' : '') + b.toString(16);
      }
    }
    return hex;
  }

  /* ==================== AES ==================== */

  var AES = (function () {
    var Sbox = new Uint8Array(256);
    var Rcon = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36, 0x6c, 0xd8, 0xab, 0x4d];

    function xtime(a) { return ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 255; }
    function mul(a, b) {
      var p = 0;
      for (var i = 0; i < 8; i++) {
        if (b & 1) p ^= a;
        var hi = a & 0x80;
        a = (a << 1) & 255;
        if (hi) a ^= 0x1b;
        b >>= 1;
      }
      return p;
    }
    (function build() {
      for (var i = 0; i < 256; i++) {
        // GF(2^8) 上的乘法逆元：a^254
        var inv = 1, base = i, e = 254;
        // 快速幂
        var r = 1;
        base = i;
        while (e) {
          if (e & 1) r = mul(r, base);
          base = mul(base, base);
          e >>= 1;
        }
        inv = i === 0 ? 0 : r;
        var s = inv;
        for (var k = 1; k <= 4; k++) s ^= ((inv << k) | (inv >> (8 - k))) & 255;
        Sbox[i] = s ^ 0x63;
      }
    })();

    function expandKey(key) {
      var nk = key.length / 4;
      var nr = nk + 6;
      var words = 4 * (nr + 1);
      var w = new Uint8Array(words * 4);
      w.set(key);
      for (var i = nk; i < words; i++) {
        var t = [w[(i - 1) * 4], w[(i - 1) * 4 + 1], w[(i - 1) * 4 + 2], w[(i - 1) * 4 + 3]];
        if (i % nk === 0) {
          t = [Sbox[t[1]] ^ Rcon[i / nk - 1], Sbox[t[2]], Sbox[t[3]], Sbox[t[0]]];
        } else if (nk > 6 && i % nk === 4) {
          t = [Sbox[t[0]], Sbox[t[1]], Sbox[t[2]], Sbox[t[3]]];
        }
        for (var j = 0; j < 4; j++) w[i * 4 + j] = w[(i - nk) * 4 + j] ^ t[j];
      }
      return { roundKeys: w, rounds: nr };
    }

    function encryptBlock(input, ks) {
      var s = new Uint8Array(input);
      var rk = ks.roundKeys;
      var nr = ks.rounds;
      var i, r;

      for (i = 0; i < 16; i++) s[i] ^= rk[i];

      for (r = 1; r <= nr; r++) {
        // SubBytes
        for (i = 0; i < 16; i++) s[i] = Sbox[s[i]];
        // ShiftRows（状态按列优先：s[r + 4c]）
        var t = s.slice();
        for (var row = 1; row < 4; row++) {
          for (var col = 0; col < 4; col++) {
            s[row + 4 * col] = t[row + 4 * ((col + row) % 4)];
          }
        }
        // MixColumns（最后一轮不做）
        if (r !== nr) {
          for (var c = 0; c < 4; c++) {
            var a0 = s[4 * c], a1 = s[4 * c + 1], a2 = s[4 * c + 2], a3 = s[4 * c + 3];
            s[4 * c] = xtime(a0) ^ (xtime(a1) ^ a1) ^ a2 ^ a3;
            s[4 * c + 1] = a0 ^ xtime(a1) ^ (xtime(a2) ^ a2) ^ a3;
            s[4 * c + 2] = a0 ^ a1 ^ xtime(a2) ^ (xtime(a3) ^ a3);
            s[4 * c + 3] = (xtime(a0) ^ a0) ^ a1 ^ a2 ^ xtime(a3);
          }
        }
        for (i = 0; i < 16; i++) s[i] ^= rk[r * 16 + i];
      }
      return s;
    }

    function pkcs7(bytes) {
      var pad = 16 - (bytes.length % 16);
      var out = new Uint8Array(bytes.length + pad);
      out.set(bytes);
      out.fill(pad, bytes.length);
      return out;
    }

    /** mode: 'ecb' | 'cbc' | 'ctr'（大小写不敏感；也接受 aes-128-cbc 这种写法） */
    function encrypt(data, modeName, key, iv) {
      var m = String(modeName || 'cbc').toLowerCase();
      var mode = m.indexOf('ecb') >= 0 ? 'ecb' : m.indexOf('ctr') >= 0 ? 'ctr' : 'cbc';
      var k = toBytes(key);
      var ks = expandKey(k);
      var input = toBytes(data);
      var vec = iv == null ? null : toBytes(iv);
      var out = new Uint8Array(mode === 'ctr' ? input.length : pkcs7(input).length);
      var block = new Uint8Array(16);

      if (mode === 'ctr') {
        var counter = new Uint8Array(16);
        if (vec) counter.set(vec.subarray(0, 16));
        for (var off = 0; off < input.length; off += 16) {
          var gamma = encryptBlock(counter, ks);
          var n = Math.min(16, input.length - off);
          for (var i = 0; i < n; i++) out[off + i] = input[off + i] ^ gamma[i];
          // 128 位大端自增
          for (var p = 15; p >= 0; p--) {
            counter[p] = (counter[p] + 1) & 255;
            if (counter[p] !== 0) break;
          }
        }
        return out;
      }

      var padded = mode === 'ecb' ? pkcs7(input) : pkcs7(input);
      if (mode === 'cbc') {
        if (!vec) throw new Error('aes-cbc 需要 iv');
        block.set(vec.subarray(0, 16));
      }
      for (var b = 0; b < padded.length; b += 16) {
        if (mode === 'cbc') {
          for (var j = 0; j < 16; j++) block[j] ^= padded[b + j];
          block = encryptBlock(block, ks);
        } else {
          block = encryptBlock(padded.subarray(b, b + 16), ks);
        }
        out.set(block, b);
      }
      return out;
    }

    return { encrypt: encrypt };
  })();

  /* ==================== RSA（公钥裸加密，PKCS1 no padding） ==================== */

  function pemToDer(pem) {
    var s = String(pem);
    var body = s.indexOf('-----') >= 0 ? s.replace(/-----[^-]*-----/g, '') : s;
    return b64ToBytes(body.replace(/[\s\r\n]/g, ''));
  }

  function readTLV(der, off) {
    var tag = der[off];
    var len = der[off + 1];
    var p = off + 2;
    if (len & 0x80) {
      var n = len & 0x7f;
      len = 0;
      for (var i = 0; i < n; i++) len = len * 256 + der[p++];
    }
    return { tag: tag, len: len, start: p, end: p + len, next: p + len };
  }

  function bytesToBigInt(bytes) {
    var hex = '0x0';
    for (var i = 0; i < bytes.length; i++) {
      var h = bytes[i].toString(16);
      hex += h.length === 1 ? '0' + h : h;
    }
    return BigInt(hex);
  }

  function bigIntToBytes(n, size) {
    var hex = n.toString(16);
    if (hex.length % 2) hex = '0' + hex;
    var bytes = hexToBytes(hex);
    if (bytes.length >= size) return bytes.subarray(bytes.length - size);
    var out = new Uint8Array(size);
    out.set(bytes, size - bytes.length);
    return out;
  }

  function parsePublicKey(key) {
    var der = typeof key === 'string' || key instanceof String ? pemToDer(key) : toBytes(key);
    // 两种情况：SPKI（带 AlgorithmIdentifier）或裸 PKCS#1 RSAPublicKey
    var seq = readTLV(der, 0);
    if (seq.tag !== 0x30) throw new Error('公钥不是 DER 序列');
    var first = readTLV(der, seq.start);
    var nTlv, eTlv;
    if (first.tag === 0x30) {
      // SPKI：跳过算法标识，进 BIT STRING
      var bit = readTLV(der, first.next);
      if (bit.tag !== 0x03) throw new Error('公钥缺少 BIT STRING');
      var inner = readTLV(der, bit.start + 1); // 跳过 unused-bits 字节
      nTlv = readTLV(der, inner.start);
      eTlv = readTLV(der, nTlv.next);
    } else if (first.tag === 0x02) {
      nTlv = first;
      eTlv = readTLV(der, nTlv.next);
    } else {
      throw new Error('看不懂的公钥结构');
    }
    return {
      n: bytesToBigInt(der.subarray(nTlv.start, nTlv.end)),
      e: bytesToBigInt(der.subarray(eTlv.start, eTlv.end)),
      size: nTlv.len - (der[nTlv.start] === 0 ? 1 : 0)
    };
  }

  function modPow(base, exp, mod) {
    var r = BigInt(1);
    var b = base % mod;
    var e = exp;
    while (e > BigInt(0)) {
      if (e & BigInt(1)) r = (r * b) % mod;
      b = (b * b) % mod;
      e >>= BigInt(1);
    }
    return r;
  }

  var keyCache = new Map();

  function rsaEncrypt(buffer, key) {
    var id = typeof key === 'string' ? key : bytesToHex(toBytes(key).subarray(0, 40));
    var parsed = keyCache.get(id);
    if (!parsed) {
      parsed = parsePublicKey(key);
      keyCache.set(id, parsed);
    }
    var input = toBytes(buffer);
    if (input.length > parsed.size) throw new Error('RSA 明文超过密钥长度');
    var m = bytesToBigInt(input);
    var c = modPow(m, parsed.e, parsed.n);
    return Buf(bigIntToBytes(c, parsed.size));
  }

  /* ==================== zlib ==================== */

  function streamThrough(bytes, transform) {
    return new Promise(function (resolve, reject) {
      try {
        var stream = new Blob([bytes]).stream().pipeThrough(transform);
        new Response(stream).arrayBuffer().then(function (ab) {
          resolve(Buf(new Uint8Array(ab)));
        }, reject);
      } catch (e) {
        reject(e);
      }
    });
  }

  var zlib = {
    inflate: function (buf) {
      if (typeof DecompressionStream === 'undefined') return Promise.reject(new Error('当前环境不支持 zlib'));
      return streamThrough(toBytes(buf), new DecompressionStream('deflate'));
    },
    inflateRaw: function (buf) {
      if (typeof DecompressionStream === 'undefined') return Promise.reject(new Error('当前环境不支持 zlib'));
      return streamThrough(toBytes(buf), new DecompressionStream('deflate-raw'));
    },
    deflate: function (data) {
      if (typeof CompressionStream === 'undefined') return Promise.reject(new Error('当前环境不支持 zlib'));
      return streamThrough(toBytes(data), new CompressionStream('deflate'));
    }
  };

  /* ==================== lx 对象 ==================== */

  var EVENT_NAMES = { request: 'request', inited: 'inited', updateAlert: 'updateAlert' };

  /**
   * 造一个 lx 全局。transport 由外部给：
   *   http({url, options}) -> Promise<{statusCode, statusMessage, headers, bodyBase64}>
   *   emit(msg)            -> 把 inited / log 之类的事件抛给宿主
   */
  function createLx(transport, meta) {
    var handlers = { request: null };
    var inited = false;
    var updateAlerted = false;
    var seq = 0;

    function request(url, options, callback) {
      if (typeof options === 'function') {
        callback = options;
        options = {};
      }
      options = options || {};
      var id = 'h' + (++seq);
      var body = options.body;
      var payload = {
        method: String(options.method || 'get').toUpperCase(),
        headers: options.headers || null,
        timeout: options.timeout || 20000
      };
      /* QQ 扫码那类流程要从 302 的 Location 里取 code / 要读 Set-Cookie 里的
         p_skey，必须能关掉自动跟随。LX 标准没有这个选项，宿主默认跟，
         这里只把「显式关掉」传下去，不改变其它源的行为。 */
      if (options.followRedirects === false) payload.followRedirects = false;
      if (body != null) {
        if (typeof body === 'string') payload.body = body;
        else payload.bodyBase64 = bytesToB64(toBytes(body));
      } else if (options.form) {
        payload.form = options.form;
      } else if (options.formData) {
        payload.form = options.formData;
      }
      if (callback) transport.pending[id] = callback;
      transport.http(id, String(url), payload);
      return function abort() {};
    }

    function send(eventName, data) {
      return new Promise(function (resolve, reject) {
        if (eventName === EVENT_NAMES.inited) {
          if (inited) return reject(new Error('Script is inited'));
          inited = true;
          transport.emit({ t: 'inited', data: data });
          resolve();
          return;
        }
        if (eventName === EVENT_NAMES.updateAlert) {
          if (updateAlerted) return reject(new Error('The update alert can only be called once.'));
          updateAlerted = true;
          transport.emit({ t: 'updateAlert', data: data });
          resolve();
          return;
        }
        reject(new Error('The event is not supported: ' + eventName));
      });
    }

    function on(eventName, handler) {
      if (eventName !== EVENT_NAMES.request) {
        return Promise.reject(new Error('The event is not supported: ' + eventName));
      }
      handlers.request = handler;
      return Promise.resolve();
    }

    var lx = {
      EVENT_NAMES: EVENT_NAMES,
      version: '2.0.0',
      env: 'mobile',
      currentScriptInfo: {
        name: (meta && meta.name) || '',
        description: (meta && meta.description) || '',
        version: (meta && meta.version) || '',
        author: (meta && meta.author) || '',
        homepage: (meta && meta.homepage) || '',
        rawScript: (meta && meta.rawScript) || ''
      },
      request: request,
      send: send,
      on: on,
      utils: {
        crypto: {
          aesEncrypt: function (buffer, mode, key, iv) { return Buf(AES.encrypt(buffer, mode, key, iv)); },
          rsaEncrypt: rsaEncrypt,
          randomBytes: function (size) {
            var b = new Uint8Array(size);
            if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(b);
            else for (var i = 0; i < size; i++) b[i] = (Math.random() * 256) | 0;
            return Buf(b);
          },
          md5: function (str) { return md5(str); }
        },
        buffer: {
          from: function () { return Buf.from.apply(null, arguments); },
          bufToString: function (buf, format) {
            // 桌面版实现是 Buffer.from(buf,'binary').toString(format)
            return utf8OrFormat(binaryToBytes(buf), format);
          }
        },
        zlib: zlib
      }
    };

    return {
      lx: lx,
      handlers: handlers,
      isInited: function () { return inited; }
    };
  }

  function utf8OrFormat(bytes, format) {
    var f = (format || 'utf8').toLowerCase();
    if (f === 'hex') return bytesToHex(bytes);
    if (f === 'base64') return bytesToB64(bytes);
    if (f === 'binary' || f === 'latin1') return bytesToBinary(bytes);
    return utf8Str(bytes);
  }

  /* ==================== 导出 ==================== */

  G.LXShim = {
    Buf: Buf,
    Buffer: Buf,
    createLx: createLx,
    md5: md5,
    aesEncrypt: function (data, mode, key, iv) { return AES.encrypt(data, mode, key, iv); },
    rsaEncrypt: rsaEncrypt,
    parsePublicKey: parsePublicKey,
    bytesToB64: bytesToB64,
    b64ToBytes: b64ToBytes,
    bytesToHex: bytesToHex,
    hexToBytes: hexToBytes,
    utf8Bytes: utf8Bytes,
    utf8Str: utf8Str,
    toBytes: toBytes,
    EVENT_NAMES: EVENT_NAMES
  };
})();
