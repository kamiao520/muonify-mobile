/*!
 * @name QQ音乐
 * @description 搜索 / 取流 / 歌词 / 扫码登录（登录后才有会员音质）
 * @version 2.0.0
 * @author Muonify 内置
 */

/* ============================================================
   接口现状（2026-12 实测）：
     搜索  c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg  ← 只回 4 条，没有分页
     详情  c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg ← 补时长/专辑/封面
     取流  u.y.qq.com/cgi-bin/musicu.fcg  music.vkey.GetVkey
     歌词  c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg

   注意：老的 client_search_cp / search_for_qq_cp 现在直接 500，
   musicu 的 DoSearchForQQMusicDesktop 不带 sign 也回空。
   所以搜索只能走 smartbox（一次 4 条），再用详情接口补全字段。
   VIP 曲 vkey 返回的 purl 是空串（errtype 104003），这里当「要会员」处理。
   ============================================================ */

const { EVENT_NAMES, request, on, send } = globalThis.lx

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/120.0.0.0 Safari/537.36'

const HEADERS = {
  'User-Agent': UA,
  Referer: 'https://y.qq.com/'
}

function http(url, opts) {
  const o = opts || {}
  const payload = {
    method: o.method || 'GET',
    headers: Object.assign({}, HEADERS, o.headers || {}),
    timeout: o.timeout || 15000
  }
  if (o.body != null) payload.body = o.body
  if (o.form != null) payload.form = o.form
  // QQ 的 checkSig / authorize 两跳都要读 302 的 Location，不能被自动跟走
  if (o.followRedirects === false) payload.followRedirects = false
  return new Promise((resolve, reject) => {
    request(url, payload, (err, resp) => {
      if (err) return reject(err)
      if (!resp) return reject(new Error('没有收到响应'))
      if (resp.statusCode >= 400) return reject(new Error('HTTP ' + resp.statusCode))
      resolve(resp)
    })
  })
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** 响应体可能是对象，也可能是带前导空白的 JSON 文本（榜单接口会这样返回） */
function bodyJson(resp) {
  const b = resp && resp.body
  if (b && typeof b === 'object') return b
  if (typeof b === 'string' && b.trim()) {
    try {
      return JSON.parse(b.trim())
    } catch (e) {
      return {}
    }
  }
  return {}
}

function midOf(info) {
  const mi = (info && info.musicInfo) || info || {}
  const raw = String(mi.songmid || mi.mid || mi.id || (mi.raw && (mi.raw.mid || mi.raw.songmid)) || '')
  const mid = raw.replace(/^src:[^:]+:/i, '').trim()
  if (!mid) throw new Error('缺少 QQ 歌曲 mid')
  return mid
}

/* ---------------- 详情（补时长 / 专辑 / 封面） ---------------- */

async function detail(mid) {
  const resp = await http(
    'https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=' +
    encodeURIComponent(mid) + '&format=json&platform=yqq&needNewCode=0'
  )
  const d = (resp.body && resp.body.data && resp.body.data[0]) || null
  if (!d) return null
  return {
    duration: num(d.interval),
    album: (d.album && d.album.name) || '',
    albumMid: (d.album && d.album.mid) || '',
    title: d.name || d.title || '',
    artist: (Array.isArray(d.singer) ? d.singer : []).map((x) => x && x.name).filter(Boolean).join('/')
  }
}

/* ---------------- 搜索 ---------------- */

async function search(info) {
  const keyword = String((info && info.keyword) || '').trim()
  if (!keyword) return []

  const resp = await http(
    'https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=' +
    encodeURIComponent(keyword) + '&format=json&g_tk=5381&inCharset=utf-8&outCharset=utf-8'
  )
  const list = (resp.body && resp.body.data && resp.body.data.song && resp.body.data.song.itemlist) || []
  if (!list.length) return []

  // smartbox 只给 mid/歌名/歌手，时长和封面要再问一次详情；4 条并发，几十毫秒
  const extras = await Promise.all(
    list.map((s) => detail(s.mid).catch(() => null))
  )

  return list.map((s, i) => {
    const d = extras[i] || {}
    return {
      id: s.mid,
      title: d.title || s.name || '未知曲目',
      artist: d.artist || s.singer || '未知歌手',
      album: d.album || '',
      duration: d.duration || 0,
      cover: d.albumMid
        ? 'https://y.gtimg.cn/music/photo_new/T002R300x300M000' + d.albumMid + '.jpg'
        : '',
      language: '',
      raw: Object.assign({}, s, { albumMid: d.albumMid || '' })
    }
  })
}

/* ---------------- 取流 ---------------- */

async function musicUrl(info) {
  const mid = midOf(info)
  const body = JSON.stringify({
    req_0: {
      module: 'music.vkey.GetVkey',
      method: 'UrlGetVkey',
      param: {
        guid: '10000',
        songmid: [mid],
        songtype: [0],
        uin: '0',
        loginflag: 1,
        platform: '20'
      }
    },
    comm: { uin: 0, format: 'json', ct: 24, cv: 0 }
  })

  const resp = await http('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body
  })
  const data = (resp.body && resp.body.req_0 && resp.body.req_0.data) || {}
  const item = (data.midurlinfo && data.midurlinfo[0]) || {}
  const purl = String(item.purl || '')
  if (!purl) {
    // 104003 = 要会员 / 该曲在 QQ 没有播放权限
    throw new Error('这首在 QQ 音乐要会员或没有版权，换一首免费的吧')
  }
  const sip = (data.sip && data.sip[0]) || 'https://dl.stream.qqmusic.qq.com/'
  return { url: sip + purl, referer: 'https://y.qq.com/' }
}

/* ---------------- 歌词 ---------------- */

async function lyric(info) {
  const mid = midOf(info)
  const resp = await http(
    'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=' +
    encodeURIComponent(mid) +
    '&format=json&nobase64=1&g_tk=5381&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq&needNewCode=0',
    { headers: { Referer: 'https://y.qq.com/portal/player.html' } }
  )
  const text = (resp.body && resp.body.lyric) || ''
  if (!text) throw new Error('QQ 音乐没有这首歌的歌词')
  /* 同一个接口顺带回了译文（trans，LRC 格式，时间戳和原文对齐）。
     以前只取 lyric 把译文扔了 —— 这就是 QQ 源的歌一直没有翻译的原因。 */
  const body = resp.body || {}
  let tlyric = body.trans || body.tlyric || body.translation || ''
  if (typeof tlyric !== 'string') tlyric = ''
  if (tlyric) {
    tlyric = tlyric
      .replace(/&#(\d+);/g, (m, c) => String.fromCharCode(Number(c)))
      .replace(/&apos;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
  }
  return { lyric: text, tlyric }
}

/* ---------------- 封面 ---------------- */

async function pic(info) {
  const mi = (info && info.musicInfo) || {}
  const albumMid = mi.albumMid || (mi.raw && mi.raw.albumMid) || ''
  if (albumMid) return 'https://y.gtimg.cn/music/photo_new/T002R300x300M000' + albumMid + '.jpg'
  const d = await detail(midOf(info))
  if (d && d.albumMid) return 'https://y.gtimg.cn/music/photo_new/T002R300x300M000' + d.albumMid + '.jpg'
  throw new Error('这首歌没有封面')
}

/* ---------------- 账号 ---------------- */

async function account() {
  /* 未登录时这个接口回 {"code":1000,"data":{}}，登录后 data.creator 才有内容，
     所以用「有没有 creator」判断登录态，不依赖读 cookie 名字 —— 新版网页登录
     已经把 qm_keyst 换成了 psrf_qqmusic_key，靠名字判断迟早出错。 */
  const resp = await http(
    'https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?cid=205360838&userid=0&reqfrom=1&g_tk=5381'
  )
  const body = resp.body || {}
  const c = body.data && body.data.creator
  if (!c) return { loggedIn: false }
  const avatar = httpsUrl(c.headpic || c.headpicurl || '')
  return {
    loggedIn: true,
    nickname: c.nick || c.name || '',
    avatar: avatar,
    vip: !!c.vip,
    isVip: !!c.vip,
    userId: c.uin != null ? String(c.uin) : ''
  }
}

async function loginStatus() {
  const acc = await account().catch(() => ({ loggedIn: false }))
  return {
    supported: true,
    loggedIn: !!acc.loggedIn,
    nickname: acc.nickname || '',
    avatar: acc.avatar || '',
    userId: acc.userId || '',
    vip: !!acc.vip,
    isVip: !!acc.vip
  }
}

/* ---------------- 扫码登录（QQ 互联 ptlogin2） ----------------
   六跳，少一跳都拿不到最终的 qm_keyst：
     1 ptqrshow    → PNG 图 + Set-Cookie: qrsig
     2 ptqrlogin   → ptuiCB('66' 等待 / '67' 已扫 / '65' 过期 / '0' 成功)
     3 checkSig    → Set-Cookie 里的 p_skey
     4 getGtk      → 用 p_skey 算 g_tk（CSRF）
     5 authorize   → 302 的 Location 里带 code
     6 musicu.fcg  → QQConnectLogin.LoginServer 换回 QQ 音乐自己的 cookie
   第 3、5 跳必须关掉自动跟随，否则 Location 和 Set-Cookie 都被吞了。
   ------------------------------------------------------------ */

function hash33(s) {
  let h = 0
  for (let i = 0; i < s.length; i++) h += (h << 5) + s.charCodeAt(i)
  return h & 0x7fffffff
}

function getGtk(pSkey) {
  let h = 5381
  for (let i = 0; i < pSkey.length; i++) h += (h << 5) + pSkey.charCodeAt(i)
  return h & 0x7fffffff
}

function getGuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'
    .replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0
      const v = c === 'x' ? r : (r & 0x3) | 0x8
      return v.toString(16)
    })
    .toUpperCase()
}

/* 响应头里多个 Set-Cookie 被原生层用 ", " 拼成一串。
   cookie 值本身可能含逗号（Expires），所以按「逗号后面紧跟 name=」来切。 */
function cookieOf(header, name) {
  const m = String(header || '').match(new RegExp('(?:^|[;,\\s])' + name + '=([^;,]*)'))
  return m ? m[1].trim() : ''
}

function makeJar() {
  const map = new Map()
  return {
    absorb(header) {
      String(header || '')
        .split(/,(?=\s*[A-Za-z0-9_-]+=)/)
        .forEach((part) => {
          const kv = part.split(';')[0].trim()
          const i = kv.indexOf('=')
          if (i > 0) map.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim())
        })
      return this
    },
    get(name) {
      return map.get(name) || ''
    },
    toString() {
      return [...map.entries()].map(([k, v]) => k + '=' + v).join('; ')
    }
  }
}

async function loginStart() {
  const url =
    'https://ssl.ptlogin2.qq.com/ptqrshow?appid=716027609&e=2&l=M&s=3&d=140&v=4&t=' +
    Math.random() +
    '&daid=383&pt_3rd_aid=100497308&ptlang=2052&pt_uistyle=40&js_type=1&login_sig='

  const resp = await http(url, {
    // 这个域名不认 y.qq.com 的 Referer，得是它自己的
    headers: { Referer: 'https://xui.ptlogin2.qq.com/' }
  })
  const qrsig = cookieOf(resp.headers && resp.headers['set-cookie'], 'qrsig')
  if (!qrsig) throw new Error('QQ 没有下发二维码票据（qrsig）')

  const png = resp.bodyBase64 || ''
  if (!png) throw new Error('QQ 没有返回二维码图片')

  return {
    // 平台直接给 PNG，宿主原样显示；界面那边有 pixelated 放大，111px 也扫得动
    img: 'data:image/png;base64,' + png,
    key: qrsig,
    hint: '用 QQ 或 QQ音乐 App 扫一扫'
  }
}

async function loginPoll(info) {
  const qrsig = String((info && info.key) || '')
  if (!qrsig) return { ok: false, state: 'error', error: '缺少二维码票据' }

  const check =
    'https://ssl.ptlogin2.qq.com/ptqrlogin?u1=' +
    encodeURIComponent('https://graph.qq.com/oauth2.0/login_jump') +
    '&ptqrtoken=' + hash33(qrsig) +
    '&ptredirect=0&h=1&t=1&g=1&from_ui=1&ptlang=2052' +
    '&action=0-0-' + Date.now() +
    '&js_ver=23111510&js_type=1&login_sig=&pt_uistyle=40' +
    '&aid=716027609&daid=383&pt_3rd_aid=100497308&has_onekey=1'

  const jar = makeJar()
  const resp = await http(check, { headers: { Cookie: 'qrsig=' + qrsig } })
  jar.absorb(resp.headers && resp.headers['set-cookie'])

  const text = String(resp.raw || '')
  if (/已失效|已过期/.test(text)) return { ok: true, state: 'expired' }
  if (/认证中|已扫描|已扫码/.test(text)) return { ok: true, state: 'scanned' }
  if (!/登录成功/.test(text)) return { ok: true, state: 'pending' }

  // ptuiCB('0','0','<checkSigUrl>','0','登录成功！','')
  const m = text.match(/ptuiCB\('0','0','([^']+)'/)
  const checkUrl = m && m[1]
  if (!checkUrl) return { ok: false, state: 'error', error: '扫码成功但没拿到校验地址' }

  const r2 = await http(checkUrl, { followRedirects: false })
  jar.absorb(r2.headers && r2.headers['set-cookie'])
  const pSkey = cookieOf(r2.headers && r2.headers['set-cookie'], 'p_skey') || jar.get('p_skey')
  if (!pSkey) {
    return { ok: false, state: 'error', error: '没拿到 p_skey，QQ 可能要求设备验证，换个网络或过会儿再试' }
  }
  const gtk = getGtk(pSkey)

  const r3 = await http('https://graph.qq.com/oauth2.0/authorize', {
    method: 'POST',
    followRedirects: false,
    headers: { Cookie: jar.toString() },
    form: {
      response_type: 'code',
      client_id: '100497308',
      redirect_uri: 'https://y.qq.com/portal/wx_redirect.html?login_type=1&surl=https://y.qq.com/',
      scope: 'get_user_info,get_app_friends',
      state: 'state',
      switch: '',
      from_ptlogin: '1',
      src: '1',
      update_auth: '1',
      openapi: '1010_1030',
      g_tk: String(gtk),
      auth_time: String(new Date()),
      ui: getGuid()
    }
  })
  jar.absorb(r3.headers && r3.headers['set-cookie'])

  const loc = String((r3.headers && r3.headers['location']) || '')
  const cm = loc.match(/[?&]code=([^&]+)/)
  if (!cm) return { ok: false, state: 'error', error: 'QQ 授权没有返回 code' }
  const code = cm[1]

  /* 注意 Content-Type：body 明明是 JSON，但网关只认这个头，
     换掉会直接回空 —— 这是 QQ 音乐接口的老毛病。 */
  const r4 = await http('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: jar.toString()
    },
    body: JSON.stringify({
      comm: { g_tk: gtk, platform: 'yqq', ct: 24, cv: 0 },
      req: { module: 'QQConnectLogin.LoginServer', method: 'QQLogin', param: { code } }
    })
  })
  jar.absorb(r4.headers && r4.headers['set-cookie'])

  const acc = await account().catch(() => null)
  if (!acc || !acc.loggedIn) {
    return { ok: false, state: 'error', error: '流程走完了但 QQ 音乐没认这个账号，可能要求设备验证' }
  }
  return { ok: true, state: 'done', account: acc }
}

async function logout() {
  // 票据散在好几个域下，交给原生 CookieStore 整体清
  return { ok: true, clearCookies: true }
}

/* ---------------- 首页推荐（musicu / 公开榜单） ---------------- */

function httpsUrl(u) {
  let t = String(u || '').trim()
  if (t.indexOf('//') === 0) t = 'https:' + t
  else if (t.indexOf('http://') === 0) t = 'https://' + t.slice(7)
  return t
}

function qqCover(albummid) {
  return albummid ? 'https://y.gtimg.cn/music/photo_new/T002R300x300M000' + albummid + '.jpg' : ''
}

function qqName(singers) {
  const arr = Array.isArray(singers) ? singers : []
  const names = arr.map((x) => (x && (x.name || x.title)) || '').filter(Boolean)
  return names.join('/') || '未知歌手'
}

/** 榜单/歌单详情返回的 songmid 字段齐全（songmid + singer[] + albummid） */
function qqMidTrack(d) {
  const mid = String(d.songmid || d.mid || '')
  if (!mid) return null
  return {
    id: mid,
    title: d.songname || d.name || '未知曲目',
    artist: qqName(d.singer),
    album: d.albumname || (d.album && d.album.name) || '',
    duration: num(d.interval),
    cover: qqCover(d.albummid || (d.album && d.album.mid)),
    language: '',
    raw: Object.assign({}, d, { mid, songmid: mid })
  }
}

function qqTrack(t) {
  const mid = String(t.mid || t.songmid || '')
  if (!mid) return null
  const album = t.album || {}
  return {
    id: mid,
    title: t.name || t.title || '未知曲目',
    artist: qqName(t.singer),
    album: album.name || '',
    duration: num(t.interval),
    cover: qqCover(album.mid),
    language: '',
    raw: Object.assign({}, t, { mid, songmid: mid })
  }
}

async function musicu(reqs) {
  const resp = await http('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ comm: { ct: 24, cv: 0, uin: '0' } }, reqs))
  })
  return bodyJson(resp)
}

async function discovery() {
  const out = { ok: true, sourceId: 'qq', sourceName: 'QQ音乐', sections: [] }
  const tasks = [
    // 雷达推荐每页 10 首且翻页不重复（实测 3 页 30 首）：一次并拉 3 页，去重合并
    (async () => {
      const pages = await Promise.all(
        [1, 2, 3].map((page) =>
          musicu({
            r0: {
              module: 'music.recommend.TrackRelationServer',
              method: 'GetRadarSong',
              param: { Page: page, ReqType: 0, FavSongs: [], EntranceSongs: [] }
            }
          })
        )
      )
      const seen = new Set()
      const out = []
      for (const j of pages) {
        const arr = (((j && j.r0) || {}).data || {}).VecSongs || []
        for (const x of arr) {
          const t = x && x.Track && qqTrack(x.Track)
          if (t && t.id && !seen.has(t.id)) {
            seen.add(t.id)
            out.push(t)
          }
        }
      }
      return out
    })(),
    musicu({
      r1: { module: 'playlist.HotRecommendServer', method: 'get_hot_recommend', param: { async: 1, cmd: 2 } }
    }),
    musicu({ r2: { module: 'music.web_toplist_svr', method: 'get_toplist_index', param: {} } }),
    http(
      'https://c.y.qq.com/splcloud/fcgi-bin/gethotkey.fcg?format=json&inCharset=utf-8&outCharset=utf-8&notice=0&platform=yqq&needNewCode=0'
    )
  ]
  const [rRadar, rHot, rTop, rKey] = await Promise.allSettled(tasks)

  const radar = rRadar.status === 'fulfilled' && Array.isArray(rRadar.value) ? rRadar.value : []

  const recs =
    rHot.status === 'fulfilled'
      ? (((((rHot.value.r1 || {}).data || {}).v_hot) || [])
          .map((h) => {
            const id = String(h.content_id || h.id || '')
            if (!id) return null
            return {
              id,
              name: h.title || '推荐歌单',
              cover: httpsUrl(h.cover),
              intro: h.rcmdtemplate || '编辑精选',
              count: 0,
              playCount: num(h.listen_num),
              kind: 'qqdiss',
              listId: 'qqdiss:' + id
            }
          })
          .filter(Boolean)
          .slice(0, 6))
      : []

  const topsGroup =
    rTop.status === 'fulfilled' ? (((rTop.value.r2 || {}).data || {}).group_list || [])[0] : null
  const tops = ((topsGroup && topsGroup.list) || []).slice(0, 6).map((x) => ({
    id: String(x.id),
    name: x.name || '巅峰榜',
    cover: httpsUrl(x.pic),
    intro: 'QQ音乐巅峰榜',
    count: 100,
    kind: 'qqrank',
    listId: 'qqrank:' + x.id
  }))

  const hotkeyBody = rKey.status === 'fulfilled' ? rKey.value.body || {} : {}
  const hot = ((hotkeyBody.data && hotkeyBody.data.hotkey) || [])
    .map((x) => String((x && x.k) || '').trim())
    .filter(Boolean)
    .slice(0, 10)

  if (radar.length) out.sections.push({ id: 'picks', title: '猜你喜欢', hint: 'QQ音乐推荐', kind: 'tracks', items: radar })
  if (recs.length) out.sections.push({ id: 'recommends', title: '推荐歌单', kind: 'cards', items: recs })
  if (tops.length) out.sections.push({ id: 'ranks', title: '巅峰榜', kind: 'cards', items: tops })
  if (hot.length) out.sections.push({ id: 'hot', title: '热搜', kind: 'chips', items: hot })
  if (!out.sections.length) return { ok: false, error: 'QQ 音乐暂时没有取到首页推荐' }

  // 旧字段兼容桌面旧版渲染
  if (radar.length) out.picks = { title: '猜你喜欢', hint: 'QQ音乐推荐', list: radar }
  if (recs.length) out.recommends = recs
  if (tops.length) {
    out.ranks = tops.map((x) => ({ id: x.id, name: x.name, cover: x.cover, intro: x.intro, kind: 'rank' }))
  }
  if (hot.length) out.hot = hot
  return out
}

/* ---------------- 账号歌单 / 我喜欢 / 同步喜欢 ---------------- */

async function qqUserId() {
  const resp = await http(
    'https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?cid=205360838&userid=0&reqfrom=1&g_tk=5381'
  )
  const c = resp.body && resp.body.data && resp.body.data.creator
  return c && c.uin != null ? String(c.uin) : ''
}

async function playlists() {
  const uin = await qqUserId()
  if (!uin) throw new Error('请先在音源面板登录 QQ 音乐')
  const b = await musicu({
    req_0: {
      module: 'music.musicasset.PlaylistBaseRead',
      method: 'GetPlaylistByUin',
      param: { uin, ct: 24, cv: 0, cruin: uin, ctain: 0, ctun: 0, cvin: 0, ctuin: 0, cvn: 0 }
    }
  })
  const d = (b.req_0 && b.req_0.data) || {}
  const raw = d.v_playlist || d.playlist || d.v_list || d.list || []
  const out = []
  for (const p of Array.isArray(raw) ? raw : []) {
    const dir = String(p.dirId != null ? p.dirId : p.dirid != null ? p.dirid : p.tid != null ? p.tid : p.id || '')
    const dissid = String(p.dissid || p.disstid || (dir === '201' ? '201' : dir))
    if (!dir && !dissid) continue
    out.push({
      id: dir || dissid,
      name: p.title || p.dissname || p.name || '歌单',
      cover: httpsUrl(p.coverUrl || p.coverurl || p.cover || p.pic || ''),
      count: num(p.songNum || p.songnum || p.song_cnt || p.total),
      isFav: dir === '201' || /我喜欢/.test(p.title || p.name || ''),
      kind: 'playlist',
      listId: 'qqdiss:' + dissid,
      sourceId: 'qq',
      sourceName: 'QQ音乐'
    })
  }
  // 「我喜欢」是账号固定歌单（dirId 201），列表里没带也补一张
  if (!out.some((p) => p.isFav)) {
    out.unshift({
      id: '201',
      name: '我喜欢',
      cover: '',
      count: 0,
      isFav: true,
      kind: 'playlist',
      listId: 'qqdiss:201',
      sourceId: 'qq',
      sourceName: 'QQ音乐'
    })
  }
  return out
}

async function qqLikedTracks() {
  const resp = await http(
    'https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0&disstid=201&format=json&g_tk=5381&loginUin=0&hostUin=0&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq&needNewCode=0'
  )
  const body = bodyJson(resp)
  const cd = (body.cdlist && body.cdlist[0]) || {}
  const songs = (cd.songlist || []).map(qqMidTrack).filter(Boolean)
  return { songs, total: num(cd.visitnum) || num(cd.songnum) || songs.length }
}

async function liked(info) {
  const uin = await qqUserId()
  if (!uin) throw new Error('请先在音源面板登录 QQ 音乐')
  const r = await qqLikedTracks()
  if (info && info.idsOnly) return { ids: r.songs.map((t) => String(t.id)) }
  const page = Math.max(1, num(info && info.page) || 1)
  const limit = 100
  return {
    list: r.songs.slice((page - 1) * limit, page * limit),
    total: r.songs.length || r.total,
    hasMore: page * limit < r.songs.length
  }
}

async function like(info) {
  const uin = await qqUserId()
  if (!uin) throw new Error('请先在音源面板登录 QQ 音乐')
  const mid = String((info && info.id) || '').replace(/^src:[^:]*:/, '').trim()
  if (!mid) throw new Error('缺少歌曲 mid')
  const want = !!(info && info.liked)
  const b = await musicu({
    req_0: {
      module: 'music.musicasset.PlaylistDetailWrite',
      method: want ? 'AddSonglist' : 'DelSonglist',
      param: {
        uin,
        dirId: 201,
        dirid: 201,
        songInfo: [{ songType: 0, songMid: mid }]
      }
    }
  })
  const code = Number((b && b.req_0 && b.req_0.code) || 0)
  const msg = (b && b.req_0 && b.req_0.msg) || ''
  if (code === 80105) throw new Error('QQ音乐限制在客户端外修改「我喜欢」，请到 QQ 音乐 App 里操作')
  if (code && code !== 0) throw new Error(msg || 'QQ音乐同步喜欢失败')
  return { ok: true, liked: want }
}

async function playlistTracks(info) {
  const rawId = String((info && info.id) || '').trim()
  if (!rawId) throw new Error('缺少歌单 id')
  if (rawId.indexOf('qqrank:') === 0 || rawId.indexOf('rank:') === 0) {
    const topid = rawId.replace(/^(qqrank|rank):/, '')
    const resp = await http(
      'https://c.y.qq.com/v8/fcg-bin/fcg_v8_toplist_cp.fcg?topid=' +
        encodeURIComponent(topid) +
        '&format=json&inCharset=utf-8&outCharset=utf-8&notice=0&platform=h5&needNewCode=1&tpl=3&page=detail&type=top&song_begin=0&song_num=60&g_tk=5381'
    )
    const body = bodyJson(resp)
    return (body.songlist || [])
      .map((x) => x && x.data && qqMidTrack(x.data))
      .filter(Boolean)
  }
  const disstid = rawId.indexOf('qqdiss:') === 0 ? rawId.slice(7) : rawId
  const resp = await http(
    'https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0&disstid=' +
      encodeURIComponent(disstid) +
      '&format=json&g_tk=5381&loginUin=0&hostUin=0&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq&needNewCode=0'
  )
  const body = bodyJson(resp)
  const cd = (body.cdlist && body.cdlist[0]) || {}
  return (cd.songlist || []).slice(0, 100).map(qqMidTrack).filter(Boolean)
}

/** 搜索页热搜榜（QQ 只给词，没有一句话简介） */
async function hotList() {
  try {
    const resp = await http(
      'https://c.y.qq.com/splcloud/fcgi-bin/gethotkey.fcg?format=json&inCharset=utf-8&outCharset=utf-8&notice=0&platform=yqq&needNewCode=0'
    )
    const body = bodyJson(resp)
    return ((body.data && body.data.hotkey) || [])
      .map((x) => ({ keyword: String((x && x.k) || '').trim(), reason: '' }))
      .filter((x) => x.keyword)
      .slice(0, 12)
  } catch (e) {
    return []
  }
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
      return loginStart()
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
    qq: {
      name: 'QQ音乐',
      type: 'music',
      actions: [EVENT_NAMES.request],
      qualitys: ['128k']
    }
  }
})
