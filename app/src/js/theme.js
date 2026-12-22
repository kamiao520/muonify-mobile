/* ============================================================
   theme.js — palette API（单色主题下不再驱动界面）
   界面已改成黑 / 白 / 灰：封面只决定封面本身显示什么，不再影响按钮、
   进度条、选中态与背景光。保留 extract / fromUrl / fromSeed 接口形状，
   避免调用方改写；返回值固定为中性色，且不写任何内联变量。
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;

  const DEFAULT_PALETTE = { accent: '#f4f4f5', accent2: '#a3a3a3', accent3: '#737373' };

  function rgbToHsl(r, g, b) {
    r /= 255;
    g /= 255;
    b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let h = 0;
    let s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
      else if (max === g) h = ((b - r) / d + 2) / 6;
      else h = ((r - g) / d + 4) / 6;
    }
    return { h: h * 360, s, l };
  }

  function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360 / 360;
    s = Math.min(1, Math.max(0, s));
    l = Math.min(1, Math.max(0, l));
    if (s === 0) {
      const v = Math.round(l * 255);
      return [v, v, v];
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const hue = (t) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    return [Math.round(hue(h + 1 / 3) * 255), Math.round(hue(h) * 255), Math.round(hue(h - 1 / 3) * 255)];
  }

  const hex = (r, g, b) =>
    '#' + [r, g, b].map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('');

  /** main entry: extract a palette from an HTMLImageElement or ImageBitmap */
  function extract(source, w, h) {
    const SIZE = 34;
    const canvas = document.createElement('canvas');
    canvas.width = SIZE;
    canvas.height = SIZE;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return DEFAULT_PALETTE;
    try {
      ctx.drawImage(source, 0, 0, SIZE, SIZE);
    } catch {
      return DEFAULT_PALETTE;
    }
    let data;
    try {
      data = ctx.getImageData(0, 0, SIZE, SIZE).data;
    } catch {
      return DEFAULT_PALETTE;
    }

    // hue buckets: 18 x 20 degrees
    const BUCKETS = 18;
    const buckets = Array.from({ length: BUCKETS }, () => ({ weight: 0, r: 0, g: 0, b: 0, s: 0, l: 0, n: 0 }));

    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a < 200) continue;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const { h, s, l } = rgbToHsl(r, g, b);
      // ignore near black / near white / washed out pixels
      if (l < 0.12 || l > 0.94) continue;
      if (s < 0.10) continue;
      // weight saturated mid-tones the most
      const weight = Math.pow(s, 1.35) * (1 - Math.abs(l - 0.52) * 1.25);
      if (weight <= 0) continue;
      const bi = Math.min(BUCKETS - 1, Math.floor(h / (360 / BUCKETS)));
      const bk = buckets[bi];
      bk.weight += weight;
      bk.r += r * weight;
      bk.g += g * weight;
      bk.b += b * weight;
      bk.s += s * weight;
      bk.l += l * weight;
      bk.n += weight;
    }

    const ranked = buckets
      .filter((b) => b.weight > 0.001)
      .sort((a, b) => b.weight - a.weight);

    if (!ranked.length) return DEFAULT_PALETTE;

    const picked = [];
    const usedHue = [];

    for (const bk of ranked) {
      const r = bk.r / bk.weight;
      const g = bk.g / bk.weight;
      const b = bk.b / bk.weight;
      let { h, s, l } = rgbToHsl(r, g, b);
      // keep hues apart so the three blobs don't blend into mud
      if (usedHue.some((u) => Math.abs(((u - h + 540) % 360) - 180) < 34)) continue;
      // lift into a usable range for dark surfaces
      l = Math.min(0.68, Math.max(0.42, l));
      s = Math.min(1, Math.max(0.38, s * 1.08));
      picked.push({ h, s, l });
      usedHue.push(h);
      if (picked.length >= 3) break;
    }

    while (picked.length < 3) {
      const base = picked[0] || rgbToHsl(124, 108, 255);
      picked.push({ h: (base.h + 48 * (picked.length + 1)) % 360, s: base.s * 0.9, l: base.l });
    }

    const out = picked.map((c) => hslToRgb(c.h, c.s, c.l));
    return {
      accent: hex(out[0][0], out[0][1], out[0][2]),
      accent2: hex(out[1][0], out[1][1], out[1][2]),
      accent3: hex(out[2][0], out[2][1], out[2][2]),
      raw: picked,
    };
  }

  /** relative luminance to decide text color on accent */
  function isLight(hexColor) {
    const v = hexColor.replace('#', '');
    const r = parseInt(v.slice(0, 2), 16) / 255;
    const g = parseInt(v.slice(2, 4), 16) / 255;
    const b = parseInt(v.slice(4, 6), 16) / 255;
    const lin = (c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    const L = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    return L > 0.55;
  }

  let currentKey = '';
  const ACCENT_PROPS = ['--accent', '--accent-2', '--accent-3', '--accent-ink'];

  /* 只清掉早期版本可能写在 <html> 上的内联强调色；色值由 tokens.css
     按 data-theme 给：深色白、浅色黑。 */
  function paint(palette, key) {
    const root = document.documentElement;
    for (const p of ACCENT_PROPS) root.style.removeProperty(p);
    currentKey = key || '';
  }

  function reset() {
    paint(DEFAULT_PALETTE, '');
  }

  /* 切歌时仍会被调用，但不再加载封面取色、不再重画界面 ——
     省掉每首歌一张 34×34 小画布的颜色统计。 */
  function fromUrl(url, key) {
    if (!url) {
      reset();
      return Promise.resolve(DEFAULT_PALETTE);
    }
    if (key && key === currentKey) return Promise.resolve(null);
    paint(DEFAULT_PALETTE, key);
    return Promise.resolve(DEFAULT_PALETTE);
  }

  /** 无封面时的种子取色：单色主题下同样返回中性色 */
  function fromSeed(seed) {
    paint(DEFAULT_PALETTE, 'seed:' + String(seed || 'muonium'));
    return DEFAULT_PALETTE;
  }

  MU.theme = { extract, fromUrl, fromSeed, reset, paint, isLight, rgbToHsl, hslToRgb };
})();
