/* 离线节拍网格：整曲解码 → 谱通量 onset → 自相关估速 → 动态规划拍点。
   只对进入节奏模式的当前歌曲跑一次，结果按「曲目 + 时长 + 大小 + URL 路径」缓存。
   分析分片让出主线程；拿不到音频/失败时返回 null，节奏视图继续用实时逻辑。 */
(function () {
  'use strict';

  const api = window.muonium || {};
  const VERSION = 2;
  const TARGET_SR = 22050;
  const WIN = 1024;
  const HOP = 512;
  const MIN_BPM = 60;
  const MAX_BPM = 200;
  const MAX_BYTES = 120 * 1024 * 1024;
  const MAX_SECONDS = 10 * 60;
  const CACHE_LIMIT = 600;
  const YIELD_FRAMES = 256;

  let cache = null;
  let cacheLoaded = false;
  let saveTimer = 0;
  let gen = 0;

  function urlKey(track) {
    if (!track || !track.url) return '';
    try {
      const u = new URL(track.url);
      // 本地媒体服务每次启动都用随机端口，端口进了 key 就等于「重启后缓存全失效」。
      // 回环地址一律折成 local，只留路径。非本地源仍用 host + path（换 token 不影响）。
      const host = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname) ? 'local' : u.host;
      return host + u.pathname;
    } catch {
      return '';
    }
  }

  function keyOf(track) {
    if (!track) return '';
    const dur = Math.round(Number(track.duration) || 0);
    const size = Number(track.size || track.fileSize || (track._meta && track._meta.size) || 0);
    const mtime = track._meta ? Math.round(Number(track._meta.mtime) || 0) : 0;
    return [track.id || track.path || '', dur, size, mtime, urlKey(track)].join('|');
  }

  async function loadCache() {
    if (cacheLoaded) return cache;
    cacheLoaded = true;
    cache = { version: VERSION, entries: {} };
    if (!api.loadBeatCache) return cache;
    try {
      const raw = await api.loadBeatCache();
      if (raw && Number(raw.version) === VERSION && raw.entries && typeof raw.entries === 'object') {
        cache = raw;
      }
    } catch {}
    return cache;
  }

  function scheduleSave() {
    if (!api.saveBeatCache || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = 0;
      save();
    }, 900);
  }

  async function save() {
    if (!cache || !api.saveBeatCache) return;
    const rows = Object.entries(cache.entries).sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
    const entries = {};
    for (const [k, v] of rows.slice(0, CACHE_LIMIT)) entries[k] = v;
    cache.entries = entries;
    try {
      await api.saveBeatCache({ version: VERSION, entries });
    } catch {}
  }

  async function get(track) {
    if (!track) return null;
    const c = await loadCache();
    const hit = c.entries[keyOf(track)];
    return hit && Array.isArray(hit.beats) && hit.beats.length ? hit : null;
  }

  function remember(track, grid) {
    if (!cache || !track || !grid || !grid.beats || !grid.beats.length) return;
    cache.entries[keyOf(track)] = {
      bpm: grid.bpm,
      beats: grid.beats,
      confidence: grid.confidence,
      at: Date.now(),
    };
    scheduleSave();
  }

  /* ---------- 音频字节 ---------- */

  async function bytesFor(track) {
    if (!track) return null;
    /* 安卓：url 指向本地流（http://127.0.0.1:<port>/a?p=…），直接 fetch 整曲。
       走 IPC 的话是「原生读 5MB → Base64 编成字符串过桥 → JS 再解码」，
       字符串化的那一刻内存峰值翻倍；本地流由 MediaServer 带 Range 吐字节，只多一趟 socket 拷贝。 */
    if (track.url && /^https?:\/\//i.test(track.url)) {
      try {
        const r = await fetch(track.url);
        if (r.ok) return await r.arrayBuffer();
      } catch {}
    }
    // 实测：media:// 的 fetch 会在渲染进程里同时留下响应缓冲和 arrayBuffer 副本，
    // 峰值反而比 IPC 直读更高，所以本地文件优先走 IPC
    if (track.path && api.readAudioFile) {
      const b = await api.readAudioFile(track.path);
      if (b) return b;
    }
    if (track.url && /^media:/i.test(track.url)) {
      const r = await fetch(track.url);
      return r.ok ? await r.arrayBuffer() : null;
    }
    if (track.url && api.fetchAudioBytes) {
      return await api.fetchAudioBytes(track.url);
    }
    return null;
  }

  function toArrayBuffer(bytes) {
    if (!bytes) return null;
    if (bytes instanceof ArrayBuffer) return bytes;
    if (!bytes.buffer) return null;
    // 整段连续时直接借底层 buffer：decodeAudioData 会接管它，再复制一份只会白翻一倍内存
    if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer;
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  function monoAt(buf, sr) {
    const n = buf.length;
    const ch = Math.max(1, buf.numberOfChannels);
    const mono = new Float32Array(n);
    for (let c = 0; c < ch; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += d[i] / ch;
    }
    if (buf.sampleRate === sr) return mono;
    const ratio = buf.sampleRate / sr;
    const outN = Math.max(1, Math.floor(n / ratio));
    const out = new Float32Array(outN);
    for (let i = 0; i < outN; i++) {
      const x = i * ratio;
      const i0 = Math.floor(x);
      const i1 = Math.min(n - 1, i0 + 1);
      const t = x - i0;
      out[i] = mono[i0] * (1 - t) + mono[i1] * t;
    }
    return out;
  }

  /* ---------- FFT / 谱通量 ---------- */

  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (-2 * Math.PI) / len;
      const wr = Math.cos(ang);
      const wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1;
        let ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const ur = re[i + k];
          const ui = im[i + k];
          const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
          const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
          re[i + k] = ur + vr;
          im[i + k] = ui + vi;
          re[i + k + len / 2] = ur - vr;
          im[i + k + len / 2] = ui - vi;
          const ncr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = ncr;
        }
      }
    }
  }

  /* 生成器：每 YIELD_FRAMES 帧让一次，调用方决定同步跑完还是异步分片 */
  function* onsetEnvelopeGen(samples, sr) {
    const n = samples.length;
    const frames = Math.max(1, Math.floor((n - WIN) / HOP) + 1);
    const env = new Float32Array(frames);
    const win = new Float32Array(WIN);
    for (let i = 0; i < WIN; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1));
    const re = new Float32Array(WIN);
    const im = new Float32Array(WIN);
    const prev = new Float32Array(WIN / 2);
    for (let f = 0; f < frames; f++) {
      const off = f * HOP;
      for (let i = 0; i < WIN; i++) {
        re[i] = (samples[off + i] || 0) * win[i];
        im[i] = 0;
      }
      fft(re, im);
      let flux = 0;
      for (let k = 1; k < WIN / 2; k++) {
        const hz = (k * sr) / WIN;
        if (hz < 30 || hz > 8000) continue;
        const mag = Math.log1p(Math.sqrt(re[k] * re[k] + im[k] * im[k]));
        const d = mag - prev[k];
        if (d > 0) flux += d;
        prev[k] = mag;
      }
      env[f] = flux;
      if (f % YIELD_FRAMES === 0) yield;
    }
    // 去掉缓慢起伏，只留瞬态；再按 95 分位归一化
    const radius = Math.max(3, Math.round((0.2 * sr) / HOP));
    const out = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      let s = 0;
      let c = 0;
      const a = Math.max(0, i - radius);
      const b = Math.min(frames - 1, i + radius);
      for (let j = a; j <= b; j++) { s += env[j]; c++; }
      out[i] = Math.max(0, env[i] - s / c);
    }
    const sorted = Array.from(out).sort((x, y) => x - y);
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || 1;
    for (let i = 0; i < frames; i++) out[i] /= p95;
    // 峰只落在整数帧上，分数周期采样会削峰；做 3 帧最大值平滑
    const smooth = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      smooth[i] = Math.max(out[i], out[i - 1] || 0, out[i + 1] || 0);
    }
    return smooth;
  }

  /* ---------- 估速 / 动态规划 ---------- */

  /* 在给定周期 lag 下，从相位 ph 起按拍采样包络的平均值（线性插值） */
  function meanAt(env, lag, ph) {
    let s = 0;
    let c = 0;
    for (let x = ph; x + 1 < env.length; x += lag) {
      const i = Math.floor(x);
      const t = x - i;
      s += env[i] * (1 - t) + (env[i + 1] || 0) * t;
      c++;
    }
    return c ? s / c : 0;
  }

  /* 对候选周期找最优相位（0.5 帧步进，避免拍点正好落在两帧之间被削峰） */
  function bestPhaseOf(env, lag) {
    let best = 0;
    let ph = 0;
    for (let p = 0; p < lag; p += 0.5) {
      const v = meanAt(env, lag, p);
      if (v > best) { best = v; ph = p; }
    }
    return { ph, mean: best };
  }

  function estimateTempo(env, frameRate) {
    const minLag = Math.max(2, Math.round((60 / MAX_BPM) * frameRate));
    const maxLag = Math.min(env.length - 2, Math.round((60 / MIN_BPM) * frameRate));
    if (maxLag <= minLag) return null;
    let bestLag = 0;
    let bestScore = 0;
    let bestMean = 0;
    let bestPh = 0;
    let sum = 0;
    let count = 0;
    // 0.25 帧步进的分数周期：21.53 帧这种非整数周期不会因为取整而漂移
    const STEP = 0.25;
    for (let lag = minLag; lag <= maxLag + 1e-9; lag += STEP) {
      // 梳状滤波：对每个候选周期，找相位，让所有拍点上的 onset 能量之和最大。
      // 只看自相关容易把 120 BPM 锁成 60 BPM（隔一拍也有能量），梳状打分能区分。
      const r = bestPhaseOf(env, lag);
      sum += r.mean;
      count++;
      const bpm = (60 * frameRate) / lag;
      // 对数正态节奏先验：以 118 BPM 为中心。半速/倍速都会掉分，
      // 避免「隔一拍采样总能挑到更强的那半拍」把 120 锁成 60。
      const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 118) / 1.0, 2));
      const s = r.mean * prior;
      if (s > bestScore) {
        bestScore = s;
        bestLag = lag;
        bestMean = r.mean;
        bestPh = r.ph;
      }
    }
    if (!bestLag) return null;
    // 八度纠正：所选周期的「中点」若同样有拍级能量，说明真正的拍是它的一半。
    // 只在 2 拍以内纠正，且不超过 MAX_BPM 对应的最短周期。
    let lag = bestLag;
    let mean = bestMean;
    let ph = bestPh;
    for (let k = 0; k < 2; k++) {
      const half = lag / 2;
      if (half < minLag) break;
      const mid = meanAt(env, lag, ph + half);
      if (mid < 0.38 * mean) break;
      const r = bestPhaseOf(env, half);
      lag = half;
      mean = r.mean;
      ph = r.ph;
    }
    const avg = sum / count || 1e-9;
    return { period: lag, bpm: (60 * frameRate) / lag, confidence: mean / avg };
  }

  function trackBeats(env, frameRate, period) {
    const n = env.length;
    const minLag = Math.max(2, Math.round(period * 0.82));
    const maxLag = Math.max(minLag + 1, Math.round(period * 1.18));
    const score = new Float32Array(n);
    const back = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      const lo = Math.max(0, i - maxLag);
      const hi = i - minLag;
      let best = 0;
      let bi = -1;
      for (let j = lo; j <= hi; j++) {
        const pen = 0.03 * Math.abs((i - j) - period);
        const v = score[j] - pen;
        if (v > best) { best = v; bi = j; }
      }
      score[i] = env[i] + best;
      back[i] = bi;
    }
    let end = 0;
    const from = Math.max(0, n - Math.round(period * 2));
    for (let i = from; i < n; i++) if (score[i] > score[end]) end = i;
    const beats = [];
    let i = end;
    let guard = 0;
    while (i >= 0 && guard++ < n) {
      // 谱通量是以整窗为单位算的，帧时间取窗中心而不是窗起点，否则拍点会整体偏后半个窗
      beats.push((i + WIN / 2 / HOP) / frameRate);
      i = back[i];
    }
    beats.reverse();
    const out = [];
    for (const b of beats) {
      if (!out.length || b - out[out.length - 1] > 0.12) out.push(b);
    }
    return out;
  }

  function beatConfidence(env, frameRate, beats) {
    if (!beats.length) return 0;
    let s = 0;
    for (const b of beats) {
      // beats 已换算到窗中心，这里换回谱通量的帧坐标再取值
      const x = b * frameRate - WIN / 2 / HOP;
      const i = Math.floor(x);
      const t = x - i;
      const a = env[i] || 0;
      const c = env[i + 1] || 0;
      s += a * (1 - t) + c * t;
    }
    let total = 0;
    for (let i = 0; i < env.length; i++) total += env[i];
    const mean = total / env.length || 1e-9;
    return s / beats.length / mean;
  }

  function gridFromEnvelope(env, frameRate) {
    const t = estimateTempo(env, frameRate);
    if (!t) return null;
    const beats = trackBeats(env, frameRate, t.period);
    const confidence = beatConfidence(env, frameRate, beats);
    if (beats.length < 8 || confidence < 1.12) return null;
    return { version: VERSION, bpm: t.bpm, period: t.period / frameRate, beats, confidence };
  }

  /** 同步入口，测试用 */
  function analyzeSamples(samples, sr) {
    if (!samples || !samples.length || !sr) return null;
    const it = onsetEnvelopeGen(samples, sr);
    let r = it.next();
    while (!r.done) r = it.next();
    return gridFromEnvelope(r.value, sr / HOP);
  }

  /** 异步分片入口：长歌不会长时间占住渲染主线程 */
  async function analyzeSamplesAsync(samples, sr, alive) {
    if (!samples || !samples.length || !sr) return null;
    const it = onsetEnvelopeGen(samples, sr);
    let r = it.next();
    while (!r.done) {
      if (alive && !alive()) return null;
      await new Promise((res) => setTimeout(res, 0));
      r = it.next();
    }
    if (alive && !alive()) return null;
    return gridFromEnvelope(r.value, sr / HOP);
  }

  /* 直接在 22.05k 的离线上下文里解码：重采样放在解码阶段完成，
     省掉「44.1k 整曲缓冲 + 再重采样一份」这两份大内存。 */
  async function decodeToBuffer(ab) {
    const P = window.MU && MU.player && MU.player.ctx;
    const OC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    let ctx = null;
    let own = false;
    try {
      if (OC) { ctx = new OC(1, 1, TARGET_SR); own = true; }
    } catch {}
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = P || (AC ? new AC() : null);
      own = !P && !!ctx;
    }
    if (!ctx) return null;
    try {
      return await ctx.decodeAudioData(ab);
    } catch {
      return null;
    } finally {
      if (own) { try { ctx.close && ctx.close(); } catch {} }
    }
  }

  async function analyze(track) {
    const my = ++gen;
    const cached = await get(track);
    if (cached) return cached;
    let bytes = await bytesFor(track);
    if (my !== gen || !bytes) return null;
    let ab = toArrayBuffer(bytes);
    bytes = null;
    if (!ab || ab.byteLength > MAX_BYTES) return null;
    let buf = await decodeToBuffer(ab);
    ab = null;
    if (my !== gen || !buf) return null;
    if (!buf.duration || buf.duration > MAX_SECONDS) return null;
    const mono = monoAt(buf, TARGET_SR);
    buf = null;
    const grid = await analyzeSamplesAsync(mono, TARGET_SR, () => my === gen);
    if (my !== gen || !grid) return null;
    remember(track, grid);
    return grid;
  }

  function cancel() {
    gen++;
  }

  window.MU = window.MU || {};
  window.MU.beatGrid = {
    get,
    analyze,
    cancel,
    keyOf,
    // 测试/诊断用
    analyzeSamples,
    _debugEnvelope: (samples, sr) => {
      const it = onsetEnvelopeGen(samples, sr);
      let r = it.next();
      while (!r.done) r = it.next();
      return r.value;
    },
  };
})();
