/* ============================================================
   util.js — DOM helpers, formatting, tiny event bus
   ============================================================ */
(function () {
  'use strict';

  const MU = (window.MU = window.MU || {});

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const k in attrs) {
        const v = attrs[k];
        if (v == null || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'html') node.innerHTML = v;
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'dataset') Object.assign(node.dataset, v);
        else node.setAttribute(k, v);
      }
    }
    if (children) {
      (Array.isArray(children) ? children : [children]).forEach((c) => {
        if (c == null) return;
        node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
      });
    }
    return node;
  }

  function icon(name, cls) {
    const tpl = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    tpl.setAttribute('class', 'ic ' + (cls || ''));
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-' + name);
    tpl.appendChild(use);
    return tpl;
  }

  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return m + ':' + String(s).padStart(2, '0');
  }

  function clamp(v, a, b) {
    return Math.min(b, Math.max(a, v));
  }

  /* 文件体积：小于 1MB 用 KB，再往上用 MB / GB。
     一位小数就够，设置页里没人需要 48.237MB 这种精度。 */
  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0 MB';
    if (n < 1024) return n + ' B';
    const kb = n / 1024;
    if (kb < 1024) return (kb < 10 ? kb.toFixed(1) : Math.round(kb)) + ' KB';
    const mb = kb / 1024;
    if (mb < 1024) return (mb < 10 ? mb.toFixed(1) : Math.round(mb)) + ' MB';
    return (mb / 1024).toFixed(2) + ' GB';
  }

  function debounce(fn, ms) {
    let t = 0;
    return function () {
      const args = arguments;
      clearTimeout(t);
      t = setTimeout(() => fn.apply(this, args), ms);
    };
  }

  function throttle(fn, ms) {
    let last = 0;
    let timer = 0;
    return function () {
      const now = performance.now();
      const args = arguments;
      const self = this;
      const wait = ms - (now - last);
      if (wait <= 0) {
        last = now;
        fn.apply(self, args);
      } else if (!timer) {
        timer = setTimeout(() => {
          timer = 0;
          last = performance.now();
          fn.apply(self, args);
        }, wait);
      }
    };
  }

  function uid(prefix) {
    return (prefix || 'id') + '_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  }

  // simple bus
  class Bus {
    constructor() {
      this.map = new Map();
    }
    on(evt, fn) {
      if (!this.map.has(evt)) this.map.set(evt, new Set());
      this.map.get(evt).add(fn);
      return () => this.off(evt, fn);
    }
    off(evt, fn) {
      const set = this.map.get(evt);
      if (set) set.delete(fn);
    }
    emit(evt, payload) {
      const set = this.map.get(evt);
      if (set) for (const fn of Array.from(set)) {
        try {
          fn(payload);
        } catch (err) {
          console.error('[bus]', evt, err);
        }
      }
    }
  }

  function bytesToText(buf, offset, length, enc) {
    const view = new Uint8Array(buf, offset, length);
    if (enc === 'utf16le') {
      let s = '';
      for (let i = 0; i + 1 < view.length; i += 2) s += String.fromCharCode(view[i] | (view[i + 1] << 8));
      return s;
    }
    if (enc === 'utf16be') {
      let s = '';
      for (let i = 0; i + 1 < view.length; i += 2) s += String.fromCharCode((view[i] << 8) | view[i + 1]);
      return s;
    }
    try {
      return new TextDecoder(enc || 'utf-8').decode(view).replace(/\u0000/g, '');
    } catch {
      return '';
    }
  }

  function stripNull(s) {
    return (s || '').replace(/\u0000+$/g, '').trim();
  }

  function getExt(name) {
    const i = name.lastIndexOf('.');
    return i < 0 ? '' : name.slice(i).toLowerCase();
  }

  function baseName(p) {
    const s = p.replace(/\\/g, '/');
    return s.slice(s.lastIndexOf('/') + 1);
  }

  function dirName(p) {
    const s = p.replace(/\\/g, '/');
    const i = s.lastIndexOf('/');
    return i < 0 ? '' : p.slice(0, p.replace(/\\/g, '/').lastIndexOf('/'));
  }

  function stemOf(p) {
    const b = baseName(p);
    const i = b.lastIndexOf('.');
    return i < 0 ? b : b.slice(0, i);
  }

  // escape for use in HTML strings only when necessary; we prefer textContent
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function highlight(text, q) {
    // returns a DocumentFragment with <mark>-like spans, safe by construction
    const frag = document.createDocumentFragment();
    if (!q) {
      frag.appendChild(document.createTextNode(text));
      return frag;
    }
    const lower = text.toLowerCase();
    const needle = q.toLowerCase();
    let i = 0;
    let idx;
    while ((idx = lower.indexOf(needle, i)) >= 0) {
      if (idx > i) frag.appendChild(document.createTextNode(text.slice(i, idx)));
      const mark = document.createElement('em');
      mark.className = 'hl';
      mark.textContent = text.slice(idx, idx + needle.length);
      frag.appendChild(mark);
      i = idx + needle.length;
    }
    if (i < text.length) frag.appendChild(document.createTextNode(text.slice(i)));
    return frag;
  }

  /* 平台没给封面时用的占位图：中性灰底 + 首字 + 音符水印。
     以前按 id 算色相，一屏没封面会变成彩虹色块；现在和界面同一套黑白灰。 */
  function artPlaceholder(track, size = 320) {
    const title = String((track && (track.title || track.name)) || '?');
    const ch = (Array.from(title)[0] || '?').toUpperCase();
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 320 320">
      <defs>
        <linearGradient id="g" x1="0" y1="0" x2="0.7" y2="1">
          <stop offset="0" stop-color="#3a3a3a"/><stop offset="1" stop-color="#161616"/>
        </linearGradient>
      </defs>
      <rect width="320" height="320" fill="url(#g)"/>
      <text x="160" y="176" text-anchor="middle" font-family="Noto Sans SC, sans-serif" font-size="150"
            font-weight="700" fill="rgba(255,255,255,0.9)" opacity="0.92">${ch.replace(/[<>&]/g, '')}</text>
      <g transform="translate(252 252)" fill="rgba(255,255,255,0.28)">
        <circle cx="0" cy="26" r="14"/><rect x="11" y="0" width="6" height="30" rx="3"/>
      </g>
    </svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  function artUrl(track) {
    const url = MU.tags && MU.tags.coverUrl ? MU.tags.coverUrl(track) : '';
    return url || artPlaceholder(track);
  }

  /**
   * 音质标签。远程曲目用音源返回的实测码率，本地曲目按容器判断。
   * @returns {{text: string, kind: 'lossless'|'lossy'}|null}
   */
  const LOSSLESS_EXT = new Set(['.flac', '.wav', '.ape', '.aiff', '.aif', '.alac']);
  function qualityOf(track) {
    if (!track) return null;
    if (track.audio && track.audio.label) {
      return { text: track.audio.label, kind: track.audio.label === '无损' ? 'lossless' : 'lossy' };
    }
    if (track.isRemote) return null;
    const ext = (track.ext || '').toLowerCase();
    if (LOSSLESS_EXT.has(ext)) return { text: '无损', kind: 'lossless' };
    return null;
  }

  /* ============================================================
     副标题：「歌手 · 专辑」。
     单曲、纯音乐、翻唱这类文件的专辑字段经常就是歌名本身，
     直接拼会变成 标题「我撕裂我的身体」+ 副标题「CR3 · 我撕裂我的身体（纯音乐版）」，
     一整行把标题重复一遍。这里把和标题重合的专辑名拿掉，只留歌手。
     ============================================================ */
  function sameWords(a, b) {
    const norm = (s) => String(s || '').replace(/[\s·・\-—_~～,，.。:：()（）\[\]【】<>《》]/g, '').toLowerCase();
    const x = norm(a);
    const y = norm(b);
    if (!x || !y) return false;
    return x === y || (y.length >= 4 && x.includes(y)) || (x.length >= 4 && y.includes(x));
  }

  function subtitleOf(track, sep) {
    if (!track) return '未知歌手';
    const title = track.title || track.name || '';
    const artist = track.artist || '';
    let album = track.album || '';
    if (sameWords(album, title)) album = '';
    // 歌手字段有时被写成「歌手 - 歌名」，同理只留前半段
    const cleanArtist = artist && sameWords(artist, title) ? '' : artist;
    const parts = [cleanArtist, album].filter(Boolean);
    return parts.join(sep || ' · ');
  }

  /* 手机版式判定：安卓壳内一律算手机；浏览器里按「粗指针 + 窄屏」判。
     返回键挂标题栏、底部 tab 这些分支都用它，别再各写一份条件。 */
  function isPhoneLayout() {
    const shell = document.documentElement.dataset.shell;
    if (shell === 'android' || shell === 'ios') return true;
    return window.matchMedia('(pointer: coarse)').matches && window.innerWidth <= 820;
  }

  MU.util = {
    $,
    $$,
    el,
    icon,
    fmtTime,
    clamp,
    debounce,
    throttle,
    uid,
    Bus,
    bytesToText,
    stripNull,
    getExt,
    baseName,
    dirName,
    stemOf,
    esc,
    highlight,
    artUrl,
    artPlaceholder,
    qualityOf,
    subtitleOf,
    isPhoneLayout,
    sameWords,
    fmtSize,
  };
  MU.bus = new Bus();
})();
