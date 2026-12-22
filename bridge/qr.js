/* ============================================================
   qr.js — 纯 JS 二维码（byte 模式，版本 1–7，纠错级 M）

   为什么自己写：扫码登录要出一个二维码，而引一个 npm 包就得带
   node_modules / 打包工具进来。二维码本身是确定性的有限算法，
   自己实现 200 行就够，还能在 Node 里逐位验证（m0/p5-qr.test.mjs）。

   只做 byte 模式 + M 级：登录二维码最长也就六十来个字符，
   版本 7（122 字节）绰绰有余，再大也用不上。
   ============================================================ */
(function () {
  'use strict';

  var G = typeof globalThis !== 'undefined' ? globalThis : self;

  /* 版本 → [总码字, 每块纠错码字, 块数, 每块数据码字]（M 级） */
  var TABLE = {
    1: [26, 10, 1, 16],
    2: [44, 16, 1, 28],
    3: [70, 26, 1, 44],
    4: [100, 18, 2, 32],
    5: [134, 24, 2, 43],
    6: [172, 16, 4, 27],
    7: [196, 18, 4, 31]
  };

  /* 对齐图形中心（版本 1 没有） */
  var ALIGN = {
    1: [],
    2: [6, 18],
    3: [6, 22],
    4: [6, 26],
    5: [6, 30],
    6: [6, 34],
    7: [6, 22, 38]
  };

  /* ---------------- GF(256) ---------------- */

  var EXP = new Uint8Array(512);
  var LOG = new Uint8Array(256);
  (function () {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) EXP[j] = EXP[j - 255];
  })();

  function gmul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  function genPoly(n) {
    var g = [1];
    for (var i = 0; i < n; i++) {
      var next = new Array(g.length + 1);
      for (var k = 0; k < next.length; k++) next[k] = 0;
      for (var j = 0; j < g.length; j++) {
        next[j] ^= g[j];
        next[j + 1] ^= gmul(g[j], EXP[i]);
      }
      g = next;
    }
    return g;
  }

  function rsRemainder(data, ecLen) {
    var g = genPoly(ecLen);
    var buf = data.slice();
    for (var i = 0; i < ecLen; i++) buf.push(0);
    for (var i2 = 0; i2 < data.length; i2++) {
      var coef = buf[i2];
      if (!coef) continue;
      for (var j = 0; j < g.length; j++) buf[i2 + j] ^= gmul(g[j], coef);
    }
    return buf.slice(data.length);
  }

  /* ---------------- 数据编码 ---------------- */

  function utf8(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
  }

  function pickVersion(byteLen) {
    for (var v = 1; v <= 7; v++) {
      var cap = TABLE[v][3] * TABLE[v][2];
      var head = 4 + (v < 10 ? 8 : 16);
      if (head + byteLen * 8 <= cap * 8) return v;
    }
    throw new Error('内容太长，超过版本 7（122 字节）');
  }

  function buildCodewords(text, version) {
    var bytes = utf8(text);
    var total = TABLE[version][0];
    var ecLen = TABLE[version][1];
    var blocks = TABLE[version][2];
    var dataPer = TABLE[version][3];
    var capacity = dataPer * blocks;

    var bits = [];
    function push(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    }
    push(4, 4);                      // byte 模式
    push(bytes.length, version < 10 ? 8 : 16);
    for (var i = 0; i < bytes.length; i++) push(bytes[i], 8);

    // 终止符 + 补齐到字节
    var maxBits = capacity * 8;
    var term = Math.min(4, maxBits - bits.length);
    for (var t = 0; t < term; t++) bits.push(0);
    while (bits.length % 8) bits.push(0);

    var words = [];
    for (var b = 0; b < bits.length; b += 8) {
      var v = 0;
      for (var k = 0; k < 8; k++) v = (v << 1) | bits[b + k];
      words.push(v);
    }
    // 填充码字 0xEC / 0x11 交替
    var pad = [0xec, 0x11];
    var p = 0;
    while (words.length < capacity) words.push(pad[p++ % 2]);

    // 分块 + 纠错 + 交织
    var dataBlocks = [];
    var eccBlocks = [];
    for (var bi = 0; bi < blocks; bi++) {
      var chunk = words.slice(bi * dataPer, (bi + 1) * dataPer);
      dataBlocks.push(chunk);
      eccBlocks.push(rsRemainder(chunk, ecLen));
    }
    var out = [];
    for (var c = 0; c < dataPer; c++) {
      for (var d = 0; d < blocks; d++) out.push(dataBlocks[d][c]);
    }
    for (var e = 0; e < ecLen; e++) {
      for (var f = 0; f < blocks; f++) out.push(eccBlocks[f][e]);
    }
    if (out.length !== total) throw new Error('码字数量对不上：' + out.length + '/' + total);
    return out;
  }

  /* ---------------- 矩阵 ---------------- */

  function makeMatrix(version) {
    var size = 17 + 4 * version;
    var m = [];
    for (var r = 0; r < size; r++) {
      m.push(new Array(size).fill(null));
    }
    return { size: size, m: m };
  }

  function setFinder(mtx, row, col) {
    for (var r = -1; r <= 7; r++) {
      for (var c = -1; c <= 7; c++) {
        var rr = row + r;
        var cc = col + c;
        if (rr < 0 || rr >= mtx.size || cc < 0 || cc >= mtx.size) continue;
        var on =
          (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
          (c >= 0 && c <= 6 && (r === 0 || r === 6)) ||
          (r >= 2 && r <= 4 && c >= 2 && c <= 4);
        mtx.m[rr][cc] = on;
      }
    }
  }

  function setAlignment(mtx, version) {
    var pos = ALIGN[version];
    for (var i = 0; i < pos.length; i++) {
      for (var j = 0; j < pos.length; j++) {
        var row = pos[i];
        var col = pos[j];
        // 三个角已经被定位图形占了
        if ((row === 6 && col === 6) ||
          (row === 6 && col === pos[pos.length - 1]) ||
          (row === pos[pos.length - 1] && col === 6)) continue;
        for (var r = -2; r <= 2; r++) {
          for (var c = -2; c <= 2; c++) {
            var on = Math.max(Math.abs(r), Math.abs(c)) !== 1;
            mtx.m[row + r][col + c] = on;
          }
        }
      }
    }
  }

  function setTiming(mtx) {
    for (var i = 8; i < mtx.size - 8; i++) {
      var on = i % 2 === 0;
      if (mtx.m[6][i] === null) mtx.m[6][i] = on;
      if (mtx.m[i][6] === null) mtx.m[i][6] = on;
    }
  }

  /** 15 位格式信息：纠错级 + 掩码 + BCH(15,5) + 掩码常量 0x5412 */
  function formatBits(mask) {
    var data = (0 << 3) | mask;              // M 级 = 0b00
    var d = data << 10;
    for (var i = 4; i >= 0; i--) {
      if ((d >>> (i + 10)) & 1) d ^= 0x537 << i;
    }
    return ((data << 10) | d) ^ 0x5412;
  }

  /** 18 位版本信息（v7 起）：BCH(18,6) */
  function versionBits(version) {
    var d = version << 12;
    for (var i = 5; i >= 0; i--) {
      if ((d >>> (i + 12)) & 1) d ^= 0x1f25 << i;
    }
    return (version << 12) | d;
  }

  function setFormat(mtx, mask) {
    var bits = formatBits(mask);
    var n = mtx.size;
    var m = mtx.m;
    for (var i = 0; i < 15; i++) {
      var on = ((bits >> i) & 1) === 1;
      // 左上竖排
      if (i < 6) m[i][8] = on;
      else if (i < 8) m[i + 1][8] = on;
      else m[n - 15 + i][8] = on;
      // 左上横排
      if (i < 8) m[8][n - i - 1] = on;
      else if (i < 9) m[8][15 - i - 1 + 1] = on;
      else m[8][15 - i - 1] = on;
    }
    m[n - 8][8] = true;   // 固定暗模块
  }

  function setVersionInfo(mtx, version) {
    if (version < 7) return;
    var bits = versionBits(version);
    var n = mtx.size;
    var m = mtx.m;
    for (var i = 0; i < 18; i++) {
      var on = ((bits >> i) & 1) === 1;
      m[Math.floor(i / 3)][(i % 3) + n - 8 - 3] = on;
      m[(i % 3) + n - 8 - 3][Math.floor(i / 3)] = on;
    }
  }

  var MASKS = [
    function (i, j) { return (i + j) % 2 === 0; },
    function (i) { return i % 2 === 0; },
    function (i, j) { return j % 3 === 0; },
    function (i, j) { return (i + j) % 3 === 0; },
    function (i, j) { return (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0; },
    function (i, j) { return ((i * j) % 2) + ((i * j) % 3) === 0; },
    function (i, j) { return (((i * j) % 2) + ((i * j) % 3)) % 2 === 0; },
    function (i, j) { return (((i * j) % 3) + ((i + j) % 2)) % 2 === 0; }
  ];

  function placeData(mtx, codewords, mask) {
    var n = mtx.size;
    var m = mtx.m;
    var maskFn = MASKS[mask];
    var bitIndex = 7;
    var byteIndex = 0;
    var inc = -1;
    var row = n - 1;

    for (var col = n - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      while (true) {
        for (var c = 0; c < 2; c++) {
          var cc = col - c;
          if (m[row][cc] !== null) continue;
          var dark = false;
          if (byteIndex < codewords.length) {
            dark = ((codewords[byteIndex] >>> bitIndex) & 1) === 1;
          }
          if (maskFn(row, cc)) dark = !dark;
          m[row][cc] = dark;
          bitIndex--;
          if (bitIndex === -1) {
            byteIndex++;
            bitIndex = 7;
          }
        }
        row += inc;
        if (row < 0 || row >= n) {
          row -= inc;
          inc = -inc;
          break;
        }
      }
    }
  }

  /* ---------------- 掩码惩罚（决定用哪种掩码） ---------------- */

  function penalty(m) {
    var n = m.length;
    var score = 0;
    var i, j, run, dark, total;

    // 规则 1：同色连续 5 个以上
    for (i = 0; i < n; i++) {
      run = 1;
      for (j = 1; j < n; j++) {
        if (m[i][j] === m[i][j - 1]) run++;
        else { if (run >= 5) score += run - 2; run = 1; }
      }
      if (run >= 5) score += run - 2;
    }
    for (j = 0; j < n; j++) {
      run = 1;
      for (i = 1; i < n; i++) {
        if (m[i][j] === m[i - 1][j]) run++;
        else { if (run >= 5) score += run - 2; run = 1; }
      }
      if (run >= 5) score += run - 2;
    }

    // 规则 2：2×2 同色块
    for (i = 0; i < n - 1; i++) {
      for (j = 0; j < n - 1; j++) {
        var v = m[i][j];
        if (v === m[i][j + 1] && v === m[i + 1][j] && v === m[i + 1][j + 1]) score += 3;
      }
    }

    // 规则 3：类似定位图形的 1:1:3:1:1
    var pat = [true, false, true, true, true, false, true];
    function check(get) {
      var s = 0;
      for (var a = 0; a + 7 <= n; a++) {
        var ok = true;
        for (var b = 0; b < 7; b++) {
          if (get(a + b) !== pat[b]) { ok = false; break; }
        }
        if (!ok) continue;
        // 前后 4 个浅色
        var lightBefore = true;
        for (var p = a - 4; p < a; p++) {
          if (p >= 0 && get(p)) { lightBefore = false; break; }
        }
        var lightAfter = true;
        for (var q = a + 7; q < a + 11; q++) {
          if (q < n && get(q)) { lightAfter = false; break; }
        }
        if (lightBefore || lightAfter) s += 40;
      }
      return s;
    }
    for (i = 0; i < n; i++) {
      score += check(function (k) { return m[i][k]; });
      score += check(function (k) { return m[k][i]; });
    }

    // 规则 4：深色比例
    dark = 0;
    for (i = 0; i < n; i++) for (j = 0; j < n; j++) if (m[i][j]) dark++;
    total = n * n;
    score += (Math.floor(Math.abs((dark * 100) / total - 50) / 5) * 10);
    return score;
  }

  /* ---------------- 对外 ---------------- */

  function matrix(text) {
    var version = pickVersion(utf8(String(text)).length);
    var codewords = buildCodewords(String(text), version);

    var best = null;
    for (var mask = 0; mask < 8; mask++) {
      var mtx = makeMatrix(version);
      setFinder(mtx, 0, 0);
      setFinder(mtx, 0, mtx.size - 7);
      setFinder(mtx, mtx.size - 7, 0);
      setAlignment(mtx, version);
      setTiming(mtx);
      setFormat(mtx, mask);
      setVersionInfo(mtx, version);
      placeData(mtx, codewords, mask);
      var p = penalty(mtx.m);
      if (!best || p < best.penalty) best = { penalty: p, m: mtx.m, mask: mask, version: version };
    }
    return best;
  }

  function svg(text, opts) {
    var o = opts || {};
    var scale = o.scale || 6;
    var margin = o.margin == null ? 4 : o.margin;
    var dark = o.dark || '#0b0b0f';
    var light = o.light || '#ffffff';
    var qr = matrix(text);
    var n = qr.m.length;
    var total = (n + margin * 2) * scale;
    var path = [];
    for (var i = 0; i < n; i++) {
      for (var j = 0; j < n; j++) {
        if (!qr.m[i][j]) continue;
        path.push('M' + ((j + margin) * scale) + ' ' + ((i + margin) * scale) + 'h' + scale + 'v' + scale + 'h-' + scale + 'z');
      }
    }
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + total + '" height="' + total + '" ' +
      'viewBox="0 0 ' + total + ' ' + total + '" shape-rendering="crispEdges">' +
      '<rect width="' + total + '" height="' + total + '" fill="' + light + '"/>' +
      '<path d="' + path.join('') + '" fill="' + dark + '"/></svg>'
    );
  }

  function dataUrl(text, opts) {
    var s = svg(text, opts);
    var b64;
    if (typeof btoa === 'function') b64 = btoa(s);
    else b64 = Buffer.from(s, 'utf8').toString('base64');
    return 'data:image/svg+xml;base64,' + b64;
  }

  G.QRCodeLite = { matrix: matrix, svg: svg, dataUrl: dataUrl, version: function (t) { return matrix(t).version; } };
  if (typeof module !== 'undefined' && module.exports) module.exports = G.QRCodeLite;
})();
