/* ============================================================
   player.js — Web Audio playback engine
   queue · modes · crossfade · resume memory · media session
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;

  const FADE_MS = 260;

  /* 五段均衡：挂在分析器之后、总音量之前，两副甲板共用同一条链。
     关闭时五个 Biquad 都是 0dB 平直，不改变原声。 */
  const EQ_BANDS = [
    { key: 'low', type: 'lowshelf', freq: 80, q: 0.7 },
    { key: 'lowmid', type: 'peaking', freq: 250, q: 1.0 },
    { key: 'mid', type: 'peaking', freq: 1000, q: 1.1 },
    { key: 'himid', type: 'peaking', freq: 4000, q: 1.0 },
    { key: 'high', type: 'highshelf', freq: 12000, q: 0.7 },
  ];
  const EQ_PRESETS = {
    off: { label: '关闭', gains: [0, 0, 0, 0, 0] },
    pop: { label: '流行', gains: [2, -1, 1, 3, 2] },
    rock: { label: '摇滚', gains: [4, 2, -1, 2, 4] },
    vocal: { label: '人声', gains: [-2, 0, 3, 3, 1] },
    bass: { label: '低音', gains: [6, 3, 0, -1, -2] },
  };

  class Player {
    constructor() {
      /* 双甲板：切歌智能过渡要在上一首还没放完时就让下一首先出声。
         平时只有 active 那副甲板在响，另一副提前挂好下一首的 src 预热。 */
      this.decks = [this._makeDeck(), this._makeDeck()];
      this.active = 0;

      this.ctx = null;
      this.gain = null;
      this.analyser = null;

      this.queue = [];        // array of track objects
      this.index = -1;
      this.mode = 'sequential';
      this.volume = 0.8;
      this.muted = false;
      this.playing = false;
      this.current = null;

      this._fadeTimer = 0;
      this._clock = 0;
      this._seeking = false;
      this._pendingSeek = null;
      this._lastEmit = 0;

      this._xfade = null;        // 进行中的过渡 { outDeck, inDeck, timer, kind }
      this._prepared = null;     // 预热好的下一首 { index, track, deck }
      this._prepResolving = false;
      this._tailQuietSince = 0;
      this.eqNodes = [];

      this.bindAudio();
      this.bindMediaSession();
      this.startClock();
    }

    _makeDeck() {
      const a = new Audio();
      a.preload = 'auto';
      a.crossOrigin = 'anonymous';
      return { audio: a, gain: null };
    }

    /** 当前在响的那副甲板；界面/歌词/进度都只认它 */
    get audio() {
      return this.decks[this.active].audio;
    }

    /* ---------------- audio graph ---------------- */
    ensureGraph() {
      if (this.ctx) return;
      try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        this.ctx = new Ctx();
        this.analyser = this.ctx.createAnalyser();
        // 512 点：低频分辨率足够做鼓点检测，节奏画面才不会"乱踩"
        this.analyser.fftSize = 512;
        this.analyser.smoothingTimeConstant = 0.55;
        this.gain = this.ctx.createGain();
        this.gain.gain.value = this.muted ? 0 : this.volume;
        // 两副甲板各自过自己的增益（交叉淡入淡出），再汇到同一个分析器 → 五段均衡 → 总音量
        for (const deck of this.decks) {
          deck.source = this.ctx.createMediaElementSource(deck.audio);
          deck.gain = this.ctx.createGain();
          deck.gain.gain.value = 1;
          deck.source.connect(deck.gain);
          deck.gain.connect(this.analyser);
        }
        // 先按顺序建好再赋给 this.eqNodes：在 map 回调里读 this.eqNodes 拿到的还是旧空数组
        const eqs = [];
        for (const b of EQ_BANDS) {
          const f = this.ctx.createBiquadFilter();
          f.type = b.type;
          f.frequency.value = b.freq;
          f.Q.value = b.q;
          f.gain.value = 0;
          if (eqs.length) eqs[eqs.length - 1].connect(f);
          eqs.push(f);
        }
        this.eqNodes = eqs;
        this.analyser.connect(this.eqNodes[0]);
        this.eqNodes[this.eqNodes.length - 1].connect(this.gain);
        this.gain.connect(this.ctx.destination);
        this.applyEq();
      } catch (err) {
        // AudioContext is optional; the element still plays on its own
        console.warn('[player] audio graph unavailable', err);
        this.ctx = null;
      }
    }

    bindAudio() {
      this.decks.forEach((deck) => this._bindDeck(deck));
    }

    _bindDeck(deck) {
      const a = deck.audio;
      // 淡出的上一首还会继续发 pause/ended/timeupdate，这些都不是当前歌的事件
      const mine = () => deck === this.decks[this.active];

      a.addEventListener('loadedmetadata', () => {
        if (!mine()) return;
        if (this.current) {
          this.current.duration = isFinite(a.duration) ? a.duration : this.current.duration || 0;
        }
        if (this._pendingSeek != null) {
          const want = this._pendingSeek;
          this._pendingSeek = null;
          // 记录点贴在结尾时从头放，否则会「刚出声就 ended」
          const tooLate = isFinite(a.duration) && a.duration > 0 && want > a.duration - 3;
          try {
            a.currentTime = tooLate ? 0 : Math.min(want, a.duration - 0.05);
          } catch {}
        }
        MU.bus.emit('player:duration', a.duration || 0);
      });

      a.addEventListener('timeupdate', () => {
        if (!mine()) return;
        this.emitTime(true);
      });

      a.addEventListener('play', () => {
        if (!mine()) return;
        this.playing = true;
        document.body.classList.add('is-playing');
        MU.bus.emit('player:playstate', true);
        this.persistPosition();
        // 真正出声才算听过：自动切歌、随机、下一首都会走到这里，
        // 只靠「点歌」那一处记录的话，连着听一小时也只有第一首进列表
        this.pushRecent(this.current);
      });

      a.addEventListener('pause', () => {
        if (!mine()) return;
        this.playing = false;
        document.body.classList.remove('is-playing');
        MU.bus.emit('player:playstate', false);
        this.persistPosition();
      });

      a.addEventListener('ended', () => {
        // 淡出中的旧甲板放完是计划内的事，不要触发「自动下一首」
        if (!mine()) return;
        this.handleEnded();
      });

      a.addEventListener('error', () => {
        if (!mine()) return;
        const err = a.error;
        if (!this.current) return;
        // 已经切到别的歌了，这是上一条 src 的迟到错误
        if (this._srcToken !== this._loadToken) return;
        console.warn('[player] audio error', err && err.code, this.current && this.current.path);
        MU.bus.emit('player:error', { code: err && err.code, track: this.current });
        // 解码/网络失败也算播不了，走同一套跳过逻辑
        this.handleTrackError(this.current, err && err.code === 4 ? '音源不支持' : '音频加载失败');
      });

      a.addEventListener('waiting', () => {
        if (mine()) MU.bus.emit('player:buffering', true);
      });
      a.addEventListener('canplay', () => {
        if (mine()) MU.bus.emit('player:buffering', false);
      });
      a.addEventListener('playing', () => {
        if (!mine()) return;
        MU.bus.emit('player:buffering', false);
        // 真的出声了才清零，避免「跳过 N 首后又能播」被提前重置
        this.failStreak = 0;
        if (this.current) this.current.failed = false;
      });
      a.addEventListener('progress', () => {
        if (!mine()) return;
        try {
          if (a.buffered.length && a.duration) {
            const end = a.buffered.end(a.buffered.length - 1);
            MU.bus.emit('player:buffered', end / a.duration);
          }
        } catch {}
      });
    }

    bindMediaSession() {
      if (!('mediaSession' in navigator)) return;
      const set = (action, fn) => {
        try {
          navigator.mediaSession.setActionHandler(action, fn);
        } catch {}
      };
      set('play', () => this.play());
      set('pause', () => this.pause());
      set('previoustrack', () => this.prev());
      set('nexttrack', () => this.next());
      set('seekbackward', () => this.seek(this.audio.currentTime - 10));
      set('seekforward', () => this.seek(this.audio.currentTime + 10));
      set('seekto', (d) => {
        if (d && d.seekTime != null) this.seek(d.seekTime);
      });
    }

    updateMediaSession(track) {
      if (!('mediaSession' in navigator) || !track) return;
      try {
        const art = MU.tags.coverUrl(track);
        navigator.mediaSession.metadata = new MediaMetadata({
          title: track.title || '未知歌曲',
          artist: track.artist || '未知歌手',
          album: track.album || '',
          artwork: art ? [{ src: art, sizes: '512x512', type: 'image/jpeg' }] : [],
        });
      } catch {}
    }

    /* ---------------- clock ---------------- */
    /* 进度时钟。以前挂在 requestAnimationFrame 上，等于每秒 60 次把渲染进程
       叫醒，而 emitTime 自己还限流到 60ms —— 那 44 次唤醒纯属空转。
       窗口最小化（只留悬浮窗）时，这些空转会让 Chromium 认为页面一直活跃，
       不肯把合成和定时器降下去，实测白占几十 MB。
       换成 setTimeout(60)：进度条还是 16fps，后台会被 Chromium 自动节流到 1s。 */
    startClock() {
      clearTimeout(this._clock); // 重复调用（隐藏→恢复）不能留下两条定时器链
      const tick = () => {
        this.emitTime(false);
        this._smartTick();
        // 45ms：歌词高亮跟拍更紧（60ms 时平均晚 30ms 才切句）
        this._clock = setTimeout(tick, 45);
      };
      tick();
    }

    /** 耳机/扬声器实际出声比 currentTime 略晚：按输出延迟补一点提前量，
        让逐字高亮与听到的声音对齐。上限 200ms，避免蓝牙大延迟时跳过头。 */
    audioLead() {
      let lead = 0.03; // 45ms 时钟的平均等待 + 一点点预判
      try {
        const c = this.ctx;
        if (c) {
          const o = Number(c.outputLatency) || 0;
          const b = Number(c.baseLatency) || 0;
          lead += Math.max(o, b);
        }
      } catch {}
      return Math.min(0.2, Math.max(0.02, lead));
    }

    stopClock() {
      clearTimeout(this._clock);
      this._clock = 0;
    }

    emitTime(force) {
      const now = performance.now();
      if (!force && now - this._lastEmit < 45) return;
      this._lastEmit = now;
      /* 播放中每 20 秒把位置落进 state：只在 play/pause 记录的话，
         一直播着直接退出，存下的还是开播时那一点，回来等于没续上。
         5 秒一写等于每分钟 12 次全量序列化 + 原子落盘，没必要。 */
      if (this.current && this.playing && now - (this._lastPersistAt || 0) > 20000) {
        this._lastPersistAt = now;
        this.persistPosition();
      }
      MU.bus.emit('player:time', {
        current: this.audio.currentTime || 0,
        duration: this.audio.duration || (this.current && this.current.duration) || 0,
        buffered: 0,
      });
    }

    /* ---------------- queue ---------------- */
    setQueue(tracks, startIndex, opts) {
      const list = Array.isArray(tracks) ? tracks.slice() : [];
      // 队列里可能是音源返回的原始条目，统一成 track，否则取流那步会被跳过
      const canWrap = MU.sources && typeof MU.sources.toTrack === 'function';
      this.queue = canWrap
        ? list.map((t) => (t && !t.isRemote && t.sourceId ? MU.sources.toTrack(t) : t))
        : list;
      this.index = typeof startIndex === 'number' ? startIndex : -1;
      this._shuffleBag = null;
      // 没播放过的在线歌没有快照，重启后队列会缩水；整批入队时先存一份
      if (MU.library && MU.library.rememberRemotes) MU.library.rememberRemotes(this.queue);
      MU.bus.emit('player:queue', this.queue);
      this.saveQueue();
      if (opts && opts.autoplay && this.index >= 0) {
        this.load(this.queue[this.index], true);
      }
    }

    /** 队列持久化：只存 id，重启后再用 findTrack 还原。
        存整对象会把封面/歌词/raw 全写进 state，体积大几十倍。 */
    saveQueue() {
      MU.state.queue = this.queue.map((t) => (t && t.id) || '').filter(Boolean);
      MU.state.queueIndex = this.index;
      MU.store.save();
    }

    enqueueNext(track) {
      if (!track) return;
      if (this.index < 0) {
        this.queue.push(track);
        this.index = this.queue.length - 1;
      } else {
        this.queue.splice(this.index + 1, 0, track);
      }
      MU.bus.emit('player:queue', this.queue);
      this.saveQueue();
      MU.island.notify('已加入下一首播放', 'queue');
    }

    enqueueLast(track) {
      if (!track) return;
      this.queue.push(track);
      MU.bus.emit('player:queue', this.queue);
      this.saveQueue();
      MU.island.notify('已加入播放队列', 'queue');
    }

    removeAt(i) {
      if (i < 0 || i >= this.queue.length) return;
      const isCurrent = i === this.index;
      this.queue.splice(i, 1);
      if (i < this.index) this.index--;
      else if (isCurrent) {
        this.index = Math.min(this.index, this.queue.length - 1);
        if (this.queue.length && this.playing) this.load(this.queue[this.index], true);
        else if (!this.queue.length) this.clear();
      }
      MU.bus.emit('player:queue', this.queue);
      this.saveQueue();
    }

    clear() {
      this._abortPrepared();
      this._cancelXfade();
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
      this.current = null;
      this._loadedId = '';
      this.queue = [];
      this.index = -1;
      MU.bus.emit('player:track', null);
      MU.bus.emit('player:queue', []);
      this.saveQueue();
    }

    /* ---------------- load / play ---------------- */
    load(track, autoplay, startAt) {
      if (!track) return;
      // 手动切歌/重载：停掉还在淡出的上一首，预热作废
      this._abortPrepared();
      this._cancelXfade();
      // 兜底：直接塞进来的音源条目也转成 track
      if (!track.isRemote && track.sourceId && MU.sources && typeof MU.sources.toTrack === 'function') {
        track = MU.sources.toTrack(track);
      }
      const needsResolve = Boolean(track.isRemote && !track.url);
      const prev = this.current;
      // 取流要几秒，先把上一首停下来（此时 current 还是旧的，播放进度才存得对）
      if (needsResolve) {
        try {
          this.audio.pause();
        } catch {}
      }
      this.current = track;
      /* 切到别的歌：上一首（包括上次退出时那首）的进度作废。
         否则「听 A → 退出 → 听 B → 再点回 A」还会接着退出前的 2:13 播。 */
      if (MU.state.positions) {
        for (const id of [prev && prev.id, MU.state.lastTrack]) {
          if (id && id !== track.id) delete MU.state.positions[id];
        }
      }
      this._pendingSeek = null;
      // 每次 load 换一个令牌：取流是异步的，期间用户可能又切了歌
      this._loadToken = (this._loadToken || 0) + 1;
      const token = this._loadToken;

      /* 切音质要原地重载：调用方传了 startAt 就用它，否则沿用上次的进度。
         但「上次听到结尾」不能算进度：那首歌的位置等于时长，再续播就是一起播
         立刻 ended，表现出来就是「点第一首直接跳到下一首」。这种位置当 0。 */
      const saved = MU.state.positions && MU.state.positions[track.id];
      let pos = Number(startAt) > 0 ? Number(startAt) : Number(saved) || 0;
      const knownDur = Number(track.duration) || 0;
      if (knownDur && pos > knownDur - 4) pos = 0;
      if (pos > 0.5) this._pendingSeek = pos;

      this.updateMediaSession(track);
      MU.bus.emit('player:track', track);
      MU.bus.emit('player:duration', track.duration || 0);

      // 远程曲目要先取流。随机/下一首直接跳过来时 url 还是空的，
      // 老代码会把空字符串塞给 audio.src，于是「点了没反应」。
      if (needsResolve) {
        this.pendingResolve = true;
        MU.island.notify('正在取流…', 'download');
        MU.sources
          .resolve(track)
          .then(() => {
            if (token !== this._loadToken) return;
            this.pendingResolve = false;
            this.attachSource(track, autoplay);
          })
          .catch((err) => {
            if (token !== this._loadToken) return;
            this.pendingResolve = false;
            this.handleTrackError(track, (err && err.message) || '取流失败');
          });
        return;
      }

      // 已有 URL 的在线曲目（队列复用 / 上次退出遗留）也要补取歌词，否则歌词页永远等不到
      if (track.isRemote && MU.sources && MU.sources.ensureLyrics) MU.sources.ensureLyrics(track);
      this.attachSource(track, autoplay);
    }

    attachSource(track, autoplay) {
      this._srcToken = this._loadToken;
      this._tailQuietSince = 0;
      this._prepared = null;
      this.audio.src = track.url;
      // 记住音频里装的是哪首：切歌瞬间上一首迟到的 pause 事件不能写到新歌上
      this._loadedId = track.id;
      try {
        this.audio.load();
      } catch {}
      // 换歌/重载后把速度补回去（audio 元素不会记住上一次的 rate）
      this.applyRate();
      if (autoplay) this.play(true);
    }

    /* ---------- 播放速度 ----------
       1.0 以外都保持音高（preservesPitch），变速不变调，听播客/练歌都用得上。 */
    applyRate() {
      const r = Number((MU.state && MU.state.rate) || 1) || 1;
      try {
        this.audio.preservesPitch = true;
        this.audio.mozPreservesPitch = true;
        this.audio.webkitPreservesPitch = true;
        this.audio.playbackRate = r;
      } catch {}
      MU.bus.emit('player:rate', r);
      return r;
    }

    setRate(rate) {
      const r = Math.min(2, Math.max(0.5, Number(rate) || 1));
      MU.state.rate = r;
      if (MU.store && MU.store.save) MU.store.save();
      return this.applyRate();
    }

    /** 单曲失败：提示并跳下一首，连续失败到上限就停住，别无限空转 */
    handleTrackError(track, message) {
      // 同一首歌可能同时触发「取流失败」和「解码失败」，只处理一次
      if (this._failToken === this._loadToken) return;
      this._failToken = this._loadToken;

      const name = (track && (track.title || track.name)) || '这首歌';
      if (this.queue.length <= 1) {
        MU.island.notify(`《${name}》无法播放` + (message ? '：' + message : ''), 'error');
        MU.bus.emit('player:playstate', false);
        return;
      }
      this.failStreak = (this.failStreak || 0) + 1;
      // 记下来，随机模式下尽量不再挑到它
      track.failed = true;
      if (this.failStreak >= 5) {
        this.failStreak = 0;
        this.playing = false;
        MU.bus.emit('player:playstate', false);
        MU.island.notify('连续 5 首都播不了，已停下', 'error');
        return;
      }
      MU.island.notify(`《${name}》跳过` + (message ? '：' + message : ''), 'error');
      setTimeout(() => {
        // 期间用户可能已经自己切歌了
        if (this.current === track) this.next(true);
      }, 420);
    }

    play(fresh) {
      this.ensureGraph();
      if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      if (!this.current) {
        if (this.queue.length) {
          if (this.index < 0) this.index = 0;
          this.saveQueue();
          this.load(this.queue[this.index], true);
        }
        return;
      }
      // 恢复出来的在线曲目还没有流地址，先 load 一次把流取回来再播
      if (this.current.isRemote && !this.current.url && !this.pendingResolve) {
        this.load(this.current, true);
        return;
      }
      const p = this.audio.play();
      if (p && p.catch) {
        p.catch((err) => {
          console.warn('[player] play rejected', err && err.name);
          MU.bus.emit('player:playstate', false);
          this.playing = false;
          document.body.classList.remove('is-playing');
        });
      }
      this.fadeTo(this.muted ? 0 : this.volume, fresh ? FADE_MS : 120);
    }

    pause() {
      // 过渡到一半暂停：把旧甲板立刻收掉，别只剩它在响
      if (this._xfade) this._cancelXfade();
      this.audio.pause();
      this.persistPosition();
    }

    toggle() {
      if (this.playing) this.pause();
      else this.play();
    }

    seek(seconds) {
      if (!isFinite(seconds)) return;
      const dur = this.audio.duration || (this.current && this.current.duration) || 0;
      const t = Math.max(0, Math.min(dur ? dur - 0.05 : seconds, seconds));
      try {
        this.audio.currentTime = t;
      } catch {
        this._pendingSeek = t;
      }
      this.emitTime(true);
    }

    seekRatio(r) {
      const dur = this.audio.duration || (this.current && this.current.duration) || 0;
      if (dur) this.seek(dur * U.clamp(r, 0, 1));
    }

    /* ---------------- volume ---------------- */
    setVolume(v) {
      this.volume = U.clamp(v, 0, 1);
      this.muted = this.volume === 0 ? this.muted : false;
      MU.store.set('volume', this.volume, true);
      if (this.gain) this.fadeTo(this.muted ? 0 : this.volume, 100);
      else this.audio.volume = this.muted ? 0 : this.volume;
      MU.bus.emit('player:volume', { volume: this.volume, muted: this.muted });
    }

    toggleMute() {
      this.muted = !this.muted;
      MU.store.set('muted', this.muted, true);
      if (this.gain) this.fadeTo(this.muted ? 0 : this.volume, 140);
      else this.audio.volume = this.muted ? 0 : this.volume;
      MU.bus.emit('player:volume', { volume: this.volume, muted: this.muted });
      if (this.muted) MU.island.notify('已静音', 'volume', 0);
      else MU.island.notify('音量 ' + Math.round(this.volume * 100) + '%', 'volume', this.volume);
    }

    fadeTo(target, ms) {
      if (!this.gain || !this.ctx) {
        this.audio.volume = target;
        return;
      }
      const g = this.gain.gain;
      const now = this.ctx.currentTime;
      try {
        g.cancelScheduledValues(now);
        g.setValueAtTime(g.value, now);
        g.linearRampToValueAtTime(target, now + ms / 1000);
      } catch {
        this.audio.volume = target;
      }
      // keep element volume at 1 so the graph owns the level
      this.audio.volume = 1;
    }

    /* ============================================================
       切歌智能过渡（双甲板）
       ------------------------------------------------------------
       smart    : 提前 9s 预热下一首；尾部 8s 采样电流能量，到剩 3.2s 时做判断：
                  已经安静 ≥0.6s（自然收尾）→ 等到最后 0.9s 再叠 0.75s 短过渡；
                  否则（一直有声到结尾/硬切歌）→ 立刻 3s 等功率交叉淡入淡出。
       crossfade: 固定在剩 4s 时做 4s 交叉淡入淡出
       gapless  : 固定 0.3s 贴尾短叠，接近无缝
       off      : 不预热、不过渡，照旧等 ended 再切
       淡出曲线用 cos/sin（等功率），两首同时响时总响度不掉坑。
       ============================================================ */
    xfadeMode() {
      const m = (MU.state && MU.state.xfade) || 'smart';
      const map = {
        smart: { mode: 'smart', sec: 3 },
        crossfade: { mode: 'crossfade', sec: 4 },
        gapless: { mode: 'gapless', sec: 0.3 },
        off: { mode: 'off', sec: 0 },
      };
      return map[m] || map.smart;
    }

    _smartTick() {
      if (!this.ctx || !this.playing || !this.current || !this.audio.src) return;
      if (this._xfade || this._sleepOnEnd) return;
      const cfg = this.xfadeMode();
      if (cfg.mode === 'off') return;
      const a = this.audio;
      const dur = isFinite(a.duration) && a.duration > 0 ? a.duration : Number(this.current.duration) || 0;
      if (!dur || dur < 12) return;
      const remain = dur - a.currentTime;
      if (remain <= 8) this._sampleTail();
      // 换源/搜索有时要几秒，只提前 25 秒不够：短歌或用户手动点下一首时根本还没进窗口，
      // 只能重新取流、歌词又「正在加载」。开播 2 秒后就先预取下一首（流 + 歌词一起），
      // 到点自动过渡与手动下一首都能直接用预热好的甲板。
      if (remain <= Math.min(25, Math.max(9, dur * 0.3)) || a.currentTime > 2) this._prepareNext();
      const prep = this._prepared;
      if (!prep || prep.index === this.index) return;
      // 预热甲板必须真的有东西可放
      if (!prep.deck.audio.src) return;

      if (cfg.mode === 'gapless') {
        if (remain <= 0.25) this._startTransition(prep, 0.3, 'gapless');
        return;
      }
      if (cfg.mode === 'smart') {
        if (remain > 3.2) return;
        // 已采样到安静（哪怕刚拖进来）就等贴尾短叠；否则当硬切歌直接叠化
        if (this._tailQuietSince) {
          if (remain <= 0.95) this._startTransition(prep, 0.75, 'smart-quiet');
        } else {
          this._startTransition(prep, Math.max(1.2, Math.min(cfg.sec, remain + 0.15)), 'smart-mix');
        }
        return;
      }
      if (remain <= cfg.sec + 0.2) {
        this._startTransition(prep, Math.min(cfg.sec, Math.max(0.8, remain + 0.15)), 'crossfade');
      }
    }

    /** 尾部能量采样：只看 10s 内的 RMS，低于 1.5% 持续 1.2s 算安静收尾 */
    _sampleTail() {
      if (!this.analyser) return;
      const buf = this._tbuf || (this._tbuf = new Uint8Array(this.analyser.fftSize));
      try {
        this.analyser.getByteTimeDomainData(buf);
      } catch {
        return;
      }
      let sum = 0;
      for (let i = 0; i < buf.length; i++) {
        const v = (buf[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / buf.length);
      if (rms < 0.015) {
        if (!this._tailQuietSince) this._tailQuietSince = performance.now();
      } else {
        this._tailQuietSince = 0;
      }
    }

    _tailIsQuiet(needMs) {
      return !!this._tailQuietSince && performance.now() - this._tailQuietSince > (needMs || 1200);
    }

    /** 下一首会是谁：不改状态，供预热用（真正的切换到过渡开始时才落 index） */
    _peekNextIndex() {
      const n = this.queue.length;
      if (!n) return -1;
      if (this.mode === 'repeat-one') return -1; // 同一首循环不做叠化，交给 ended 重播
      let i = this.index;
      if (this.mode === 'shuffle') {
        if (n === 1) return -1;
        let bag = (this._shuffleBag || []).filter((k) => k !== i && k >= 0 && k < n);
        if (!bag.length) {
          bag = [];
          for (let k = 0; k < n; k++) if (k !== i) bag.push(k);
        }
        const pick = bag.find((k) => !this.queue[k].failed) ?? bag[0];
        return pick;
      }
      i = i + 1;
      if (i >= n) {
        if (this.mode === 'sequential') return -1; // 播完队列：照旧由 ended 收尾
        i = 0;
      }
      return i === this.index ? -1 : i;
    }

    _prepareNext() {
      if (this._prepared || this._prepResolving || this._xfade) return;
      const idx = this._peekNextIndex();
      if (idx < 0) return;
      const track = this.queue[idx];
      if (!track) return;
      if (track.isRemote && !track.url) {
        if (!MU.sources || typeof MU.sources.resolve !== 'function') return;
        this._prepResolving = true;
        const token = this._loadToken;
        Promise.resolve(MU.sources.resolve(track))
          .then(() => {
            this._prepResolving = false;
            if (token !== this._loadToken || this._prepared || this._xfade) return;
            if (track.isRemote && MU.sources.ensureLyrics) MU.sources.ensureLyrics(track);
            if (!track.url) return;
            this._stagePrepared(idx, track);
          })
          .catch(() => {
            this._prepResolving = false;
          });
        return;
      }
      this._stagePrepared(idx, track);
    }

    _stagePrepared(idx, track) {
      // 已有地址的在线曲目也提前把歌词取回来，别等切过去才开始找
      if (track.isRemote && !track.lyricsRaw && !track.lyricFailed && MU.sources && MU.sources.ensureLyrics) {
        MU.sources.ensureLyrics(track);
      }
      const other = this.decks[this.active === 0 ? 1 : 0];
      if (other.audio.src !== track.url) {
        try {
          other.audio.src = track.url;
          other.audio.load();
        } catch {
          return;
        }
      }
      try {
        other.audio.playbackRate = Number((MU.state && MU.state.rate) || 1) || 1;
      } catch {}
      if (other.gain) {
        try {
          other.gain.gain.cancelScheduledValues(this.ctx.currentTime);
          other.gain.gain.setValueAtTime(0, this.ctx.currentTime);
        } catch {
          other.gain.gain.value = 0;
        }
      }
      this._prepared = { index: idx, track, deck: other };
    }

    _abortPrepared() {
      this._prepared = null;
      this._prepResolving = false;
    }

    /** 等功率曲线：淡出 cos，淡入 sin，交叉点总功率恒为 1 */
    _fadeDeck(deck, from, to, sec, shape) {
      if (!deck || !deck.gain || !this.ctx) {
        if (deck && (!this.ctx || !deck.gain)) deck.audio.volume = to;
        return;
      }
      const g = deck.gain.gain;
      const now = this.ctx.currentTime;
      try {
        g.cancelScheduledValues(now);
        g.setValueAtTime(from, now);
        const N = 32;
        const curve = new Float32Array(N);
        for (let i = 0; i < N; i++) {
          const x = i / (N - 1);
          if (shape === 'equal-power') {
            curve[i] = from > to ? Math.cos((x * Math.PI) / 2) : Math.sin((x * Math.PI) / 2);
          } else {
            curve[i] = from + (to - from) * x;
          }
        }
        g.setValueCurveAtTime(curve, now + 0.004, sec);
        g.setValueAtTime(to, now + sec + 0.02);
      } catch {
        try {
          g.cancelScheduledValues(now);
          g.setValueAtTime(from, now);
          g.linearRampToValueAtTime(to, now + sec);
        } catch {
          g.value = to;
        }
      }
    }

    _startTransition(prep, sec, kind) {
      const outDeck = this.decks[this.active];
      const inDeck = prep.deck;
      if (!inDeck || inDeck === outDeck) return;
      const fromTrack = this.current;
      const nextTrack = prep.track;
      const dur = Math.max(0.18, sec);

      this._prepared = null;
      this._tailQuietSince = 0;
      // 切换 active 之前先落好状态：incoming 的 play 事件会在下一拍用新 current 记最近播放
      this.index = prep.index;
      this._loadToken = (this._loadToken || 0) + 1;
      this._srcToken = this._loadToken;
      this._failToken = null;
      this._loadedId = nextTrack.id;
      this.current = nextTrack;
      this._pendingSeek = null;
      // 过渡切歌不走 load()：这里补一次歌词/制作信息拉取，否则下一首歌词要等很久
      if (nextTrack.isRemote && MU.sources && MU.sources.ensureLyrics) MU.sources.ensureLyrics(nextTrack);
      if (this.mode === 'shuffle') {
        this._shuffleBag = (this._shuffleBag || []).filter((k) => k !== prep.index);
      }
      this.saveQueue();
      this.updateMediaSession(nextTrack);
      MU.bus.emit('player:track', nextTrack);
      MU.bus.emit('player:duration', nextTrack.duration || 0);

      // 甲板交换 + 等功率叠化
      this.active = inDeck === this.decks[1] ? 1 : 0;
      this.applyRate();
      try {
        inDeck.audio.currentTime = 0;
      } catch {}
      this._fadeDeck(outDeck, 1, 0, dur, 'equal-power');
      this._fadeDeck(inDeck, 0, 1, dur, 'equal-power');
      const p = inDeck.audio.play();
      if (p && p.catch) p.catch(() => {});

      const outAudio = outDeck.audio;
      const timer = setTimeout(() => {
        try {
          outAudio.pause();
          outAudio.removeAttribute('src');
          // 释放旧解码缓冲，不然双甲板等于常驻两份音频内存
          outAudio.load();
        } catch {}
        if (outDeck.gain && this.ctx) {
          try {
            const g = outDeck.gain.gain;
            g.cancelScheduledValues(this.ctx.currentTime);
            g.setValueAtTime(1, this.ctx.currentTime);
          } catch {}
        }
        if (this._xfade && this._xfade.timer === timer) this._xfade = null;
      }, dur * 1000 + 140);

      this._xfade = { outDeck, inDeck, timer, kind, from: fromTrack, to: nextTrack, sec: dur };
      MU.bus.emit('player:transition', { kind, from: fromTrack, to: nextTrack, sec: dur });
    }

    /** 立刻收掉淡出中的旧甲板（手动切歌 / 暂停 / 清空时） */
    _cancelXfade() {
      const x = this._xfade;
      if (!x) return;
      clearTimeout(x.timer);
      this._xfade = null;
      try {
        x.outDeck.audio.pause();
        x.outDeck.audio.removeAttribute('src');
        x.outDeck.audio.load();
      } catch {}
      if (this.ctx) {
        for (const d of [x.outDeck, x.inDeck]) {
          if (!d.gain) continue;
          try {
            const g = d.gain.gain;
            g.cancelScheduledValues(this.ctx.currentTime);
            g.setValueAtTime(1, this.ctx.currentTime);
          } catch {}
        }
      }
    }

    /* ---------------- equalizer ---------------- */
    eqMode() {
      const k = (MU.state && MU.state.eq) || 'off';
      return EQ_PRESETS[k] ? k : 'off';
    }

    applyEq() {
      const key = this.eqMode();
      const gains = EQ_PRESETS[key].gains;
      if (this.ctx && this.eqNodes.length) {
        const t = this.ctx.currentTime;
        this.eqNodes.forEach((n, i) => {
          try {
            n.gain.setTargetAtTime(gains[i], t, 0.02);
          } catch {
            n.gain.value = gains[i];
          }
        });
      }
      MU.bus.emit('player:eq', { id: key, gains });
      return key;
    }

    setEq(id) {
      const key = EQ_PRESETS[id] ? id : 'off';
      MU.state.eq = key;
      if (MU.store && MU.store.save) MU.store.save();
      return this.applyEq();
    }

    /* ---------------- sleep timer ---------------- */
    /** 睡眠定时：分钟数 / 'end'（播完本曲）/ 0 取消 */
    setSleep(opt) {
      clearTimeout(this._sleepTimer);
      this._sleepTimer = 0;
      this._sleepOnEnd = false;
      this.sleepAt = 0;
      this._sleepOpt = null;
      if (!opt) {
        MU.bus.emit('player:sleep', null);
        MU.island.notify('已取消睡眠定时', 'timer');
        return;
      }
      if (opt === 'end') {
        this._sleepOnEnd = true;
        this._sleepOpt = 'end';
        MU.bus.emit('player:sleep', { end: true });
        MU.island.notify('播完这首自动停止', 'timer');
        return;
      }
      const min = Number(opt) || 0;
      if (min <= 0) return;
      this._sleepOpt = min;
      this.sleepAt = Date.now() + min * 60000;
      this._sleepTimer = setTimeout(() => this._sleepStop(), min * 60000);
      MU.bus.emit('player:sleep', { at: this.sleepAt });
      MU.island.notify(`睡眠定时 ${min} 分钟`, 'timer');
    }

    _sleepStop() {
      this._sleepTimer = 0;
      this.sleepAt = 0;
      this._sleepOnEnd = false;
      this._sleepOpt = null;
      const level = this.muted ? 0 : this.volume;
      if (this.gain && this.ctx) {
        try {
          const t = this.ctx.currentTime;
          const g = this.gain.gain;
          g.cancelScheduledValues(t);
          g.setValueAtTime(level, t);
          g.linearRampToValueAtTime(0, t + 1.4);
        } catch {}
        setTimeout(() => {
          this.pause();
          try {
            const g = this.gain.gain;
            g.cancelScheduledValues(this.ctx.currentTime);
            g.setValueAtTime(level, this.ctx.currentTime);
          } catch {}
        }, 1500);
      } else {
        this.audio.volume = 0;
        setTimeout(() => {
          this.pause();
          this.audio.volume = level;
        }, 200);
      }
      MU.island.notify('睡眠定时到，已暂停', 'timer');
      MU.bus.emit('player:sleep', null);
    }

    /* ---------------- modes ---------------- */
    setMode(mode) {
      this.mode = mode;
      // 换模式就重新洗牌，别拿着上一轮的牌堆继续发
      this._shuffleBag = null;
      MU.store.set('playMode', mode, true);
      MU.bus.emit('player:mode', mode);
    }

    /* 界面渲染歌单时登记「当前这一页是哪批歌」。它只是上下文，不动队列；
       用户切到随机播放时才把队列换成它——否则会拿着上一个页面的队列随机，
       在「我喜欢」里听到一堆没收藏的歌。 */
    setPageContext(list, label) {
      const items = Array.isArray(list) ? list.filter(Boolean) : [];
      this.pageContext = items.length ? { list: items.slice(), label: String(label || '') } : null;
    }

    clearPageContext() {
      this.pageContext = null;
    }

    _shuffleToPage() {
      const ctx = this.pageContext;
      if (!ctx || !ctx.list.length) return false;
      const wrap = (t) => (t && !t.isRemote && t.sourceId && MU.sources ? MU.sources.toTrack(t) : t);
      const list = ctx.list.map(wrap);
      const same =
        this.queue.length === list.length &&
        list.every((t, k) => this.queue[k] && this.queue[k].id === t.id);
      if (same) {
        // 队列本来就是这批歌：只把索引对准当前这首，别重建牌堆
        if (this.current) {
          const at = list.findIndex((t) => t && t.id === this.current.id);
          if (at >= 0) this.index = at;
          this.saveQueue();
        }
        return false;
      }
      const at = this.current ? list.findIndex((t) => t && t.id === this.current.id) : -1;
      this.setQueue(list, at);
      // 什么都没在放的时候按随机：直接来一首，而不是只改个模式
      if (!this.current && list.length) {
        const start = Math.floor(Math.random() * list.length);
        this.index = start;
        this.saveQueue();
        this.load(list[start], true);
      }
      MU.island.notify(`随机播放 · ${ctx.label || list.length + ' 首'}`, 'mode');
      return true;
    }

    cycleMode() {
      const order = ['sequential', 'repeat-all', 'repeat-one', 'shuffle'];
      const i = order.indexOf(this.mode);
      this.setMode(order[(i + 1) % order.length]);
      const label = { sequential: '顺序播放', 'repeat-all': '列表循环', 'repeat-one': '单曲循环', shuffle: '随机播放' }[this.mode];
      // 切到随机时把队列收回到当前歌单；收了就不用再报一次「随机播放」
      if (!(this.mode === 'shuffle' && this._shuffleToPage())) MU.island.notify(label, 'mode');
    }

    handleEnded() {
      // 正常听完的歌不该留「进度」：不然下次点它会从结尾开始，一出声就跳走
      if (this.current && MU.state.positions) MU.state.positions[this.current.id] = 0;
      this._completed = true;
      // 睡眠定时「播完这首」：到这儿停住，不再自动下一首
      if (this._sleepOnEnd) {
        this._sleepOnEnd = false;
        this.playing = false;
        document.body.classList.remove('is-playing');
        this.audio.pause();
        this.seek(0);
        MU.bus.emit('player:playstate', false);
        MU.island.notify('播完这首，已停止', 'timer');
        MU.bus.emit('player:sleep', null);
        return;
      }
      if (this.mode === 'repeat-one') {
        this.seek(0);
        this.play();
        return;
      }
      this.next(true);
    }

    /**
     * 随机播放用「洗一副牌按顺序发」：一轮之内不重复。
     * 老做法是每次从全部曲目里重新抽（有放回抽样），听十几首就会撞。
     */
    _nextShuffleIndex() {
      const n = this.queue.length;
      // 当前这首不进牌堆：手动跳转之后也不会立刻又抽回同一首
      let bag = (this._shuffleBag || []).filter((k) => k !== this.index && k >= 0 && k < n);
      if (!bag.length) {
        bag = [];
        for (let k = 0; k < n; k++) if (k !== this.index) bag.push(k);
        for (let k = bag.length - 1; k > 0; k--) {
          const j = Math.floor(Math.random() * (k + 1));
          const tmp = bag[k];
          bag[k] = bag[j];
          bag[j] = tmp;
        }
      }
      // 优先发没播放失败的，免得整轮随机都在撞播不了的歌
      let pick = bag.findIndex((k) => !this.queue[k].failed);
      if (pick < 0) pick = 0;
      const idx = bag[pick];
      bag.splice(pick, 1);
      this._shuffleBag = bag;
      return idx;
    }

    next(auto) {
      if (!this.queue.length) return;
      let i = this.index;
      if (this.mode === 'shuffle') {
        i = this.queue.length === 1 ? 0 : this._nextShuffleIndex();
      } else {
        i = i + 1;
        if (i >= this.queue.length) {
          if (this.mode === 'sequential' && auto) {
            this._abortPrepared();
            this.playing = false;
            document.body.classList.remove('is-playing');
            MU.bus.emit('player:playstate', false);
            this.pause();
            this.seek(0);
            MU.island.notify('已播放完队列', 'done');
            return;
          }
          i = 0;
        }
      }
      // 手动下一首 / 列表循环到头：如果已经预热好且就是这一首，直接用预热甲板做短过渡，
      // 不再重建 <audio> 从零取流
      const prep = this._prepared;
      if (prep && prep.index === i && prep.deck && prep.deck.audio.src && this.ctx) {
        this._startTransition(prep, 0.28, 'manual');
        return;
      }
      this.index = i;
      this.saveQueue();
      this.load(this.queue[i], true);
    }

    prev() {
      if (!this.queue.length) return;
      const a = this.audio;
      const dur = a.duration || (this.current && this.current.duration) || 0;
      // 听完时点上一首 / 重播：旧代码 currentTime 停在结尾（>4s）→ 只 seek(0) 不播，
      // 界面就卡在「已听完」。这里从头播当前曲目。
      if (a.ended || (dur && a.currentTime >= dur - 1) || (this._completed && this.index >= 0)) {
        this._completed = false;
        this.seek(0);
        this.play(true);
        return;
      }
      // 播超过 4 秒：回到本曲开头（只 seek，不重新取流/不重载）
      if (a.currentTime > 4) {
        this.seek(0);
        return;
      }
      // 已经从头附近：连点第二下才切上一首
      let i = this.index - 1;
      if (i < 0) i = this.queue.length - 1;
      this.index = i;
      this.saveQueue();
      this.load(this.queue[i], true);
    }

    playAt(i) {
      if (i < 0 || i >= this.queue.length) return;
      this.index = i;
      this.saveQueue();
      this.load(this.queue[i], true);
    }

    playTrack(track, contextList) {
      if (contextList && contextList.length) {
        const i = contextList.findIndex((t) => t.id === track.id);
        this.setQueue(contextList, i >= 0 ? i : 0);
      } else {
        this.setQueue([track], 0);
      }
      this.load(track, true);
      this.pushRecent(track);
    }

    /* ---------------- persistence ---------------- */
    persistPosition() {
      if (!this.current) return;
      // 切歌瞬间冒出来的 pause 属于上一首：只记音频里真的装着的那首
      if (this._loadedId && this._loadedId !== this.current.id) return;
      const dur = this.audio.duration || Number(this.current.duration) || 0;
      let pos = this.audio.currentTime || 0;
      // 已经放到结尾：记 0，下次点这首从头开始，而不是停在最后一秒
      if (dur && pos >= dur - 1.5) pos = 0;
      if (!MU.state.positions) MU.state.positions = {};
      MU.state.positions[this.current.id] = pos;
      MU.store.set('lastTrack', this.current.id, true);
      MU.store.save();
    }

    pushRecent(trackOrId) {
      const track = trackOrId && typeof trackOrId === 'object' ? trackOrId : null;
      const id = track ? track.id : trackOrId;
      if (!id) return;
      const prev = MU.state.recent || [];
      if (prev[0] === id) {
        // 暂停/继续会反复触发 play，列表已经在最前面就不必重写；
        // 只有快照还没存过（旧记录）时才补一次
        if (track && track.isRemote && !(MU.state.remoteTracks || {})[id]) {
          MU.library.rememberRemote(track);
          MU.store.save();
        }
        return;
      }
      // 在线歌曲本地库里查不到，得先留一份快照，「最近播放」才不会漏掉它
      if (track) MU.library.rememberRemote(track);
      const list = prev.filter((x) => x !== id);   // 听过又回来：挪到最前，不留两条
      list.unshift(id);
      MU.state.recent = list.slice(0, 200);
      MU.library.pruneRemote();
      MU.store.save();
    }

  }

  MU.Player = Player;
  MU.EQ_PRESETS = EQ_PRESETS;
  MU.EQ_BANDS = EQ_BANDS;
})();
