/* ============================================================
   store.js — persistent settings + app state
   Electron: userData/muonium-state.json | Web: localStorage
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const DEFAULTS = {
    folders: [],            // [{ id, path, name, count }]
    // 新装默认浅色（首次欢迎卡里也是浅色选中；老用户存过什么就是什么）
    theme: 'light',
    // 底栏材质：glass = 液态玻璃（默认），frost = 磨砂（第二主题）
    dockTheme: 'glass',
    accentMode: 'cover',    // cover | fixed
    fixedAccent: '#f4f4f5',
    lyricStyle: 'classic',
    // 歌词页姿态：landscape=强制横屏（默认，手机上就是横屏全屏）
    //             portrait=强制竖屏 / auto=跟着手机转
    lyrOrient: 'landscape',
    // 纯音乐歌词页：显示歌词约 5 秒后自动进入四轨节奏画面
    rhythmAuto: true,
    // 液态玻璃边缘折射：null = 自动（按机型判断），true/false = 用户显式选的
    // 折射是每帧三次位移采样，低端机会掉帧，所以默认跟随硬件能力
    glassRefract: null,
    // 歌词页背景：cover=跟着封面糊一层；file=本地图片/视频；we=壁纸引擎的视频壁纸
    lyricBg: { mode: 'cover', path: null },
    // 首页背景：同样的三种来源，只在首页显示
    homeBg: { mode: 'cover', path: null },
    // 背景适配（第十二轮）：smart=智能（横屏里的竖图完整显示）/ cover=永远铺满 / contain=永远完整
    bgFit: 'smart',
    // 听歌记录（第十二轮）：listen-stats.js 的累计数据 —— { version, total, daily, tracks }
    listenStats: null,
    // 设置页收纳：记住上次展开的分组 key（默认展开「播放」）
    settingsOpen: ['play'],
    volume: 0.8,
    muted: false,
    playMode: 'sequential', // sequential | repeat-one | shuffle
    liked: [],              // track ids (local + src:)
    recent: [],             // track ids (most recent first)
    remoteTracks: {},       // id -> 在线曲目精简快照（本地库里没有这些歌）
    positions: {},          // trackId -> seconds
    lastTrack: null,
    queue: [],
    queueIndex: -1,
    reduceMotion: false,
    lyricOffset: 0,
    showTranslation: true,
    // 当前音源：'' = 全部已安装音源一起搜；否则只搜这一个（音源面板里切换）
    sourceActive: '',
    // 每个音源记住自己选的音质档位：{ kugou: '320', netease: 'exhigh' }
    qualityBySource: {},
    // 当前音源取不到流时，是否自动去其它音源找同一首（标题 + 歌手 + 时长匹配）
    autoSwap: true,
    // 播放速度（1 = 原速，保持音高）
    rate: 1,
    // 上次清缓存的时刻（设置页显示「上次清理：x 前」）
    cacheClearedAt: 0,
    // 首次欢迎卡（主题颜色 + 歌词页方向）是否看过；跳过 / 点 × 也算看过
    welcomeSeen: false,
    // 上次看过的更新公告版本（versionName，如 1.1.0）；首版 1.0.0 没有公告
    whatsNewSeen: '',
    // 桌面悬浮窗：位置和尺寸记在这里，下次打开原样恢复
    // bg = 卡片背景的不透明度（可以调到 0，只剩文字浮在桌面上）
    // opacity = 整个窗口的不透明度（连文字一起淡）
    mini: { on: false, w: 340, x: null, y: null, alwaysOnTop: true, opacity: 0.96, bg: 1, lyrics: false },
  };

  const state = Object.assign({}, DEFAULTS);
  let saveTimer = 0;
  let ready = false;

  const api = window.muonium;

  async function load() {
    let raw = null;
    if (api && api.loadState) {
      try {
        raw = await api.loadState();
      } catch {
        raw = null;
      }
    }
    if (!raw) {
      try {
        const s = localStorage.getItem('muonium-state');
        if (s) raw = JSON.parse(s);
      } catch {
        raw = null;
      }
    }
    if (raw && typeof raw === 'object') {
      for (const k in DEFAULTS) {
        if (raw[k] !== undefined) state[k] = raw[k];
      }
    }
    ready = true;
    return state;
  }

  function saveNow() {
    if (!ready) return;
    const data = {};
    for (const k in DEFAULTS) data[k] = state[k];
    if (api && api.saveState) {
      api.saveState(data).catch(() => {});
    } else {
      try {
        localStorage.setItem('muonium-state', JSON.stringify(data));
      } catch {}
    }
  }

  function saveNowSync() {
    if (!ready) return;
    const data = {};
    for (const k in DEFAULTS) data[k] = state[k];
    /* 关窗时渲染进程马上就要销毁，invoke 的异步回包很可能来不及送达，
       所以走同步通道把最后一份状态写下去。 */
    if (api && api.saveStateSync) {
      try {
        api.saveStateSync(data);
        return;
      } catch {}
    }
    saveNow();
  }

  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 400);
  };

  function set(key, value, silent) {
    state[key] = value;
    save();
    if (!silent) MU.bus.emit('state', { key, value });
  }

  function get(key) {
    return state[key];
  }

  window.addEventListener('beforeunload', () => {
    /* 顺序不能反：先把当前位置写进 state，再同步落盘。
       反过来的话写下去的还是上一次 play/pause 时的旧位置。 */
    try {
      if (MU.player && typeof MU.player.persistPosition === 'function') MU.player.persistPosition();
    } catch {}
    saveNowSync();
  });

  MU.state = state;
  MU.store = { load, save, saveNow, saveNowSync, set, get, DEFAULTS };
})();
