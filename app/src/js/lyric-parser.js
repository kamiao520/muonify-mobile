/* ============================================================
   lyric-parser.js
   Standard LRC · multi-timestamp LRC · enhanced word-level LRC
   (A2 <mm:ss.xx> per word) · translation pairing · offset
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;

  // [mm:ss.xx] / [mm:ss.xxx] / [mm:ss] / [hh:mm:ss.xx]
  const TAG_RE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  const META_RE = /^\[(ti|ar|al|by|offset|length|re|ve|au|tool|encoding):(.*)\]$/i;
  // <mm:ss.xx> inline word tag
  const WORD_RE = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g;

  function toSeconds(m, s, frac) {
    let f = 0;
    if (frac != null && frac !== '') {
      f = parseInt(frac, 10) / Math.pow(10, String(frac).length);
      if (String(frac).length === 2) f = parseInt(frac, 10) / 100;
    }
    return parseInt(m, 10) * 60 + parseInt(s, 10) + f;
  }

  function cleanLine(s) {
    return s.replace(/\u200b/g, '').replace(/\r/g, '').replace(/\s+$/g, '');
  }

  /** split a line's payload into word tokens using inline <..> tags */
  function parseWords(payload, lineTime) {
    WORD_RE.lastIndex = 0;
    const marks = [];
    let m;
    while ((m = WORD_RE.exec(payload))) {
      marks.push({ index: m.index, end: m.index + m[0].length, time: toSeconds(m[1], m[2], m[3]) });
    }
    if (!marks.length) return null;

    const words = [];
    // text before the first inline tag belongs to the line start
    if (marks[0].index > 0) {
      const head = payload.slice(0, marks[0].index);
      if (head.trim()) words.push({ t: lineTime, text: head });
    }
    for (let i = 0; i < marks.length; i++) {
      const start = marks[i].end;
      const stop = i + 1 < marks.length ? marks[i + 1].index : payload.length;
      const text = payload.slice(start, stop);
      words.push({ t: marks[i].time, text: text });
    }
    // drop alignment artifacts where text is empty after a mark
    const cleaned = words.filter((w) => w.text.length > 0);
    if (!cleaned.length) return null;

    // derive per-word durations
    for (let i = 0; i < cleaned.length; i++) {
      const next = cleaned[i + 1];
      cleaned[i].d = next ? Math.max(0.05, next.t - cleaned[i].t) : 0.32;
      cleaned[i].end = cleaned[i].t + cleaned[i].d;
    }
    return cleaned;
  }

  /**
   * @param {string} raw lyric text
   * @returns {{meta:Object, lines:Array, synced:boolean, wordLevel:boolean}}
   */
    /* 制作信息行：「作词 : 某某」「Composer: ...」这种 —— 冒号前是职能词，整行不是歌词 */
  const CREDIT_ROLE = /^(作词|作詞|作曲|编曲|編曲|填词|填詞|词|曲|词曲|制作人|製作人|监制|監製|出品|出品人|录音|錄音|录音师|混音|母带|母帶|和声|和聲|配唱|编配|统筹|企划|企劃|营销|發行|发行|策划|艺人统筹|封面|设计|翻译|译|校|OP|SP|ISRC|Lyricist|Lyricists|Composer|Composers|Arranger|Producer|Producers|Executive\s+Producer|Mixed|Mix|Mastered|Mastering|Recorded|Recorded\s+by|Vocal|Vocals|Written\s+by|Written\s+By|Words|Music|Publisher|Publishing|Label|A&R|Studio|Engineer|Engineered\s+by)\s*[:：]/i;
  function isCreditLine(text) {
    const t = String(text || '').trim();
    if (!t || t.length > 80) return false;
    return CREDIT_ROLE.test(t);
  }

function parse(raw) {
    const doc = { meta: {}, lines: [], synced: false, wordLevel: false };
    if (!raw || typeof raw !== 'string') return doc;

    // 逐词 / 逐音节格式先分流，解析不出来再退回 LRC
    if (/<tt[\s>]|xmlns[^>]*ttml|<ttm:/i.test(raw)) {
      const ttml = parseTTML(raw);
      if (ttml.lines.length) return ttml;
    }
    if (looksYrc(raw)) {
      const yrc = parseYrc(raw);
      if (yrc.lines.length) return yrc;
    }

    const text = raw.replace(/^\ufeff/, '');
    const rows = text.split(/\r?\n/);
    const bag = [];

    for (let rawLine of rows) {
      if (!rawLine) continue;
      const line = cleanLine(rawLine);
      if (!line) continue;

      const metaMatch = META_RE.exec(line.trim());
      if (metaMatch) {
        const key = metaMatch[1].toLowerCase();
        const val = metaMatch[2].trim();
        if (key === 'offset') doc.meta.offset = parseInt(val, 10) || 0;
        else doc.meta[key] = val;
        continue;
      }

      TAG_RE.lastIndex = 0;
      const stamps = [];
      let tm;
      let lastEnd = 0;
      while ((tm = TAG_RE.exec(line))) {
        // tags must be contiguous from position 0
        if (tm.index !== lastEnd) break;
        stamps.push(toSeconds(tm[1], tm[2], tm[3]));
        lastEnd = tm.index + tm[0].length;
      }

      if (!stamps.length) {
        // unsynced text row
        const t = line.trim();
        if (t) bag.push({ time: null, payload: t });
        continue;
      }

      const payload = line.slice(lastEnd);
      for (const time of stamps) {
        bag.push({ time, payload });
      }
    }

    if (!bag.some((b) => b.time != null)) {
      // pure text lyric
      doc.lines = bag
        .filter((b) => b.payload.trim())
        .map((b, i) => ({ time: null, text: b.payload.trim(), words: null, translation: '', index: i }));
      doc.synced = false;
      return doc;
    }

    // group by timestamp: first occurrence is the main line, a second one is translation
    const byTime = new Map();
    for (const item of bag) {
      if (item.time == null) continue;
      const t = Math.round(item.time * 1000) / 1000;
      if (!byTime.has(t)) byTime.set(t, []);
      byTime.get(t).push(item.payload);
    }

    const offset = (doc.meta.offset || 0) / 1000;
    const times = Array.from(byTime.keys()).sort((a, b) => a - b);

    const lines = [];
    let sawWords = false;

    times.forEach((t, i) => {
      const payloads = byTime.get(t);
      const mainRaw = payloads[0] || '';
      let translation = '';

      // detect translation: extra payloads that differ from main
      if (payloads.length > 1) {
        for (let k = 1; k < payloads.length; k++) {
          const cand = payloads[k];
          if (cand && cand !== mainRaw) {
            // a different line at the same timestamp is usually the translation
            translation = stripWordTags(cand);
            break;
          }
        }
      }

      const words = parseWords(mainRaw, t);
      if (words) sawWords = true;

      const mainText = stripWordTags(mainRaw);
      if (!mainText.trim() && !translation) return;
      // 「作词 : 某某 / 作曲 : 某某 / 编曲 : 某某…」是制作信息，不是歌词：
      // 以前会当成第一句歌词高亮，影院模式开场就是大字「作词：…」。这里整行丢掉。
      if (isCreditLine(mainText)) return;

      lines.push({
        time: Math.max(0, t + offset),
        text: mainText.trim(),
        words,
        translation: translation.trim(),
        index: lines.length,
      });
    });

    // fill end times
    for (let i = 0; i < lines.length; i++) {
      const next = lines[i + 1];
      lines[i].end = next ? next.time : lines[i].time + Math.max(4, estimateDuration(lines[i]));
    }

    doc.lines = lines;
    doc.synced = lines.length > 0;
    doc.wordLevel = sawWords;
    return doc;
  }

  function stripWordTags(s) {
    return s.replace(WORD_RE, '');
  }

  /* ============================================================
     逐词 / 逐音节格式
     - TTML（AMLL / Apple Music 风格）：<p begin end> 包 <span begin end> 词
       角色 ttm:role=x-translation / x-roman 拆成副行
     - YRC（QQ 音乐）：[start,dur](start,dur,0)字…
     - QRC（酷狗，解密后的文本）：[start,dur]字(start,dur)…
     ============================================================ */

  function parseStamp(str) {
    if (str == null) return NaN;
    const s = String(str).trim();
    if (!s) return NaN;
    if (/^[\d.]+ms$/.test(s)) return parseFloat(s) / 1000;
    if (/^[\d.]+s$/.test(s)) return parseFloat(s);
    if (s.indexOf(':') < 0) return parseFloat(s);
    const parts = s.split(':').map(parseFloat);
    if (parts.some((n) => !isFinite(n))) return NaN;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return parts[0] * 60 + parts[1];
  }

  function roleOf(el) {
    if (!el || !el.getAttribute) return '';
    return (
      el.getAttribute('ttm:role') ||
      el.getAttributeNS('http://www.w3.org/ns/ttml#metadata', 'role') ||
      el.getAttribute('role') ||
      ''
    );
  }

  function parseTTML(raw) {
    const doc = { meta: { format: 'ttml' }, lines: [], synced: false, wordLevel: false };
    if (typeof DOMParser === 'undefined') return doc;
    let xml;
    try {
      xml = new DOMParser().parseFromString(raw, 'application/xml');
    } catch {
      return doc;
    }
    if (!xml || xml.getElementsByTagName('parsererror').length) return doc;
    const ps = Array.from(xml.getElementsByTagNameNS('*', 'p'));
    let sawWords = false;

    for (const p of ps) {
      const begin = parseStamp(p.getAttribute('begin'));
      if (!isFinite(begin)) continue;
      const endAttr = parseStamp(p.getAttribute('end'));
      const words = [];
      let translation = '';
      let roman = '';
      const spans = Array.from(p.getElementsByTagNameNS('*', 'span'));

      // 文本兜底：<p> 里直接写的文本节点（没有 span 时才用）
      let looseText = '';
      for (const node of Array.from(p.childNodes)) {
        if (node.nodeType === 3 && node.nodeValue && node.nodeValue.trim()) looseText += node.nodeValue;
      }

      for (const sp of spans) {
        const role = roleOf(sp);
        const text = sp.textContent || '';
        if (role === 'x-translation') {
          translation += (translation && text ? ' ' : '') + text.trim();
          continue;
        }
        if (role === 'x-roman') {
          roman += (roman && text ? ' ' : '') + text.trim();
          continue;
        }
        if (role === 'x-bg') continue; // 和声/背景人声不进主行
        const wb = parseStamp(sp.getAttribute('begin'));
        const we = parseStamp(sp.getAttribute('end'));
        if (!text) continue;
        if (isFinite(wb)) {
          sawWords = true;
          words.push({
            t: wb,
            text,
            d: isFinite(we) ? Math.max(0.04, we - wb) : 0.3,
            end: isFinite(we) ? we : null,
          });
        } else {
          // 没有时间戳的 span 按比例摊到整句
          words.push({ t: NaN, text, d: 0, end: null });
        }
      }

      // 去掉全是空白的词（TTML 里常用来当词间空格）
      let cleanWords = words.filter((w) => w.text.length > 0);
      const allTimed = cleanWords.length > 0 && cleanWords.every((w) => isFinite(w.t));
      if (cleanWords.length && !allTimed) {
        const lineEnd = isFinite(endAttr) ? endAttr : begin + 3;
        const totalChars = cleanWords.reduce((n, w) => n + w.text.length, 0) || 1;
        let cursor = begin;
        for (const w of cleanWords) {
          const dur = ((lineEnd - begin) * w.text.length) / totalChars;
          w.t = cursor;
          w.d = Math.max(0.04, dur);
          w.end = cursor + w.d;
          cursor += dur;
        }
        sawWords = true;
      }
      const mainText = cleanWords.length
        ? cleanWords.map((w) => w.text).join('')
        : looseText;
      if (!mainText.trim() && !translation) continue;
      if (isFinite(begin)) {
        // 词时间戳早于/晚于句子的，收进句子区间，避免进度条乱跳
        for (const w of cleanWords) {
          w.t = Math.max(begin, w.t);
          if (w.end && w.end < w.t) w.end = w.t + 0.05;
        }
      }
      doc.lines.push({
        time: begin,
        end: isFinite(endAttr) ? endAttr : begin + 4,
        text: mainText.trim(),
        words: cleanWords.length ? cleanWords : null,
        translation: translation.trim(),
        roman: roman.trim(),
        index: doc.lines.length,
      });
    }

    if (!doc.lines.length) return doc;
    doc.lines.sort((a, b) => a.time - b.time);
    for (let i = 0; i < doc.lines.length; i++) {
      const next = doc.lines[i + 1];
      const line = doc.lines[i];
      if (!isFinite(line.end) || (next && line.end > next.time)) {
        line.end = next ? next.time : line.time + Math.max(4, estimateDuration(line));
      }
      if (line.words) {
        for (const w of line.words) {
          if (!w.end) w.d = w.d || 0.3;
        }
      }
      line.index = i;
    }
    doc.synced = true;
    doc.wordLevel = sawWords;
    return doc;
  }

  const YRC_LINE_RE = /^\[(\d{1,6}),(\d{1,6})\](.*)$/;

  function parseYrc(raw) {
    const doc = { meta: { format: 'yrc' }, lines: [], synced: false, wordLevel: false };
    const bag = [];
    for (const rawLine of raw.replace(/^\ufeff/, '').split(/\r?\n/)) {
      const line = cleanLine(rawLine).trim();
      if (!line || line[0] === '{') continue; // YRC 头部 JSON
      const m = YRC_LINE_RE.exec(line);
      if (!m) continue;
      const start = parseInt(m[1], 10) / 1000;
      const dur = parseInt(m[2], 10) / 1000;
      const payload = m[3] || '';
      const words = [];
      let mm;
      // 两种风格靠「括号在前还是在字后」区分：
      // YRC: (start,dur,0)字   QRC: 字(start,dur)
      // 不能混用——QRC 用 A 正则会把「你(1000,300)」后面的「好」当成前一个词的文本。
      const styleA = /^\s*\(/.test(payload);
      if (styleA) {
        const reA = /\((\d+),(\d+)(?:,-?\d+)?\)([^(]*)/g;
        while ((mm = reA.exec(payload))) {
          const t = parseInt(mm[1], 10) / 1000;
          const d = Math.max(0.03, parseInt(mm[2], 10) / 1000);
          if (mm[3]) words.push({ t, text: mm[3], d, end: t + d });
        }
      } else {
        const reB = /([^()]+)\((\d+),(\d+)\)/g;
        while ((mm = reB.exec(payload))) {
          const t = parseInt(mm[2], 10) / 1000;
          const d = Math.max(0.03, parseInt(mm[3], 10) / 1000);
          words.push({ t, text: mm[1], d, end: t + d });
        }
      }
      if (!words.length) continue;
      // 词间空格按原样保留：逐字 span 是 inline-block，空格已被 CSS 的 pre 吃掉一半
      let text = words.map((w) => w.text).join('');
      const cleanedWords = [];
      for (const w of words) {
        if (w.text.length) cleanedWords.push(w);
      }
      text = text.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      bag.push({
        time: start,
        end: start + dur,
        text,
        words: cleanedWords,
        translation: '',
        index: 0,
      });
    }
    if (!bag.length) return doc;
    bag.sort((a, b) => a.time - b.time);
    bag.forEach((l, i) => {
      l.index = i;
      if (!l.end || (bag[i + 1] && l.end > bag[i + 1].time)) {
        l.end = bag[i + 1] ? bag[i + 1].time : l.time + Math.max(4, estimateDuration(l));
      }
    });
    doc.lines = bag;
    doc.synced = true;
    doc.wordLevel = true;
    return doc;
  }

  function looksYrc(raw) {
    return /^\[\d{1,6},\d{1,6}\]/m.test(raw) && /\(\d+,\d+(?:,-?\d+)?\)/.test(raw);
  }

  function estimateDuration(line) {
    if (line.words && line.words.length) {
      const last = line.words[line.words.length - 1];
      return last.t + (last.d || 0.3) - line.time;
    }
    return Math.min(9, Math.max(2, line.text.length * 0.28));
  }

  /** find the active line index for a playback position (binary search) */
  function activeIndex(lines, t) {
    if (!lines || !lines.length) return -1;
    let lo = 0;
    let hi = lines.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].time <= t + 0.001) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  /** word-level progress inside a line: returns {wordIndex, ratio} */
  function wordProgress(line, t) {
    if (!line || !line.words || !line.words.length) return { wordIndex: -1, ratio: 0 };
    const words = line.words;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const next = words[i + 1];
      const end = next ? next.t : w.t + (w.d || 0.3);
      if (t < w.t) return { wordIndex: i, ratio: 0 };
      if (t < end) return { wordIndex: i, ratio: Math.min(1, (t - w.t) / Math.max(0.02, end - w.t)) };
    }
    return { wordIndex: words.length - 1, ratio: 1 };
  }

  /** guess metadata from filename: "Artist - Title" */
  function guessFromName(stem) {
    const cleaned = stem.replace(/^\d{1,3}[\s.\-_]+/, '').trim();
    const m = /^(.{1,80}?)\s+[-–—]\s+(.{1,120})$/.exec(cleaned);
    if (m) return { artist: m[1].trim(), title: m[2].trim() };
    return { artist: '', title: cleaned };
  }

  MU.lyricParser = { parse, activeIndex, wordProgress, guessFromName, stripWordTags, parseTTML, parseYrc };
})();
