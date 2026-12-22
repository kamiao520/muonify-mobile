/*!
 * @name Spotify
 * @description 浏览器授权登录；搜索 / 歌单 / 喜欢走 Web API，播放走原生 librespot 解密通道
 * @version 1.0.0
 * @author Muonify 内置
 */

/* ============================================================
   登录不在这里做：token 由原生 SpotifyAuth 插件（Authorization Code + PKCE）
   维护，宿主每次 call 前把 access token 注入 info.auth.token。
   本脚本只负责把 Web API 的曲目 / 歌单 / 喜欢映射成 app 认识的形状。

   播放不走脚本：Spotify 音频是 AES 加密的 Ogg Vorbis，脚本拿不到直链。
   宿主 url() 对 spotify 直接调原生 SpotifyStream（librespot-java 解密，
   本地媒体服务 /sp 吐字节），这里只留一个防误调的报错。
   ============================================================ */

const { EVENT_NAMES, request, on, send } = globalThis.lx

const API = 'https://api.spotify.com'
const UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/120.0.0.0 Mobile Safari/537.36'

function num(v) {
  const n = Number(v)
  return isFinite(n) && n > 0 ? n : 0
}

function tokenOf(info) {
  const a = (info && info.auth) || {}
  const t = String(a.token || '')
  if (!t) throw new Error('请先在音源面板登录 Spotify')
  return t
}

function http(url, opts) {
  const o = opts || {}
  return new Promise((resolve, reject) => {
    request(
      url,
      {
        method: o.method || 'GET',
        headers: Object.assign(
          { 'User-Agent': UA, Accept: 'application/json' },
          o.headers || {}
        ),
        timeout: o.timeout || 15000
      },
      (err, resp) => {
        if (err) return reject(err)
        if (!resp) return reject(new Error('没有收到响应'))
        const status = Number(resp.statusCode) || 0
        if (status >= 400) {
          const b = bodyOf(resp)
          const msg = (b && b.error && (b.error.message || b.error)) || ''
          if (status === 401) return reject(new Error('Spotify 登录已失效，请到音源面板重新授权'))
          if (status === 403) {
            return reject(new Error('Spotify 拒绝访问' + (msg ? '：' + msg : '（权限不足，或该账号不是 Premium）')))
          }
          if (status === 429) return reject(new Error('Spotify 请求太频繁，等几秒再试'))
          return reject(new Error('Spotify 接口返回 ' + status + (msg ? '：' + msg : '')))
        }
        resolve(resp)
      }
    )
  })
}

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
  if (resp && resp.bodyBase64) {
    try {
      const bin = atob(resp.bodyBase64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      return JSON.parse(new TextDecoder('utf-8').decode(bytes))
    } catch (e) {
      return {}
    }
  }
  return {}
}

async function api(path, info, opts) {
  const o = opts || {}
  const token = tokenOf(info)
  const url = /^https?:/i.test(path) ? path : API + path
  const headers = Object.assign({ Authorization: 'Bearer ' + token }, o.headers || {})
  const resp = await http(url, { method: o.method || 'GET', headers, timeout: o.timeout })
  const status = Number(resp.statusCode) || 0
  if (status === 204 || status === 202) return {}
  return bodyOf(resp)
}

/* ---------------- 映射 ---------------- */

function coverOf(t) {
  const images =
    (t && t.album && Array.isArray(t.album.images) && t.album.images) ||
    (t && Array.isArray(t.images) && t.images) ||
    []
  const hit = images.find((i) => i && i.url) || null
  return hit ? hit.url : ''
}

/** 只留取流 / 封面用得到的字段，别把整条含 copyrights / available_markets 的 JSON 存进曲目快照 */
function slim(t) {
  return {
    id: String(t.id),
    uri: t.uri || '',
    name: t.name || '',
    artists: (t.artists || []).map((a) => ({ name: (a && a.name) || '' })),
    album: {
      name: (t.album && t.album.name) || '',
      images: ((t.album && t.album.images) || []).slice(0, 2).map((i) => ({ url: (i && i.url) || '' }))
    },
    duration_ms: num(t.duration_ms)
  }
}

function toSong(t) {
  const artists = (t.artists || []).map((a) => a && a.name).filter(Boolean)
  return {
    id: String(t.id),
    title: t.name || '未知曲目',
    artist: artists.join('/') || '未知歌手',
    album: (t.album && t.album.name) || '',
    duration: Math.round(num(t.duration_ms) / 1000),
    cover: coverOf(t),
    language: '',
    raw: slim(t)
  }
}

function mapPlaylists(res) {
  const items = (res && Array.isArray(res.items) && res.items) || []
  return items
    .filter((p) => p && p.id)
    .map((p) => ({
      id: String(p.id),
      name: p.name || '歌单',
      intro:
        (p.owner && p.owner.display_name) ||
        p.description ||
        '',
      cover: (p.images && p.images[0] && p.images[0].url) || '',
      count: Number(p.tracks && p.tracks.total) || 0,
      playCount: 0,
      sourceId: 'spotify'
    }))
}

/* ---------------- 搜索 ---------------- */

async function search(info) {
  const keyword = String((info && info.keyword) || '').trim()
  if (!keyword) return []
  const limit = Math.min(30, num(info.limit) || 30)
  const r = await api(
    '/v1/search?type=track&limit=' + limit + '&q=' + encodeURIComponent(keyword),
    info
  )
  const items = (r && r.tracks && Array.isArray(r.tracks.items) && r.tracks.items) || []
  return items.filter((t) => t && t.id).map(toSong)
}

/* ---------------- 取流 ---------------- */

async function musicUrl() {
  // 宿主 lx-host 的 url() 对 spotify 有单独分支，不会把 musicUrl 交给脚本；
  // 真走到这里说明调用方绕过了宿主，别给一个会让人误以为能放的假地址
  throw new Error('Spotify 音频由原生通道解密播放，不能通过脚本取流')
}

/* ---------------- 歌词 / 封面 ---------------- */

async function lyric() {
  // Spotify Web API 不提供歌词，宿主会接着走 LRCLIB
  return { lyric: '' }
}

async function pic(info) {
  const mi = (info && info.musicInfo) || {}
  const raw = mi.raw || {}
  const url =
    coverOf({ album: raw.album, images: raw.images }) ||
    String(mi.cover || '')
  if (!url) throw new Error('这首歌没有封面')
  return url
}

/* ---------------- 账号 ---------------- */

async function account(info) {
  const me = await api('/v1/me', info)
  const product = String((me && me.product) || '')
  const premium = product === 'premium'
  const images = (me && me.images) || []
  return {
    loggedIn: true,
    nickname: (me && (me.display_name || me.id)) || 'Spotify 账号',
    avatar: (images[0] && images[0].url) || '',
    vip: premium,
    vipType: premium ? 1 : 0,
    product: product,
    userId: String((me && me.id) || '')
  }
}

/* ---------------- 歌单 / 喜欢 / 推荐 ---------------- */

async function playlists(info) {
  const r = await api('/v1/me/playlists?limit=50', info)
  return mapPlaylists(r)
}

async function playlistTracks(info) {
  const id = String((info && info.id) || '').trim()
  if (!id) return []
  const page = Math.max(1, num(info.page) || 1)
  const limit = 100
  const offset = (page - 1) * limit
  let r
  try {
    r = await api(
      '/v1/playlists/' + encodeURIComponent(id) + '/tracks?limit=' + limit + '&offset=' + offset,
      info
    )
  } catch (e) {
    // 新版 Web API 把 /tracks 换成了 /items，老接口对部分应用回 403/404
    if (!/403|404|rejected|拒绝/.test(String((e && e.message) || ''))) throw e
    r = await api(
      '/v1/playlists/' + encodeURIComponent(id) + '/items?limit=' + limit + '&offset=' + offset,
      info
    )
  }
  const items = (r && Array.isArray(r.items) && r.items) || []
  return items
    .map((it) => (it && (it.track || it.item)) || null)
    .filter((t) => t && t.id)
    .map(toSong)
}

async function liked(info) {
  if (info && info.idsOnly) {
    const ids = []
    for (let offset = 0; offset < 200; offset += 50) {
      const r = await api('/v1/me/tracks?limit=50&offset=' + offset, info)
      const items = (r && Array.isArray(r.items) && r.items) || []
      for (const it of items) {
        const t = it && it.track
        if (t && t.id) ids.push(String(t.id))
      }
      if (items.length < 50) break
    }
    return { ids }
  }
  const page = Math.max(1, num(info && info.page) || 1)
  const limit = 50
  const offset = (page - 1) * limit
  const r = await api('/v1/me/tracks?limit=' + limit + '&offset=' + offset, info)
  const items = (r && Array.isArray(r.items) && r.items) || []
  return items
    .map((it) => it && it.track)
    .filter((t) => t && t.id)
    .map(toSong)
}

async function like(info) {
  const id = String((info && info.id) || '').trim()
  if (!id) throw new Error('缺少歌曲 id')
  const liked = !!(info && info.liked)
  await api('/v1/me/tracks?ids=' + encodeURIComponent(id), info, { method: liked ? 'PUT' : 'DELETE' })
  return { ok: true, liked }
}

async function discovery(info) {
  if (!(info && info.auth && info.auth.token)) {
    return { ok: false, error: '登录 Spotify 后查看每日推荐与歌单' }
  }
  const out = { ok: true, sourceId: 'spotify', sourceName: 'Spotify', sections: [] }
  const top = await api('/v1/me/top/tracks?limit=12&time_range=short_term', info).catch(() => null)
  const picks = ((top && Array.isArray(top.items) && top.items) || [])
    .filter((t) => t && t.id)
    .map(toSong)
  if (picks.length) out.sections.push({ id: 'picks', title: '常听精选', hint: 'Spotify 最近常听', kind: 'tracks', items: picks })
  const pls = await api('/v1/me/playlists?limit=6', info).catch(() => null)
  const recs = mapPlaylists(pls)
  if (recs.length) out.sections.push({ id: 'recommends', title: '你的歌单', kind: 'cards', items: recs })
  if (!picks.length && !recs.length) {
    return { ok: false, error: 'Spotify 账号下没有可推荐的曲目或歌单' }
  }
  // 旧字段兜底（桌面旧版）
  if (picks.length) out.picks = { title: '常听精选', hint: 'Spotify 最近常听', list: picks }
  if (recs.length) out.recommends = recs
  return out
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
      return account(info)
    case 'loginStatus':
      return { supported: true, loggedIn: !!(info && info.auth && info.auth.token) }
    case 'playlists':
      return playlists(info)
    case 'playlistTracks':
      return playlistTracks(info)
    case 'liked':
      return liked(info)
    case 'like':
      return like(info)
    case 'discovery':
      return discovery(info)
    default:
      throw new Error('这个音源不支持：' + action)
  }
})

send(EVENT_NAMES.inited, {
  status: true,
  openDevTools: false,
  sources: {
    spotify: {
      name: 'Spotify',
      type: 'music',
      actions: [EVENT_NAMES.request],
      qualitys: ['320k', '128k']
    }
  }
})
