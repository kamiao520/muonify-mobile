/*!
 * @name 网易云音乐
 * @description 搜索 / 取流 / 歌词 / 扫码登录（全部走公开 web 接口，不依赖 eapi 加密）
 * @version 1.0.0
 * @author Muonify 内置
 */

/* ============================================================
   这是标准的 LX 自定义源脚本格式：
     globalThis.lx 提供 EVENT_NAMES / request / on / send / utils
     脚本用 on(EVENT_NAMES.request, fn) 注册处理器，
     再用 send(EVENT_NAMES.inited, { sources }) 声明自己是谁、支持什么。

   除了 LX 规定的 musicUrl / lyric / pic 三个 action，这里多实现了一组
   Muonify 自己的 action（musicSearch / account / loginStart / loginPoll…），
   因为「点歌」这件事必须有搜索，而 LX 的搜索是宿主内置的、不走自定义源。
   Muonify 是把搜索也交给音源，所以自定义源天然多这几个口子。
   ============================================================ */

const { EVENT_NAMES, request, on, send, utils } = globalThis.lx

const UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/120.0.0.0 Mobile Safari/537.36'

const BASE_HEADERS = {
  'User-Agent': UA,
  Referer: 'https://music.163.com/',
  // os=pc 之外的标记会影响返回体结构，用 web 的默认身份最稳
  Cookie: 'os=android; appver=8.9.70; osver=13; channel=netease;'
}

function http(url, opts) {
  const o = opts || {}
  return new Promise((resolve, reject) => {
    request(
      url,
      {
        method: o.method || 'GET',
        headers: Object.assign({}, BASE_HEADERS, o.headers || {}),
        timeout: o.timeout || 15000,
        ...(o.body ? { body: o.body } : {})
      },
      (err, resp) => {
        if (err) return reject(err)
        if (!resp) return reject(new Error('没有收到响应'))
        if (resp.statusCode >= 400) return reject(new Error('HTTP ' + resp.statusCode))
        resolve(resp)
      }
    )
  })
}

/* ---------------- weapi（AES-CBC 两层 + RSA） ---------------- */

const PRESET_KEY = '0CoJUm6Qyw8W8jud'
const IV = '0102030405060708'
const RSA_N =
  '00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7'
const RSA_E = BigInt(0x10001)
const RSA_MOD = BigInt('0x' + RSA_N)

function aesB64(text, key) {
  const out = utils.crypto.aesEncrypt(Buffer.from(String(text), 'utf8'), 'aes-128-cbc', key, IV)
  return Buffer.from(out).toString('base64')
}

function modPow(base, exp, mod) {
  let r = BigInt(1)
  let b = base % mod
  let e = exp
  while (e > BigInt(0)) {
    if (e & BigInt(1)) r = (r * b) % mod
    b = (b * b) % mod
    e >>= BigInt(1)
  }
  return r
}

function rsaEnc(secKey) {
  const rev = Buffer.from(secKey.split('').reverse().join(''), 'utf8')
  let hex = ''
  for (let i = 0; i < rev.length; i++) hex += rev[i].toString(16).padStart(2, '0')
  const c = modPow(BigInt('0x' + hex), RSA_E, RSA_MOD)
  return c.toString(16).padStart(256, '0')
}

function weapiBody(obj) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  let sec = ''
  for (let i = 0; i < 16; i++) sec += chars[Math.floor(Math.random() * chars.length)]
  const text = JSON.stringify(obj || {})
  const params = aesB64(aesB64(text, PRESET_KEY), sec)
  return 'params=' + encodeURIComponent(params) + '&encSecKey=' + rsaEnc(sec)
}

function bodyJson(resp) {
  const b = resp && resp.body
  if (b && typeof b === 'object') return b
  if (typeof b === 'string' && b.trim()) {
    try {
      return JSON.parse(b)
    } catch (e) {
      return {}
    }
  }
  return {}
}

async function weapiPost(path, data) {
  const resp = await http('https://music.163.com' + path + '?csrf_token=', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: weapiBody(data)
  })
  return bodyJson(resp)
}

/** 平台 id 有时在 raw.id，有时直接是字符串 */
function idOf(info) {
  const mi = (info && info.musicInfo) || info || {}
  const id = mi.id != null ? mi.id : mi.songmid != null ? mi.songmid : mi.songId
  if (id == null || id === '') throw new Error('缺少歌曲 id')
  return String(id)
}

function num(v) {
  const n = Number(v)
  return isFinite(n) && n > 0 ? n : 0
}

/** 批量取歌曲详情。搜索接口只给 picId 不给 picUrl，封面得靠这个接口补 */
async function details(ids) {
  const map = {}
  if (!ids || !ids.length) return map
  try {
    const url =
      'https://music.163.com/api/song/detail?ids=' +
      encodeURIComponent('[' + ids.join(',') + ']')
    const resp = await http(url)
    const songs = (resp.body && resp.body.songs) || []
    songs.forEach((s) => {
      if (s && s.id != null) map[String(s.id)] = s
    })
  } catch (e) {
    // 详情失败不影响搜索本身
  }
  return map
}

/* ---------------- 搜索 ---------------- */

async function search(info) {
  const keyword = String((info && info.keyword) || '').trim()
  if (!keyword) return []
  const page = Math.max(1, num(info.page) || 1)
  const limit = Math.min(60, num(info.limit) || 30)
  const offset = (page - 1) * limit

  const url =
    'https://music.163.com/api/search/get/web?csrf_token=&type=1&total=true' +
    '&s=' + encodeURIComponent(keyword) +
    '&offset=' + offset + '&limit=' + limit

  const resp = await http(url)
  const body = resp.body || {}
  const songs = (body.result && body.result.songs) || []
  if (!songs.length) return []

  // 一页 30 首只多打一次请求，把封面补齐；否则列表上全是灰块
  const extra = await details(songs.map((s) => s.id))

  return songs.map((s) => {
    const artists = Array.isArray(s.artists) ? s.artists.map((a) => a && a.name).filter(Boolean) : []
    const album = s.album || {}
    const d = extra[String(s.id)] || {}
    const cover =
      album.picUrl || (d.album && d.album.picUrl) || (s.album && s.album.picUrl) || ''
    return {
      id: String(s.id),
      title: s.name || '未知曲目',
      artist: artists.join('/') || '未知歌手',
      album: album.name || (d.al && d.al.name) || '',
      // 接口给毫秒，app 里统一用秒
      duration: Math.round(num(s.duration || d.dt) / 1000),
      cover: cover,
      language: '',
      // fee=1 表示 VIP，8 表示免费；先带上，取流时再判
      fee: s.fee,
      raw: Object.assign({}, s, { album: Object.assign({}, album, { picUrl: cover }) })
    }
  })
}

/* ---------------- 取流 ---------------- */

async function musicUrl(info) {
  const id = idOf(info)
  const outer = 'https://music.163.com/song/media/outer/url?id=' + id + '.mp3'
  const mi = (info && info.musicInfo) || {}
  // 接口给的时长是毫秒
  const expectSec = Math.round(num(mi.duration || (mi.raw && mi.raw.duration)) / 1000)
  const fee = Number(mi.fee != null ? mi.fee : mi.raw && mi.raw.fee)

  /* 免费曲（fee=0/8）直接把地址交出去：这条路 99% 能放，省掉一次 HEAD 往返，
     实测能少等 1.6 秒。VIP 曲（fee=1）才需要探一次，因为它可能只给 45 秒片段。 */
  if (fee === 0 || fee === 8) return outer

  // 版权限制的歌，这个地址会 302 到一张 HTML 下载页。
  // 用 HEAD 跟随重定向判一下类型：是音频才放行，否则给个说得清的错误。
  let type = ''
  let size = 0
  try {
    const head = await http(outer, { method: 'HEAD', timeout: 12000 })
    const h = head.headers || {}
    type = String(h['content-type'] || '')
    size = num(h['content-length'])
  } catch (e) {
    // HEAD 被拒就退回「直接交给播放器」，宁可让它自己失败也别说错话
    return outer
  }
  if (type && !/audio|octet-stream|mpeg|mp4/i.test(type)) {
    throw new Error('这首没有版权或需要会员，换一首试试')
  }

  /* VIP 歌只给 45 秒试听片段，但接口一律回 200 audio/mpeg，
     光看类型分不出来。128kbps 约 16000 字节/秒，用体积反推真实时长：
     明显短于标称时长就是试听片段，得跟用户说清楚，别让人以为放的是整首。 */
  if (size > 0 && expectSec > 20) {
    const realSec = Math.round(size / 16000)
    if (realSec < expectSec * 0.85) {
      return {
        url: outer,
        trial: true,
        duration: realSec,
        expectDuration: expectSec,
        contentLength: size,
        mimeType: type || 'audio/mpeg'
      }
    }
  }
  // 探过一次 HEAD 的：把体积和类型带给宿主，播放器不用再探
  if (size > 0 || type) {
    return { url: outer, contentLength: size || undefined, mimeType: type || undefined }
  }
  return outer
}

/* ---------------- 歌词 ---------------- */

async function lyric(info) {
  const id = idOf(info)
  const url =
    'https://music.163.com/api/song/lyric?id=' + id +
    '&lv=-1&kv=-1&tv=-1&yv=-1&ytv=-1&yrv=-1'
  const resp = await http(url)
  const body = resp.body || {}
  const lrc = (body.lrc && body.lrc.lyric) || ''
  const tlyric = (body.tlyric && body.tlyric.lyric) || ''
  const yrc = (body.yrc && body.yrc.lyric) || ''
  return {
    lyric: lrc,
    tlyric: tlyric,
    // 逐字歌词：网易云的 yrc（形如 [起,时长](起,时长,0)字），app 侧暂按普通 LRC 处理
    lxlyric: yrc
  }
}

/* ---------------- 封面 ---------------- */

async function pic(info) {
  const mi = (info && info.musicInfo) || {}
  const raw = (mi.raw && mi.raw.album) || mi.raw || {}
  let url = (raw.picUrl || raw.img1v1Url || mi.cover || '').toString()
  if (!url) {
    // 列表里没带封面（老数据 / 别的入口进来的），按 id 补一次
    const id = mi.id != null ? mi.id : mi.raw && mi.raw.id
    if (id != null) {
      const map = await details([String(id)])
      const d = map[String(id)] || {}
      url = (d.album && d.album.picUrl) || (d.al && d.al.picUrl) || ''
    }
  }
  if (!url) throw new Error('这首歌没有封面')
  return url
}

/* ---------------- 账号 ---------------- */

async function account() {
  const resp = await http('https://music.163.com/api/nuser/account/get')
  const body = resp.body || {}
  if (!body.profile) return { loggedIn: false }
  const p = body.profile
  return {
    loggedIn: true,
    nickname: p.nickname || '',
    avatar: String(p.avatarUrl || '').replace(/^http:\/\//, 'https://'),
    vip: !!p.vipType,
    isVip: !!p.vipType,
    vipType: p.vipType || 0,
    userId: p.userId ? String(p.userId) : ''
  }
}

/* ---------------- 扫码登录 ---------------- */

async function loginStart() {
  const resp = await http('https://music.163.com/api/login/qrcode/unikey?type=1')
  const body = resp.body || {}
  if (!body.unikey) throw new Error(body.message || '没有拿到二维码 key')
  return {
    // 只回「二维码里要装什么内容」，画图交给宿主（手机端有纯 JS 编码器）
    text: 'https://music.163.com/login?codekey=' + body.unikey,
    key: body.unikey,
    hint: '用网易云音乐 App 扫一扫'
  }
}

async function loginPoll(info) {
  const key = (info && info.key) || ''
  if (!key) return { ok: false, state: 'error', error: '缺少 key' }

  const resp = await http(
    'https://music.163.com/api/login/qrcode/client/login?key=' + encodeURIComponent(key) + '&type=1'
  )
  const body = resp.body || {}
  const code = Number(body.code)

  // 800 过期 / 801 等待扫码 / 802 已扫待确认 / 803 成功
  if (code === 800) return { ok: true, state: 'expired' }
  if (code === 801) return { ok: true, state: 'pending' }
  if (code === 802) return { ok: true, state: 'scanned' }
  if (code === 803) {
    // 登录成功后平台会把 MUSIC_U 写进 Set-Cookie，原生 CookieStore 已经存下了
    let acc = null
    try { acc = await account() } catch (e) { acc = null }
    if (!acc || !acc.loggedIn) {
      return { ok: false, state: 'error', error: '扫码成功但没拿到登录态，重试一次' }
    }
    return { ok: true, state: 'done', account: acc }
  }
  return { ok: true, state: 'pending', note: body.message || code }
}

async function loginStatus() {
  try {
    const acc = await account()
    if (acc && acc.loggedIn) {
      return {
        supported: true,
        loggedIn: true,
        nickname: acc.nickname,
        avatar: acc.avatar,
        vip: acc.vip
      }
    }
  } catch (e) {}
  return { supported: true, loggedIn: false }
}

async function logout() {
  guessCache.day = ''
  guessCache.val = null
  // 让宿主把 Cookie 清掉即可（音源沙箱本身不持有登录态）
  return { ok: true, clearCookies: true }
}

/* ---------------- 账号歌单 / 我喜欢 / 同步喜欢 ---------------- */

/** 登录账号的 uid：web 登录态在原生 Cookie 里，weapi 也需要这个 id 查歌单 */
async function neUserId() {
  const resp = await http('https://music.163.com/api/nuser/account/get')
  const body = resp.body || {}
  return body.profile && body.profile.userId ? String(body.profile.userId) : ''
}

/** 账号歌单（含「我喜欢的音乐」specialType=5） */
async function neUserPlaylists() {
  const uid = await neUserId()
  if (!uid) throw new Error('请先在音源面板登录网易云音乐')
  const b = await weapiPost('/weapi/user/playlist', { uid: Number(uid), offset: 0, limit: 100, includeVideo: true })
  const raw = Array.isArray(b.playlist) ? b.playlist : []
  return raw
    .filter((p) => p && (p.id || p.specialType === 5))
    .map((p) => ({
      id: String(p.id || 0),
      name: p.name || '歌单',
      cover: p.coverImgUrl || (p.coverImgUrl === '' ? '' : ''),
      count: num(p.trackCount),
      playCount: num(p.playCount),
      isFav: p.specialType === 5 || /我喜欢/.test(p.name || '')
    }))
}

async function neFavPlaylist() {
  const list = await neUserPlaylists()
  return list.find((p) => p.isFav) || null
}

async function playlists() {
  const list = await neUserPlaylists()
  return list.map((p) => Object.assign({}, p, { sourceId: 'netease', sourceName: '网易云音乐', kind: 'playlist' }))
}

async function liked(info) {
  const fav = await neFavPlaylist()
  if (!fav || !fav.id) throw new Error('网易云账号里没有「我喜欢的音乐」歌单')
  const b = await weapiPost('/weapi/v6/playlist/detail', { id: Number(fav.id), n: 1000, s: 8 })
  const pl = b.playlist || {}
  const trackIds = ((pl.trackIds || []).map((x) => String((x && x.id) || '')).filter(Boolean))
  const tracks = (pl.tracks || []).map(neTrack).filter((t) => t && t.id)
  if (info && info.idsOnly) return { ids: trackIds }
  const page = Math.max(1, num(info && info.page) || 1)
  const limit = 100
  const slice = tracks.slice((page - 1) * limit, page * limit)
  return {
    list: slice,
    total: tracks.length || trackIds.length,
    hasMore: page * limit < tracks.length
  }
}

async function like(info) {
  const rawId = String((info && info.id) || '').trim()
  if (!rawId) throw new Error('缺少歌曲 id')
  const id = rawId.replace(/^src:[^:]*:/, '')
  const fav = await neFavPlaylist()
  if (!fav || !fav.id) throw new Error('找不到网易云「我喜欢的音乐」歌单')
  const want = !!(info && info.liked)
  const b = await weapiPost('/weapi/playlist/manipulate/tracks', {
    op: want ? 'add' : 'del',
    pid: Number(fav.id),
    trackIds: JSON.stringify([/^\d+$/.test(id) ? Number(id) : id]),
    imme: 'true'
  })
  const code = Number(b.code || 0)
  if (b.error && code !== 200) throw new Error(b.message || b.error || '网易云同步喜欢失败')
  if (code && code !== 200) throw new Error(b.message || b.msg || '网易云同步喜欢失败')
  return { ok: true, liked: want }
}

/* ---------------- 首页推荐 / 歌单曲目（weapi） ---------------- */

function neTrack(s) {
  const ar = Array.isArray(s.ar)
    ? s.ar.map((a) => a && a.name).filter(Boolean)
    : Array.isArray(s.artists)
      ? s.artists.map((a) => a && a.name).filter(Boolean)
      : []
  const al = s.al || s.album || {}
  const pic = al.picUrl || (s.album && s.album.picUrl) || ''
  return {
    id: String(s.id),
    title: s.name || '未知曲目',
    artist: ar.join('/') || '未知歌手',
    album: al.name || '',
    duration: Math.round(num(s.dt || s.duration) / 1000),
    cover: pic,
    language: '',
    fee: s.fee,
    raw: Object.assign({}, s, { album: Object.assign({}, al, { picUrl: pic }) })
  }
}

function within(p, ms, fallback) {
  return new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(fallback);
    }, ms);
    Promise.resolve(p).then(
      (v) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(v);
      },
      () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(fallback);
      }
    );
  });
}

/* ---------------- 猜你喜欢（网易云原生 = 心动模式） ----------------
   POST /weapi/playmode/intelligence/list：songId=起点歌曲、playlistId=歌单（我喜欢的音乐）、
   startMusicId=起点、count=要几首、type=fromPlayOne。返回 data[] 每项带 songInfo。
   登录后才有；按本地日期缓存，失败返回 null（前端回落到日期轮换兜底）。 */
const guessCache = { day: '', val: null }
function localDayKey() {
  const d = new Date()
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate()
}
async function guessLike() {
  try {
    const fav = await neFavPlaylist()
    if (!fav || !fav.id) return null
    if (guessCache.day === localDayKey() + ':' + fav.id && guessCache.val) return guessCache.val
    const d = await weapiPost('/weapi/v6/playlist/detail', { id: Number(fav.id), n: 1, s: 8 })
    const tracks = (d.playlist && d.playlist.tracks) || []
    const starts = tracks.map((t) => t && t.id).filter(Boolean).slice(0, 4)
    if (!starts.length) return null
    const seen = new Map()
    const collect = (res) => {
      const raw = Array.isArray(res && res.data) ? res.data : []
      for (const x of raw) {
        const t = neTrack((x && (x.songInfo || x.song)) || x || {})
        if (t && t.id && !seen.has(t.id)) seen.set(t.id, t)
      }
    }
    const ask = (startId) =>
      weapiPost('/weapi/playmode/intelligence/list', {
        songId: Number(startId),
        type: 'fromPlayOne',
        playlistId: Number(fav.id),
        startMusicId: Number(startId),
        count: 30
      })
    collect(await ask(starts[0]))
    // count=30 若只回个位数，就换「我喜欢」里其它起点歌补拉合并去重（最多 4 个起点）
    for (let k = 1; k < starts.length && seen.size < 24; k++) {
      try {
        collect(await ask(starts[k]))
      } catch (e) {}
    }
    const list = Array.from(seen.values()).slice(0, 30)
    if (!list.length) return null
    guessCache.day = localDayKey() + ':' + fav.id
    guessCache.val = { title: '猜你喜欢', items: list }
    return guessCache.val
  } catch (e) {
    return null
  }
}

/** 搜索页热搜榜（网易云只给词，没有一句话简介） */
async function hotList() {
  try {
    const b = await weapiPost('/weapi/search/hot', { type: 1111 })
    return (((b.result || {}).hots || [])
      .map((h) => ({ keyword: String((h && (h.first || h.keyword)) || '').trim(), reason: '' }))
      .filter((x) => x.keyword)
      .slice(0, 12))
  } catch (e) {
    return []
  }
}

async function discovery() {
  const out = { ok: true, sourceId: 'netease', sourceName: '网易云音乐', sections: [] }
  const [vDaily, vRec, vTop, guess] = await Promise.all([
    within(weapiPost('/weapi/v3/discovery/recommend/songs', { limit: 30 }), 7000, {}),
    within(weapiPost('/weapi/personalized/playlist', { limit: 6, total: true, n: 1000 }), 7000, {}),
    within(weapiPost('/weapi/toplist', {}), 7000, {}),
    within(guessLike(), 7000, null)
  ])

  const daily = ((vDaily.data && vDaily.data.dailySongs) || []).map(neTrack).filter((t) => t.id)
  const recs = ((vRec.result || [])
          .map((p) => ({
            id: String(p.id || p.resourceId || ''),
            name: p.name || '推荐歌单',
            cover: p.picUrl || p.coverImgUrl || '',
            intro: p.copywriter || (p.trackCount ? p.trackCount + ' 首' : ''),
            count: num(p.trackCount),
            playCount: num(p.playCount),
            kind: 'playlist',
            listId: String(p.id || p.resourceId || '')
          }))
          .filter((p) => p.id && p.id !== 'undefined'))
  const tops = (vTop.list || []).slice(0, 6).map((p) => ({
    id: String(p.id),
    name: p.name || '榜单',
    cover: p.coverImgUrl || '',
    intro: p.updateFrequency || '榜单',
    count: num(p.trackCount),
    kind: 'playlist',
    listId: String(p.id)
  }))
  if (daily.length) out.sections.push({ id: 'daily', title: '每日推荐', hint: '根据你的口味', kind: 'tracks', items: daily })
  if (recs.length) out.sections.push({ id: 'recommends', title: '推荐歌单', kind: 'cards', items: recs })
  if (tops.length) out.sections.push({ id: 'ranks', title: '排行榜', kind: 'cards', items: tops })
  if (guess && guess.items && guess.items.length) out.guess = guess
  if (!out.sections.length) return { ok: false, error: '网易云暂时没有取到首页推荐' }

  // 旧字段兼容桌面旧版渲染
  if (daily.length) out.daily = daily
  if (recs.length) out.recommends = recs
  if (tops.length) out.ranks = tops.map((p) => Object.assign({}, p, { kind: 'playlist' }))
  return out
}

async function playlistTracks(info) {
  const id = String((info && info.id) || '').trim()
  if (!id) throw new Error('缺少歌单 id')
  const b = await weapiPost('/weapi/v6/playlist/detail', { id: /^\d+$/.test(id) ? Number(id) : id, n: 1000, s: 8 })
  const pl = b.playlist || {}
  const tracks = pl.tracks || []
  return tracks.map(neTrack).filter((t) => t.id)
}

/* ---------------- 分发 ---------------- */

on(EVENT_NAMES.request, (payload) => {
  const { action, info } = payload || {}
  switch (action) {
    case 'musicSearch':
      return search(info)
    case 'musicUrl':
      return musicUrl(info)
    case 'lyric':
      return lyric(info)
    case 'pic':
      return pic(info)
    case 'account':
      return account()
    case 'loginStatus':
      return loginStatus()
    case 'loginStart':
      return loginStart(info)
    case 'loginPoll':
      return loginPoll(info)
    case 'loginCancel':
      return { ok: true }
    case 'logout':
      return logout()
    case 'playlists':
      return playlists()
    case 'liked':
      return liked(info)
    case 'like':
      return like(info)
    case 'discovery':
      return discovery()
    case 'hot':
      return hotList()
    case 'playlistTracks':
      return playlistTracks(info)
    default:
      throw new Error('不支持的 action：' + action)
  }
})

send(EVENT_NAMES.inited, {
  status: true,
  openDevTools: false,
  sources: {
    netease: {
      name: '网易云音乐',
      type: 'music',
      actions: [EVENT_NAMES.request],
      qualitys: ['128k']
    }
  }
})
