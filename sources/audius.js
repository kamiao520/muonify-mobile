/*!
 * @name Audius
 * @description 零鉴权的国际曲库（电子 / hip-hop / remix），搜索与取流都走公开 API
 * @version 1.0.0
 * @author Muonify 内置
 */

/* ============================================================
   接口（2026-12 实测，本机直连 1.8 ~ 2.1 秒，比三家慢一个量级）：

     搜索   GET https://api.audius.co/v1/tracks/search?query=&app_name=muonify&limit=20
     取流   GET https://api.audius.co/v1/tracks/{id}/stream?app_name=muonify&no_redirect=true
            → { data: "https://creatornode.audius.co/..." } 签名直链（约 2 小时有效）

   不登录、无 cookie，所以宿主不需要注入 auth。定位是三家音源都取不到流时的第四条腿，
   曲库偏英文 / 电子 / remix，中文歌很少。
   ============================================================ */

const { EVENT_NAMES, request, on, send } = globalThis.lx

const APP_NAME = 'muonify'
const BASE = 'https://api.audius.co/v1'
const UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/120.0.0.0 Mobile Safari/537.36'

function http(url, opts) {
  const o = opts || {}
  return new Promise((resolve, reject) => {
    request(
      url,
      {
        method: o.method || 'GET',
        headers: Object.assign({ 'User-Agent': UA, Accept: 'application/json' }, o.headers || {}),
        timeout: o.timeout || 15000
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

/** 响应体可能是已解析的对象，也可能是 raw 字符串（个别代理会把 JSON 当文本塞回来） */
function bodyOf(resp) {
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

function num(v) {
  const n = Number(v)
  return isFinite(n) && n > 0 ? n : 0
}

function idOf(info) {
  const mi = (info && info.musicInfo) || info || {}
  const id = mi.id != null ? mi.id : mi.raw && mi.raw.id
  if (id == null || id === '') throw new Error('缺少歌曲 id')
  return String(id)
}

function coverOf(t) {
  const art = (t && t.artwork) || {}
  return (
    art['480x480'] ||
    art['1000x1000'] ||
    art['150x150'] ||
    (typeof t.artwork === 'string' ? t.artwork : '') ||
    ''
  )
}

/* 原始对象只留取流 / 封面用得到的字段，避免把一整条含评论的 JSON 存进曲目快照 */
function slim(t) {
  return {
    id: String(t.id),
    title: t.title || '',
    duration: num(t.duration),
    user: t.user ? { name: t.user.name || '', handle: t.user.handle || '' } : null,
    artwork: t.artwork || null
  }
}

function toSong(t) {
  const user = t.user || {}
  return {
    id: String(t.id),
    title: t.title || '未知曲目',
    artist: user.name || user.handle || 'Audius',
    album: t.genre || '',
    duration: Math.round(num(t.duration)),
    cover: coverOf(t),
    language: '',
    raw: slim(t)
  }
}

/* ---------------- 搜索 ---------------- */

async function search(info) {
  const keyword = String((info && info.keyword) || '').trim()
  if (!keyword) return []
  const limit = Math.min(30, num(info.limit) || 20)
  const url =
    BASE + '/tracks/search?query=' + encodeURIComponent(keyword) +
    '&app_name=' + APP_NAME + '&limit=' + limit
  const resp = await http(url)
  const body = bodyOf(resp)
  const list = Array.isArray(body.data) ? body.data : []
  return list
    .filter((t) => t && t.id && t.is_streamable !== false && t.is_delete !== true)
    .map(toSong)
}

/* ---------------- 取流 ---------------- */

async function musicUrl(info) {
  const id = idOf(info)
  const url =
    BASE + '/tracks/' + encodeURIComponent(id) + '/stream?app_name=' + APP_NAME +
    '&no_redirect=true'
  const resp = await http(url)
  const body = bodyOf(resp)
  let real = typeof body.data === 'string' ? body.data : (body.data && body.data.url) || ''
  if (!real) real = typeof body === 'string' && /^https?:/i.test(body) ? body : ''
  if (!/^https?:/i.test(real)) throw new Error('Audius 没有返回可播放的地址')
  return { url: real, referer: 'https://audius.co/' }
}

/* ---------------- 歌词 / 封面 ---------------- */

async function lyric() {
  // Audius 没有歌词接口，宿主会接着走 LRCLIB
  return { lyric: '' }
}

async function pic(info) {
  const mi = (info && info.musicInfo) || {}
  const raw = (mi.raw && mi.raw.artwork) || mi.artwork
  const url = raw ? coverOf({ artwork: raw }) : String(mi.cover || '')
  if (!url) throw new Error('这首歌没有封面')
  return url
}

/* ---------------- 首页推荐（公开 API） ---------------- */

function toPlaylist(p) {
  return {
    id: String(p.id),
    name: p.playlist_name || '热门歌单',
    cover: coverOf(p),
    intro: (p.user && (p.user.name || p.user.handle)) || '',
    count: num(p.track_count),
    playCount: num(p.total_play_count || p.play_count),
    kind: 'audiusPlaylist',
    listId: String(p.id)
  }
}

async function discovery() {
  const out = { ok: true, sourceId: 'audius', sourceName: 'Audius', sections: [] }
  const [rTracks, rLists] = await Promise.allSettled([
    http(BASE + '/tracks/trending?app_name=' + APP_NAME + '&limit=12'),
    http(BASE + '/playlists/trending?app_name=' + APP_NAME + '&limit=6')
  ])
  const tracks =
    rTracks.status === 'fulfilled'
      ? ((bodyOf(rTracks.value).data || [])
          .filter((t) => t && t.id && t.is_streamable !== false && t.is_delete !== true)
          .map(toSong))
      : []
  const lists =
    rLists.status === 'fulfilled'
      ? (bodyOf(rLists.value).data || []).filter((p) => p && p.id).slice(0, 6).map(toPlaylist)
      : []

  if (tracks.length) out.sections.push({ id: 'trending', title: '趋势曲目', hint: 'Audius Trending', kind: 'tracks', items: tracks })
  if (lists.length) out.sections.push({ id: 'playlists', title: '热门歌单', kind: 'cards', items: lists })
  if (!out.sections.length) return { ok: false, error: 'Audius 暂时没有取到推荐内容' }

  if (tracks.length) out.picks = { title: '趋势曲目', hint: 'Audius Trending', list: tracks }
  if (lists.length) out.recommends = lists
  return out
}

async function playlistTracks(info) {
  const id = String((info && info.id) || '').trim()
  if (!id) throw new Error('缺少歌单 id')
  const resp = await http(BASE + '/playlists/' + encodeURIComponent(id) + '/tracks?app_name=' + APP_NAME + '&limit=50')
  const body = bodyOf(resp)
  return (body.data || [])
    .filter((t) => t && t.id && t.is_streamable !== false && t.is_delete !== true)
    .map(toSong)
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
      return { loggedIn: false }
    case 'loginStatus':
      return { supported: false, loggedIn: false }
    case 'playlists':
      return []
    case 'discovery':
      return discovery()
    case 'playlistTracks':
      return playlistTracks(info)
    case 'liked':
      return info && info.idsOnly ? { ids: [] } : []
    default:
      throw new Error('这个音源不支持：' + action)
  }
})

send(EVENT_NAMES.inited, {
  status: true,
  openDevTools: false,
  sources: {
    audius: {
      name: 'Audius',
      type: 'music',
      actions: [EVENT_NAMES.request],
      qualitys: ['128k']
    }
  }
})
