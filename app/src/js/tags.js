/* ============================================================
   tags.js — audio metadata readers (no dependencies)
   ID3v2.2/2.3/2.4 · ID3v1 · FLAC Vorbis Comment + PICTURE
   MP4/M4A ilst atoms · Ogg Vorbis comment (heuristic)
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;

  const TD = (enc) => {
    try {
      return new TextDecoder(enc, { fatal: false });
    } catch {
      return new TextDecoder('utf-8', { fatal: false });
    }
  };

  const latin1 = TD('windows-1252');
  const utf8 = TD('utf-8');
  const utf16le = TD('utf-16le');

  function u8(buf) {
    return buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  }

  function readSyncSafe(b, o) {
    return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
  }

  function readU32BE(b, o) {
    return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
  }

  function readU32LE(b, o) {
    return ((b[o + 3] << 24) >>> 0) + (b[o + 2] << 16) + (b[o + 1] << 8) + b[o];
  }

  function readU24BE(b, o) {
    return (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];
  }

  function ascii(b, o, len) {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(b[o + i]);
    return s;
  }

  /** decode ID3 text given encoding byte (0 latin1, 1 utf16+BOM, 2 utf16BE, 3 utf8) */
  function decodeId3Text(bytes, enc) {
    if (!bytes.length) return '';
    let text = '';
    if (enc === 1) {
      if (bytes[0] === 0xff && bytes[1] === 0xfe) text = utf16le.decode(bytes.subarray(2));
      else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        // swap for BE
        const tmp = new Uint8Array(bytes.length - 2);
        for (let i = 2; i + 1 < bytes.length; i += 2) {
          tmp[i - 2] = bytes[i + 1];
          tmp[i - 1] = bytes[i];
        }
        text = utf16le.decode(tmp);
      } else text = utf16le.decode(bytes);
    } else if (enc === 2) {
      const tmp = new Uint8Array(bytes.length & ~1);
      for (let i = 0; i + 1 < bytes.length; i += 2) {
        tmp[i] = bytes[i + 1];
        tmp[i + 1] = bytes[i];
      }
      text = utf16le.decode(tmp);
    } else if (enc === 3) {
      text = utf8.decode(bytes);
    } else {
      // try utf8 first; fall back to latin1 for legacy libraries
      const guess = utf8.decode(bytes);
      text = guess.indexOf('\ufffd') >= 0 ? latin1.decode(bytes) : guess;
    }
    return U.stripNull(text);
  }

  /** find terminator of given width starting at o */
  function findTerm(bytes, o, wide, limit) {
    const end = limit == null ? bytes.length : Math.min(limit, bytes.length);
    if (wide) {
      for (let i = o; i + 1 < end; i += 2) {
        if (bytes[i] === 0 && bytes[i + 1] === 0) return i;
      }
      return end;
    }
    for (let i = o; i < end; i++) if (bytes[i] === 0) return i;
    return end;
  }

  function cleanText(s) {
    return (s || '')
      .replace(/\u0000+/g, '')
      .replace(/^\s+|\s+$/g, '')
      .replace(/\s{2,}/g, ' ');
  }

  /* ============================ ID3v2 ============================ */
  function parseID3v2(buffer) {
    const b = u8(buffer);
    const out = { pictures: [] };
    if (b.length < 12 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return null;

    const major = b[3];
    const flags = b[5];
    const tagSize = readSyncSafe(b, 6);
    let p = 10;

    // skip extended header
    if (flags & 0x40) {
      if (major === 4) p += readSyncSafe(b, p);
      else p += readU32BE(b, p) + 4;
    }

    const end = Math.min(b.length, 10 + tagSize);
    const map = {
      TIT2: 'title', TT2: 'title',
      TPE1: 'artist', TP1: 'artist',
      TALB: 'album', TAL: 'album',
      TPE2: 'albumArtist', TP2: 'albumArtist',
      TRCK: 'track', TRK: 'track',
      TDRC: 'year', TYER: 'year', TYE: 'year',
      TCON: 'genre', TCO: 'genre',
      TPOS: 'disc', TP1_: 'artist',
      USLT: 'lyrics', ULT: 'lyrics',
    };

    while (p + 10 <= end) {
      const id = ascii(b, p, major === 2 ? 3 : 4);
      if (!id || /^\u0000+$/.test(id)) break;
      if (!/^[A-Z0-9]{3,4}$/.test(id)) break;

      let frameSize;
      let headerLen;
      if (major === 2) {
        frameSize = readU24BE(b, p + 3);
        headerLen = 6;
      } else if (major === 4) {
        frameSize = readSyncSafe(b, p + 4);
        headerLen = 10;
      } else {
        frameSize = readU32BE(b, p + 4);
        headerLen = 10;
      }
      const dataStart = p + headerLen;
      const dataEnd = Math.min(dataStart + frameSize, end);
      if (frameSize <= 0 || dataStart >= end) break;

      const payload = b.subarray(dataStart, dataEnd);
      p = dataEnd;

      if (id === 'APIC' || id === 'PIC') {
        try {
          const enc = payload[0];
          let q = 1;
          let mime = 'image/jpeg';
          if (id === 'APIC') {
            const mEnd = findTerm(payload, q, false);
            const mimeStr = latin1.decode(payload.subarray(q, mEnd)).trim();
            if (mimeStr) mime = mimeStr;
            q = mEnd + 1;
          } else {
            const fmt = ascii(payload, q, 3).toLowerCase();
            mime = fmt === 'png' ? 'image/png' : 'image/jpeg';
            q += 3;
          }
          const picType = payload[q];
          q += 1;
          const wide = enc === 1 || enc === 2;
          const dEnd = findTerm(payload, q, wide);
          q = dEnd + (wide ? 2 : 1);
          const data = payload.subarray(q);
          if (data.length > 32) {
            out.pictures.push({ mime, picType, data, size: data.length });
          }
        } catch {}
      } else if (id === 'USLT' || id === 'ULT') {
        try {
          const enc = payload[0];
          const q = 4; // enc + lang
          const wide = enc === 1 || enc === 2;
          const dEnd = findTerm(payload, q, wide);
          const lyr = decodeId3Text(payload.subarray(dEnd + (wide ? 2 : 1)), enc);
          if (lyr) out.lyrics = lyr;
        } catch {}
      } else if (map[id]) {
        try {
          const enc = payload[0];
          let text = decodeId3Text(payload.subarray(1), enc);
          if (map[id] === 'track') text = text.split('/')[0];
          if (map[id] === 'genre') text = text.replace(/^\(\d+\)\s*/, '');
          const val = cleanText(text);
          if (val && !out[map[id]]) out[map[id]] = val;
        } catch {}
      }
    }

    // prefer front cover
    if (out.pictures.length > 1) {
      out.pictures.sort((a, c) => (a.picType === 3 ? -1 : c.picType === 3 ? 1 : c.size - a.size));
    }
    if (out.pictures[0]) out.cover = out.pictures[0];
    delete out.pictures;
    return out;
  }

  /* ============================ ID3v1 ============================ */
  function parseID3v1(buffer) {
    const b = u8(buffer);
    if (b.length < 128) return null;
    const o = b.length - 128;
    if (ascii(b, o, 3) !== 'TAG') return null;
    const dec = (s) => cleanText(latin1.decode(s));
    return {
      title: dec(b.subarray(o + 3, o + 33)),
      artist: dec(b.subarray(o + 33, o + 63)),
      album: dec(b.subarray(o + 63, o + 93)),
      year: dec(b.subarray(o + 93, o + 97)),
      track: b[o + 126] || '',
      genre: '',
    };
  }

  /* ============================ FLAC ============================ */
  function parseFLAC(buffer) {
    const b = u8(buffer);
    if (b.length < 8 || ascii(b, 0, 4) !== 'fLaC') return null;
    const out = {};
    let p = 4;
    let guard = 0;
    while (p + 4 <= b.length && guard++ < 64) {
      const header = b[p];
      const last = (header & 0x80) !== 0;
      const type = header & 0x7f;
      const len = readU24BE(b, p + 1);
      const start = p + 4;
      const end = Math.min(start + len, b.length);
      const block = b.subarray(start, end);

      if (type === 4) {
        // vorbis comment
        try {
          let q = 0;
          const vLen = readU32LE(block, q);
          q += 4 + vLen;
          const count = readU32LE(block, q);
          q += 4;
          for (let i = 0; i < count && q + 4 <= block.length; i++) {
            const clen = readU32LE(block, q);
            q += 4;
            const entry = utf8.decode(block.subarray(q, q + clen));
            q += clen;
            const eq = entry.indexOf('=');
            if (eq < 0) continue;
            const key = entry.slice(0, eq).toUpperCase();
            const val = cleanText(entry.slice(eq + 1));
            if (key === 'TITLE') out.title = out.title || val;
            else if (key === 'ARTIST') out.artist = out.artist || val;
            else if (key === 'ALBUM') out.album = out.album || val;
            else if (key === 'ALBUMARTIST') out.albumArtist = out.albumArtist || val;
            else if (key === 'TRACKNUMBER') out.track = out.track || val.split('/')[0];
            else if (key === 'DATE' || key === 'YEAR') out.year = out.year || val.slice(0, 4);
            else if (key === 'GENRE') out.genre = out.genre || val;
            else if (key === 'LYRICS' || key === 'UNSYNCEDLYRICS') out.lyrics = out.lyrics || val;
          }
        } catch {}
      } else if (type === 6) {
        // picture
        try {
          let q = 0;
          const picType = readU32BE(block, q);
          q += 4;
          const mimeLen = readU32BE(block, q);
          q += 4;
          const mime = ascii(block, q, mimeLen) || 'image/jpeg';
          q += mimeLen;
          const descLen = readU32BE(block, q);
          q += 4 + descLen;
          q += 16; // w,h,depth,colors
          const dataLen = readU32BE(block, q);
          q += 4;
          const data = block.subarray(q, q + dataLen);
          if (data.length > 32 && (!out.cover || picType === 3)) out.cover = { mime, data };
        } catch {}
      }
      p = end;
      if (last) break;
    }
    return out;
  }

  /* ============================ MP4 / M4A ============================ */
  function parseMP4(buffer) {
    const b = u8(buffer);
    if (b.length < 12) return null;
    const out = {};
    let guard = 0;

    function children(start, end, depth) {
      let p = start;
      while (p + 8 <= end && guard++ < 4000) {
        let size = readU32BE(b, p);
        const type = ascii(b, p + 4, 4);
        let headerLen = 8;
        if (size === 1) {
          // 64-bit size
          const hi = readU32BE(b, p + 8);
          const lo = readU32BE(b, p + 12);
          size = hi * 4294967296 + lo;
          headerLen = 16;
        } else if (size === 0) {
          size = end - p;
        }
        if (size < headerLen || p + size > end) break;
        const bodyStart = p + headerLen;
        const bodyEnd = p + size;

        if (type === 'moov' || type === 'udta' || type === 'ilst' || type === 'trak' || type === 'mdia') {
          children(bodyStart, bodyEnd, depth + 1);
        } else if (type === 'meta') {
          // meta has 4-byte version/flags before children
          children(bodyStart + 4, bodyEnd, depth + 1);
        } else if (type === '\u00a9nam' || type === '©nam' || type === 'aART' || type === '©ART' || type === '©alb' || type === '©day' || type === '©gen' || type === 'gnre' || type === 'trkn' || type === 'covr' || type === '©wrt' || type === '©lyr') {
          // find 'data' child
          let q = bodyStart;
          while (q + 8 <= bodyEnd) {
            const dsize = readU32BE(b, q);
            const dtype = ascii(b, q + 4, 4);
            if (dsize < 8 || q + dsize > bodyEnd) break;
            if (dtype === 'data') {
              const payload = b.subarray(q + 16, q + dsize);
              if (type === 'covr') {
                let mime = 'image/jpeg';
                if (payload[0] === 0x89 && payload[1] === 0x50) mime = 'image/png';
                else if (ascii(payload, 0, 4) === 'GIF8') mime = 'image/gif';
                else if (payload[0] === 0x52 && payload[1] === 0x49 && ascii(payload, 8, 4) === 'WEBP') mime = 'image/webp';
                out.cover = { mime, data: payload };
              } else {
                let val = utf8.decode(payload);
                val = cleanText(val);
                if (type === '©nam') out.title = out.title || val;
                else if (type === '©ART' || type === 'aART') {
                  if (type === '©ART') out.artist = out.artist || val;
                  else out.albumArtist = out.albumArtist || val;
                } else if (type === '©alb') out.album = out.album || val;
                else if (type === '©day') out.year = out.year || val.slice(0, 4);
                else if (type === '©gen' || type === 'gnre') out.genre = out.genre || val;
                else if (type === '©lyr') out.lyrics = out.lyrics || val;
                else if (type === 'trkn') {
                  if (payload.length >= 4) out.track = String((payload[2] << 8) | payload[3]);
                }
              }
              break;
            }
            q += dsize;
          }
        }
        p = bodyEnd;
      }
    }

    try {
      children(0, b.length, 0);
    } catch {}
    return out;
  }

  /* ============================ Ogg Vorbis ============================ */
  function parseOGG(buffer) {
    const b = u8(buffer);
    // heuristic: locate "\x03vorbis" packet then parse comment header
    for (let i = 0; i + 8 < b.length && i < 200000; i++) {
      if (b[i] === 0x03 && ascii(b, i + 1, 6).toLowerCase() === 'vorbis') {
        try {
          let q = i + 7;
          const vLen = readU32LE(b, q);
          q += 4 + vLen;
          const count = readU32LE(b, q);
          q += 4;
          const out = {};
          for (let k = 0; k < count && q + 4 < b.length; k++) {
            const clen = readU32LE(b, q);
            q += 4;
            if (q + clen > b.length) break;
            const entry = utf8.decode(b.subarray(q, q + clen));
            q += clen;
            const eq = entry.indexOf('=');
            if (eq < 0) continue;
            const key = entry.slice(0, eq).toUpperCase();
            const val = cleanText(entry.slice(eq + 1));
            if (key === 'TITLE') out.title = out.title || val;
            else if (key === 'ARTIST') out.artist = out.artist || val;
            else if (key === 'ALBUM') out.album = out.album || val;
            else if (key === 'TRACKNUMBER') out.track = out.track || val;
            else if (key === 'DATE') out.year = out.year || val.slice(0, 4);
            else if (key === 'GENRE') out.genre = out.genre || val;
          }
          return out;
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  /* ============================ entry ============================ */
  /**
   * @param {ArrayBuffer} buffer head (>= 512KB) of file, plus optional tail
   * @param {string} ext lower-case extension with dot
   * @param {ArrayBuffer|null} tail last 256 bytes (for ID3v1)
   */
  function parse(buffer, ext, tail) {
    const result = { title: '', artist: '', album: '', albumArtist: '', track: '', year: '', genre: '', lyrics: '', cover: null };
    let parsed = null;
    try {
      if (ext === '.mp3' || ext === '.aiff' || ext === '.ape' || ext === '.wma') {
        parsed = parseID3v2(buffer);
        if (!parsed || (!parsed.title && !parsed.artist)) {
          const v1 = parseID3v1(tail || buffer);
          if (v1) parsed = Object.assign(v1, parsed || {});
        }
      } else if (ext === '.flac') {
        parsed = parseFLAC(buffer);
      } else if (ext === '.m4a' || ext === '.mp4' || ext === '.aac') {
        parsed = parseMP4(buffer);
      } else if (ext === '.ogg' || ext === '.opus') {
        parsed = parseOGG(buffer);
      }
    } catch (err) {
      console.warn('[tags] parse failed', ext, err);
    }
    if (parsed) {
      for (const k in result) {
        if (parsed[k]) result[k] = parsed[k];
      }
    }
    return result;
  }

  // blob url cache limited to avoid unbounded memory
  const coverCache = new Map();
  const MAX_COVERS = 240;

  /* 远程封面统一升 https：网易云等接口常给 http://p1.music.126.net/…，
     WebView 的页面源是 https://localhost，混合内容会被直接拦掉（图永远显示不出来）。
     图床都支持 TLS；本地 coverPath/内嵌 blob 不受影响。 */
  function httpsCover(u) {
    const s = String(u || '');
    return s.indexOf('http://') === 0 ? 'https://' + s.slice(7) : s;
  }

  function coverUrl(track) {
    if (!track) return '';
    if (track.coverUrl && /^https?:/i.test(track.coverUrl)) return httpsCover(track.coverUrl);
    // 在线曲目直接带 URL 字符串（每日推荐、榜单、歌单都走这条），
    // 以前只认 coverUrl，结果在线卡片全是占位图。
    if (typeof track.cover === 'string' && track.cover) {
      if (/^https?:/i.test(track.cover) || track.cover.startsWith('data:')) return httpsCover(track.cover);
    }
    // 磁盘封面缓存：重启后只带路径，直接走 media 协议，不再把整张图读进内存
    if (track.coverPath && window.muonium && window.muonium.mediaUrl) {
      return window.muonium.mediaUrl(track.coverPath);
    }
    // 媒体库收录的曲目不带内嵌封面，但知道 albumId，由本地服务代理系统封面
    if (track.albumId && window.muonium && window.muonium.mediaUrl) {
      const viaAlbum = window.muonium.mediaUrl('cover://' + track.albumId);
      if (viaAlbum) return viaAlbum;
    }
    if (!track.cover || !track.cover.data) return '';
    const key = track.id;
    if (coverCache.has(key)) {
      const v = coverCache.get(key);
      coverCache.delete(key);
      coverCache.set(key, v);
      return v;
    }
    let url = '';
    try {
      const data = track.cover.data;
      const buf = data instanceof Uint8Array ? data : new Uint8Array(data);
      url = URL.createObjectURL(new Blob([buf], { type: track.cover.mime || 'image/jpeg' }));
    } catch {
      return '';
    }
    coverCache.set(key, url);
    if (coverCache.size > MAX_COVERS) {
      const firstKey = coverCache.keys().next().value;
      const old = coverCache.get(firstKey);
      coverCache.delete(firstKey);
      try {
        URL.revokeObjectURL(old);
      } catch {}
    }
    return url;
  }

  /* 放掉封面缓存。传入 keepUrls 时只清不在这个集合里的条目：
     正在显示的 <img> 引用的 blob URL 不能 revoke，否则会裂图。
     窗口最小化时由 app.js 把当前 DOM 里的 URL 收集进来。 */
  function dropCoverCache(keepUrls) {
    for (const [key, url] of coverCache) {
      if (keepUrls && keepUrls.has(url)) continue;
      try {
        URL.revokeObjectURL(url);
      } catch {}
      coverCache.delete(key);
    }
  }

  MU.tags = { parse, coverUrl, dropCoverCache, parseID3v2, parseFLAC, parseMP4, parseOGG };
})();
