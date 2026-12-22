/*!
 * @name 酷狗音乐
 * @description 搜索 / 取流 / 歌词 / 扫码登录（登录后 VIP 曲给整曲，未登录只给 60 秒试听）
 * @version 2.0.1
 * @author Muonify 内置
 */

/* ============================================================
   接口一览（2026-12 实测）

     搜索   songsearch.kugou.com/song_search_v2         公开
     取流   trackercdn.kugou.com/v5/url                 要 android 签名 + key
     歌词   krcs.kugou.com/search → lyrics.kugou.com/download
     扫码   login-user.kugou.com/v2/qrcode              要 web 签名
            login-user.kugou.com/v2/get_userinfo_qrcode  要 web 签名

   取流为什么要用 /v5/url：
     老的 /i/v2/?key=md5(hash+'kgcloudv2') 对 Privilege=10 的曲一律 status=2、无 url。
     /v5/url 带 signKey + android 签名，未登录时给 60 秒试听（320k，约 2.4MB），
     登录后（带 token/userid）才给整曲。实测「孤勇者」未登录返回 2428702 字节 = 320k×60s。

   三种签名（都基于 MD5，盐值不同，注意拼接顺序的差别）：
     web     先拼 "k=v" 再对整串排序   md5(salt + str + data + salt)
     android 先按 key 排序再拼 "k=v"   md5(salt + str + data + salt)
     signKey md5(hash + salt + appid + mid + userid)
   ============================================================ */

const { EVENT_NAMES, request, on, send, utils } = globalThis.lx

const UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/120.0.0.0 Mobile Safari/537.36'

const HEADERS = {
  'User-Agent': UA,
  Referer: 'https://www.kugou.com/'
}

/* 酷狗协议常量（标准版） */
const APPID = 1005
const CLIENTVER = 20489
const SRCAPPID = 2919
const QR_APPID = 1001 // 扫码出码单独用这个，不是 1005
const QR_APPID_CHECK = 1005 // 扫码轮询用标准版 appid
const SALT_WEB = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt'
const SALT_ANDROID = 'OIlwieks28dk2k092lksi2UIkp'
const SALT_KEY = '57ae12eb6890223e355ccfcb74edf70d'

/* 设备标识。酷狗不严格校验 mid，固定一个比每次随机更不容易触发风控 */
const MID = '74eacee7d8263caa0140416f750d0d7a'

function http(url, opts) {
  const o = opts || {}
  return new Promise((resolve, reject) => {
    request(
      url,
      {
        method: o.method || 'GET',
        headers: Object.assign({}, HEADERS, o.headers || {}),
        timeout: o.timeout || 15000,
        ...(o.body != null ? { body: o.body } : {})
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

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function b64ToText(b64) {
  const bin = atob(String(b64 || '').replace(/\s/g, ''))
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder('utf-8').decode(bytes)
}

/* ---------------- 签名 ---------------- */

/** web 版：先拼 "k=v"，再对整串排序 */
function signWeb(params, data) {
  const str = Object.keys(params)
    .map((k) => k + '=' + params[k])
    .sort()
    .join('')
  return utils.crypto.md5(SALT_WEB + str + (data || '') + SALT_WEB)
}

/** android 版：先按 key 排序，再拼 "k=v" */
function signAndroid(params, data) {
  const str = Object.keys(params)
    .sort()
    .map((k) => k + '=' + params[k])
    .join('')
  return utils.crypto.md5(SALT_ANDROID + str + (data || '') + SALT_ANDROID)
}

/** 取流 key（mid 必须和请求参数 p.mid 一致；实测用登录设备 mid 最稳） */
function signKey(hash, userid, mid) {
  return utils.crypto.md5(hash + SALT_KEY + APPID + (mid || MID) + (userid || 0))
}

function qs(params) {
  return Object.keys(params)
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
    .join('&')
}

/* ---------------- 网关签名（每日推荐 / 热搜 / 云歌单等接口） ----------------
   gateway.kugou.com 按 Android 客户端协议校验 signature：
   md5(盐 + 按键排序后的 k=v 串 + body + 盐)，参数里必须带 dfid/mid/uuid/appid/clientver/clienttime；
   登录后再追加 token/userid。x-router 头告诉网关要转到哪个服务。 */
function gateway(path, opts) {
  const o = opts || {};
  const method = (o.method || 'GET').toUpperCase();
  const data = o.data == null ? '' : typeof o.data === 'string' ? o.data : JSON.stringify(o.data);
  const mid = dev.mid || MID;
  const dfid = dev.dfid || '-';
  const p = Object.assign(
    {
      dfid,
      mid,
      uuid: '-',
      appid: APPID,
      clientver: CLIENTVER,
      clienttime: Math.floor(Date.now() / 1000)
    },
    o.params || {}
  );
  if (auth.token && p.token == null) p.token = auth.token;
  if (auth.userid && p.userid == null) p.userid = auth.userid;
  p.signature = signAndroid(p, data);
  const headers = Object.assign(
    {
      'User-Agent': KG_UA_ANDROID,
      dfid: p.dfid,
      clienttime: String(p.clienttime),
      mid: p.mid,
      'kg-rc': '1',
      'kg-thash': '5d816a0',
      'kg-rec': '1',
      'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F'
    },
    o.headers || {}
  );
  if (o.router) headers['x-router'] = o.router;
  if (method === 'POST') headers['Content-Type'] = 'application/json';
  // 签名覆盖的 data 必须真发出去：以前只签不传，云歌单接口全回 20006（验签失败）
  const body = o.body != null ? o.body : method === 'POST' && data ? data : undefined;
  const url = 'https://gateway.kugou.com' + path + '?' + qs(p);
  return http(url, { method, headers, ...(body != null ? { body } : {}) });
}

/* ---------------- 设备指纹 ----------------
   酷狗把登录 token 和扫码时的设备绑定。以前固定 MID + dfid='-' 出码：
   登录、首页推荐都能用，但云歌单 /「我喜欢」一律回 20017（token 与设备不匹配）。
   现在先注册一枚真设备（guid → mid 十进制大整数 → r_register_dev 换 dfid），
   出码、轮询和之后所有请求都用同一组，并交给宿主持久化。 */
const KG_UA_ANDROID = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi'
const KG_RSA_PUB = [
  '-----BEGIN PUBLIC KEY-----',
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDIAG7QOELSYoIJvTFJhMpe1s/gbjDJX51HBNnEl5HXqTW6lQ7LC8jr9fWZTwusknp+sVGzwd40MwP6U5yDE27M/X1+UR4tvOGOqp94TJtQ1EPnWGWXngpeIW5GxoQGao1rmYWAu6oi1z9XkChrsUdC6DJE5E221wf/4WLFxwAtRQIDAQAB',
  '-----END PUBLIC KEY-----'
].join('\n')

let dev = { guid: '', mid: '', dfid: '' }

function randUuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16)
    return (c === 'x' ? r : (r & 3) | 8).toString(16)
  })
}

function randSeed(n) {
  const a = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let out = ''
  const bytes = utils.crypto.randomBytes(n)
  for (let i = 0; i < n; i++) out += a[bytes[i] % a.length]
  return out
}

/* 沙箱的 rsaEncrypt 是裸幂运算；这里自己拼 PKCS#1 v1.5：0x00 0x02 随机非零 0x00 明文 */
function rsaPkcs1Hex(text) {
  const msg = Buffer.from(String(text), 'utf8')
  const len = 128
  const ps = []
  for (let i = 0; i < len - 3 - msg.length; i++) {
    let b = 0
    while (!b) b = Math.floor(Math.random() * 256)
    ps.push(b)
  }
  const block = Buffer.concat([Buffer.from([0, 2]), Buffer.from(ps), Buffer.from([0]), msg])
  const out = utils.crypto.rsaEncrypt(block, KG_RSA_PUB)
  return Buffer.from(out).toString('hex').toUpperCase()
}

/* AES-128-CBC（key = md5(seed)[0:16], iv = md5(seed)[16:32]），和酷狗云接口同族 */
function aesSealB64(text, seed) {
  const h = utils.crypto.md5(seed)
  const out = utils.crypto.aesEncrypt(Buffer.from(String(text), 'utf8'), 'aes-128-cbc', h.slice(0, 16), h.slice(16, 32))
  return Buffer.from(out).toString('base64')
}

async function aesOpenJson(resp, seed) {
  const h = utils.crypto.md5(seed)
  const raw = Buffer.from((resp && resp.bodyBase64) || '', 'base64')
  const en = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', en.encode(h.slice(0, 16)), { name: 'AES-CBC' }, false, ['decrypt'])
  const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: en.encode(h.slice(16, 32)) }, key, raw)
  return JSON.parse(new TextDecoder().decode(plain))
}

async function registerDevice() {
  const seed = randSeed(6)
  const body = {
    availableRamSize: 4983533568, availableRomSize: 48114719, availableSDSize: 48114717,
    basebandVer: '', batteryLevel: 100, batteryStatus: 3, brand: 'Redmi', buildSerial: 'unknown',
    device: 'marble', imei: dev.guid, imsi: '', manufacturer: 'Xiaomi', uuid: dev.guid,
    accelerometer: false, accelerometerValue: '', gravity: false, gravityValue: '',
    gyroscope: false, gyroscopeValue: '', light: false, lightValue: '',
    magnetic: false, magneticValue: '', orientation: false, orientationValue: '',
    pressure: false, pressureValue: '', step_counter: false, step_counterValue: '',
    temperature: false, temperatureValue: ''
  }
  const sealed = aesSealB64(JSON.stringify(body), seed)
  const p = rsaPkcs1Hex(JSON.stringify({ aes: seed, uid: '', token: '' }))
  const ct = Math.floor(Date.now() / 1000)
  const params = { dfid: '-', mid: dev.mid, uuid: '-', appid: APPID, clientver: CLIENTVER, clienttime: ct, part: 1, platid: 1, p }
  params.signature = signAndroid(params, sealed)
  const resp = await http('https://userservice.kugou.com/risk/v2/r_register_dev?' + qs(params), {
    method: 'POST',
    headers: {
      'User-Agent': KG_UA_ANDROID,
      dfid: '-',
      clienttime: String(ct),
      mid: dev.mid,
      'kg-rc': '1',
      'kg-thash': '5d816a0',
      'kg-rec': '1',
      'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
      'Content-Type': 'text/plain'
    },
    body: sealed,
    timeout: 15000
  })
  const j = await aesOpenJson(resp, seed)
  if (!(j && Number(j.status) === 1 && j.data && j.data.dfid)) throw new Error('设备注册没有返回 dfid')
  return String(j.data.dfid)
}

/* 登录前必须拿到真 dfid：注册失败就换一次，再失败让扫码直接报错，别签出一枚注定 20017 的 token */
async function ensureDevice() {
  if (!dev.mid) dev.guid = dev.guid || randUuid()
  if (!dev.mid) dev.mid = BigInt('0x' + utils.crypto.md5(dev.guid)).toString()
  if (dev.dfid) return dev
  let lastErr = null
  for (let i = 0; i < 2 && !dev.dfid; i++) {
    try {
      dev.dfid = await registerDevice()
    } catch (e) {
      lastErr = e
    }
  }
  if (!dev.dfid) throw new Error('酷狗设备注册失败，请检查网络后重试：' + ((lastErr && lastErr.message) || ''))
  return dev
}

/* 云歌单接口（账号歌单 / 我喜欢）先用这道门：旧版登录没有设备绑定，只能重扫 */
function requireCloudAuth() {
  if (!auth.token || !auth.userid) throw new Error('请先在音源面板登录酷狗音乐')
  if (!dev.mid || !dev.dfid) throw new Error('酷狗登录态与当前设备不匹配，请在音源面板退出登录后重新扫码')
  return dev
}

/* ---------------- 登录态 ----------------
   Worker 拿不到 Cookie（那是原生层的事），所以登录态由宿主注入：
   info.auth = { token, userid }，宿主负责 setCookie 持久化和启动时恢复。 */

let auth = {
  token: '', userid: '', nickname: '', vip: false, avatar: '',
  vipExpire: '', svip: false, svipLevel: 0, svipExpire: '', vipLabel: '', vipLevel: 0, vipAt: 0
}
/* 会员状态缓存：扫码轮询里的 vip_type 经常是 0，得单独问 get_union_vip */
let vipInfo = null
let vipPending = null
const VIP_TTL = 10 * 60 * 1000

function applyAuth(next) {
  if (!next) return
  if (next.guid || next.mid || next.dfid) {
    dev = {
      guid: String(next.guid || dev.guid || ''),
      mid: String(next.mid || dev.mid || ''),
      dfid: String(next.dfid || dev.dfid || '')
    }
  }
  if (!next.token) return
  if (auth.userid && String(next.userid || '') && String(next.userid) !== String(auth.userid)) {
    favListId = ''
    invalidateAccountCache()
    guessCache.day = ''
    guessCache.val = null
    vipInfo = null
  }
  auth = {
    token: String(next.token || ''),
    userid: String(next.userid || ''),
    nickname: String(next.nickname || auth.nickname || ''),
    vip: next.vip == null ? auth.vip : !!next.vip,
    avatar: String(next.avatar || next.pic || auth.avatar || ''),
    vipExpire: String(next.vipExpire || auth.vipExpire || ''),
    svip: next.svip == null ? auth.svip : !!next.svip,
    svipLevel: Number(next.svipLevel != null ? next.svipLevel : auth.svipLevel || 0) || 0,
    svipExpire: String(next.svipExpire || auth.svipExpire || ''),
    vipLabel: String(next.vipLabel || auth.vipLabel || ''),
    vipLevel: Number(next.vipLevel != null ? next.vipLevel : auth.vipLevel || 0) || 0
  }
}

/* ==================== 会员状态（get_union_vip） ====================
   扫码轮询 d.vip_type 经常是 0（实测这台账号：真实是 VIP 到 2027-01-18、SVIP 4，
   轮询却给 0/缺字段），所以登录成功后 / 启动后 / account 时单独查一次会员接口。
   接口要 Android 协议签名（salt 同 signAndroid）+ dfid/mid + token Cookie；
   结果缓存 10 分钟，并写回 auth，宿主会把补丁落盘（见 lx-host persistAuth）。 */
function parseVipData(d) {
  const src = (d && (d.data || d)) || {}
  const today = new Date().toISOString().slice(0, 10)
  const t = Number(src.is_vip) > 0 || Number(src.vip_type) > 0
  const expire = String(src.vip_end_time || src.m_y_endtime || src.m_end_time || '').slice(0, 10)
  const suEnd = String(src.su_vip_end_time || src.su_vip_y_endtime || '').slice(0, 10)
  const suActive = Number(src.svip_level) > 0 && (!suEnd || suEnd >= today)
  return {
    vip: t,
    vipType: Number(src.vip_type || 0) || 0,
    vipExpire: expire,
    svip: t && suActive,
    svipLevel: Number(src.svip_level || 0) || 0,
    svipExpire: suEnd,
    vipLabel: t ? (suActive ? 'SVIP' : 'VIP') : ''
  }
}

async function fetchVipInfo() {
  if (!auth.token || !auth.userid) return null
  const d = dev || {}
  const mid = d.mid || MID
  const dfid = d.dfid || '-'
  const ct = Math.floor(Date.now() / 1000)
  const p = {
    dfid,
    mid,
    uuid: '-',
    appid: 1005,
    clientver: 20489,
    clienttime: ct,
    token: auth.token,
    userid: auth.userid,
    busi_type: 'concept'
  }
  p.signature = signAndroid(p)
  const resp = await http('https://kugouvip.kugou.com/v1/get_union_vip?' + qs(p), {
    headers: {
      dfid,
      mid,
      clienttime: String(ct),
      'kg-rc': '1',
      'kg-thash': '5d816a0',
      'kg-rec': '1',
      'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
      'User-Agent': 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi',
      Cookie: 'token=' + auth.token + '; userid=' + auth.userid,
      Referer: 'https://www.kugou.com/'
    },
    timeout: 9000
  })
  const body = resp.body || {}
  const data = body.data || (body.data === undefined ? body : null)
  if (!data || (body.status != null && Number(body.status) !== 1 && !data.is_vip && !data.vip_type)) {
    throw new Error(body.error || body.errmsg || body.message || '会员信息查询失败')
  }
  return parseVipData(data)
}

function applyVipInfo(info) {
  if (!info) return
  vipInfo = Object.assign({ at: Date.now() }, info)
  auth.vip = !!info.vip
  auth.vipExpire = info.vipExpire || ''
  auth.svip = !!info.svip
  auth.svipLevel = info.svipLevel || 0
  auth.svipExpire = info.svipExpire || ''
  auth.vipLabel = info.vipLabel || ''
  auth.vipLevel = info.vipType || (info.vip ? 1 : 0)
  auth.vipAt = Date.now()
}

/** 拿会员信息（10 分钟内复用；force 强制刷新）。失败返回旧缓存而不是抛错 */
async function ensureVipInfo(force) {
  if (!auth.token || !auth.userid) return null
  if (!force && vipInfo && Date.now() - vipInfo.at < VIP_TTL) return vipInfo
  if (vipPending) return vipPending
  vipPending = fetchVipInfo()
    .then((r) => {
      if (r) applyVipInfo(r)
      return vipInfo
    })
    .catch(() => (vipInfo && vipInfo.vip ? vipInfo : null))
  const p = vipPending
  p.then(() => { if (vipPending === p) vipPending = null }, () => { if (vipPending === p) vipPending = null })
  return p
}

function vipPatch() {
  const i = vipInfo
  if (!i) return null
  return {
    vip: !!i.vip,
    vipExpire: i.vipExpire || '',
    svip: !!i.svip,
    svipLevel: i.svipLevel || 0,
    svipExpire: i.svipExpire || '',
    vipLabel: i.vipLabel || '',
    vipLevel: i.vipType || (i.vip ? 1 : 0)
  }
}

/** 房间/取流都只认 hash，别把 'src:kugou:xxx' 这种界面 id 传进来 */
function hashOf(info) {
  const mi = (info && info.musicInfo) || info || {}
  // 搜索结果里叫 FileHash，房间/队列里叫 hash，界面上的 id 也是 hash
  const raw = String(
    mi.hash || mi.FileHash || mi.id ||
    (mi.raw && (mi.raw.hash || mi.raw.FileHash)) || ''
  )
  const h = raw.replace(/^src:[^:]+:/i, '').trim()
  if (!h) throw new Error('缺少酷狗 hash')
  return h
}

/* ---------------- 搜索 ---------------- */

async function search(info) {
  const keyword = String((info && info.keyword) || '').trim()
  if (!keyword) return []
  const page = Math.max(1, num(info.page) || 1)
  const limit = Math.min(50, num(info.limit) || 30)

  const url =
    'https://songsearch.kugou.com/song_search_v2?platform=WebFilter&userid=-1&clientver=2000' +
    '&iscorrection=1&privilege_filter=0&filter=10' +
    '&keyword=' + encodeURIComponent(keyword) +
    '&page=' + page + '&pagesize=' + limit

  const resp = await http(url)
  const body = resp.body || {}
  const list = (body.data && body.data.lists) || []

  return list.map((s) => {
    // 搜索结果里同一首常有多条（不同音质/版本），hash 可能为空，跳过
    const hash = String(s.FileHash || s.HQFileHash || '').toLowerCase()
    return {
      id: hash,
      title: s.SongName || '未知曲目',
      artist: s.SingerName || '未知歌手',
      album: s.AlbumName || '',
      duration: num(s.Duration),
      cover: normCover(s.Image || (s.TransParam && s.TransParam.union_cover) || ''),
      language: '',
      // 8 = 免费，10 = VIP；带上给界面提示用
      privilege: num(s.Privilege),
      raw: s
    }
  }).filter((s) => s.id)
}

/* ---------------- 取流 ---------------- */

/** 我们的档位 → 酷狗的 quality 参数 */
function kgQuality(q) {
  if (q === 'flac' || q === 'flac24bit') return 'flac'
  if (q === '320k') return 320
  return 128
}

/** 老接口：只认 hash，但只有免费曲给地址（VIP 曲 status=2） */
async function legacyUrl(hash) {
  const key = utils.crypto.md5(hash + 'kgcloudv2')
  const url =
    'https://trackercdn.kugou.com/i/v2/?key=' + key +
    '&hash=' + hash + '&appid=1005&pid=2&cmd=25&behavior=play'
  const resp = await http(url)
  const body = resp.body || {}
  const play = Array.isArray(body.url) ? body.url[0] : body.url
  if (body.status === 1 && play) return { url: play, referer: 'https://www.kugou.com/' }
  if (body.status === 2) throw new Error('这首要酷狗会员，先登录再播')
  throw new Error(body.error || '酷狗没有返回可播放的地址')
}

async function musicUrl(info) {
  applyAuth(info && info.auth)
  // 会员标记过期/未知时先补一次：v5 带 token 就能拿整曲，但界面要能标对「会员」
  if (auth.token && !auth.vip) {
    try { await ensureVipInfo(false) } catch (e) {}
  }
  const hash = hashOf(info)
  const mi = (info && info.musicInfo) || info || {}
  /* 宿主（lx-host.url）传给音源的 musicInfo 就是曲目对象本身：字段直接摊在 mi 上
     （album_audio_id / audio_id / album_id / hash …），也有调用方再包一层 raw。
     以前只读 mi.raw.album_audio_id —— 宿主这一路永远是 0，于是每首歌都掉进老接口
     legacyUrl，VIP 曲全被 status=2 拒掉 → 自动换源到网易云试听（30 秒）。 */
  const raw = (mi.raw && typeof mi.raw === 'object') ? mi.raw : mi
  const pick = (...vals) => {
    for (const v of vals) { const n = num(v); if (n) return n }
    return 0
  }
  /* 只认真正的 album_audio_id。搜索结果的 Audioid 是另一个编号：把它当 album_audio_id
     传给 /v5/url，实测（2026-12-18）会拿到别的歌 —— Lemon 变成了一段 110 秒的合唱曲，
     于是"能放、时长不对、歌词候选也对不上"。没有真 album_audio_id 就传 0（传 0 反而正常给整曲）。 */
  const audioId = pick(raw.album_audio_id, raw.albumAudioId, mi.album_audio_id)
  const albumId = audioId ? pick(raw.AlbumID, raw.album_id, raw.albumid, mi.AlbumID, mi.album_id) : 0
  const priv = pick(raw.privilege, raw.Privilege, raw.media_privilege, mi.privilege, mi.Privilege, mi.media_privilege)
  const dur = pick(raw.timelen, raw.time_length, raw.duration, raw.Duration, mi.duration)

  /* 一律先走 /v5/url：实测 2026-12-18 带 token 的账号拿 VIP 曲整首（《Lifeline》
     5,013,212 字节 /《夏日漱石》4,220,783 字节），而且 album_audio_id 传 0 也能取到 ——
     所以没存 album_audio_id 的曲目（猜你喜欢、部分歌单）以前直接掉老接口，是白丢的。 */
  const mid = dev.mid || MID
  const p = {
    album_id: albumId,
    area_code: 1,
    hash,
    ssa_flag: 'is_fromtrack',
    version: 11430,
    page_id: 151369488,
    quality: kgQuality((info && info.type) || '128k'),
    album_audio_id: audioId,
    behavior: 'play',
    pid: 2,
    cmd: 26,
    pidversion: 3001,
    IsFreePart: 0,
    ppage_id: '463467626,350369493,788954147',
    cdnBackup: 1,
    module: '',
    clientver: 11430,
    dfid: dev.dfid || '-',
    mid,
    uuid: '-',
    appid: APPID,
    clienttime: Math.floor(Date.now() / 1000)
  }
  if (auth.token) {
    p.token = auth.token
    p.userid = auth.userid
  }
  p.key = signKey(hash, auth.userid, mid)
  p.signature = signAndroid(p)

  let v5msg = ''
  try {
    const resp = await http('https://trackercdn.kugou.com/v5/url?' + qs(p), {
      headers: { 'x-router': 'trackercdn.kugou.com' }
    })
    const body = resp.body || {}
    const list = body.url || (body.data && body.data.url)
    const play = Array.isArray(list) ? list[0] : list
    if (play) {
      // 未登录时平台给 60 秒试听；登录后给整首。让界面能标出"试听"
      const trial = !auth.token && priv >= 10
      return {
        url: play,
        referer: 'https://www.kugou.com/',
        trial,
        duration: trial ? 60 : dur
      }
    }
    v5msg = String(body.error || body.errmsg || body.msg || body.message || '')
  } catch (e) {
    v5msg = String((e && e.message) || '')
  }

  /* v5 没给地址：老接口再兜一次（免费曲有时还能拿到）；要会员的如实说清 */
  try {
    return await legacyUrl(hash)
  } catch (e) {
    if (/vip|privilege|paid/i.test(v5msg)) {
      throw new Error(auth.token ? '这首是酷狗会员曲，当前账号没被识别为会员，请重新登录或确认会员已开通' : '这首要酷狗会员，请先登录酷狗账号')
    }
    throw new Error(v5msg || (e && e.message) || '酷狗没有返回可播放的地址')
  }
}

/* ---------------- 歌词 ---------------- */

function lyricTitleKey(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[（(【\[].*?[)）】\]]/g, ' ')
    .replace(/\.(mp3|flac|m4a|ape|wav|ogg)$/i, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '')
}
function lyricDurSec(v) {
  const n = num(v)
  if (!n) return 0
  return n > 10000 ? n / 1000 : n
}
/* 酷狗按 hash 搜歌词会搜到别的歌（实测这首返回《June》）。
   候选必须通过两道核对才采用：时长差 ≤10 秒 + 歌名互相包含（忽略括号/符号）。
   hash 搜不到或候选全不达标时，再按「歌名 歌手」关键词搜一次（krcs 的 keyword 参数，
   实测「Lemon 米津玄師」能回官方候选）。 */
function lyricArtistOf(info) {
  const mi = (info && info.musicInfo) || info || {}
  const raw = mi.raw || {}
  return String((info && info.artist) || mi.artist || raw.singer || raw.SingerName || raw.singername || '').trim()
}
function lyricCandidateScore(hit, want) {
  if (!hit || !hit.id || !hit.accesskey) return -1
  const dur = lyricDurSec(hit.duration)
  if (want.duration && dur && Math.abs(dur - want.duration) > 10) return -1
  const title = String((hit && (hit.song || hit.title)) || '')
  const ct = lyricTitleKey(title)
  if (want.title && ct) {
    const wt = lyricTitleKey(want.title)
    if (wt && !(ct.includes(wt) || wt.includes(ct))) return -1
    /* 同名不同版本：要的是录音室版，别拿 Live / 现场 / 伴奏 / 翻唱 / Remix 的歌词顶上 */
    const ver = /(live|现场|演唱会|伴奏|remix|dj|翻唱|cover|纯音乐|instrumental)/i
    if (ver.test(title) && !ver.test(String(want.title || ''))) return -1
  }
  let score = 0
  if (want.duration && dur) score += Math.max(0, 10 - Math.abs(dur - want.duration))
  if (/官方/.test(String(hit.product_from || ''))) score += 4
  return score
}
function pickLyricCandidate(candidates, want) {
  let best = null
  let bestScore = -1
  for (const c of candidates || []) {
    const sc = lyricCandidateScore(c, want)
    if (sc > bestScore) {
      best = c
      bestScore = sc
    }
  }
  return best
}
async function lyric(info) {
  let hash = ''
  try { hash = hashOf(info) } catch (e) {}
  const mi = (info && info.musicInfo) || info || {}
  const raw = mi.raw || {}
  const want = {
    title: String((info && info.title) || mi.title || mi.songname || raw.songname || raw.title || raw.filename || ''),
    artist: lyricArtistOf(info),
    duration: lyricDurSec((info && info.duration) || mi.duration || raw.duration || raw.timelen || raw.time_length)
  }
  let candidates = []
  if (hash) {
    try {
      const found = await http(
        'https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=&duration=&hash=' + hash,
        { timeout: 6000 }
      )
      candidates = ((found.body || {}).candidates || [])
    } catch (e) {}
  }
  let hit = pickLyricCandidate(candidates, want)
  let triedKeyword = false
  if (!hit && want.title) {
    triedKeyword = true
    const kw = [want.title, want.artist].filter(Boolean).join(' ').trim()
    if (kw) {
      try {
        const found2 = await http(
          'https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=' +
            encodeURIComponent(kw) + '&duration=',
          { timeout: 6000 }
        )
        const list2 = ((found2.body || {}).candidates || [])
        if (list2.length) candidates = list2
        hit = pickLyricCandidate(list2, want)
      } catch (e) {}
    }
  }
  if (!hit) {
    throw new Error(
      candidates.length || triedKeyword ? '酷狗没有找到对得上这首歌的歌词' : '酷狗没有这首歌的歌词'
    )
  }

  const dl = await http(
    'https://lyrics.kugou.com/download?ver=1&client=pc' +
    '&id=' + encodeURIComponent(hit.id) +
    '&accesskey=' + encodeURIComponent(hit.accesskey) +
    '&fmt=lrc&charset=utf8',
    { timeout: 8000 }
  )
  const data = dl.body || {}
  if (!data.content) throw new Error('歌词下载失败')
  return { lyric: b64ToText(data.content) }
}

/* ---------------- 封面 ---------------- */

async function pic(info) {
  const mi = (info && info.musicInfo) || {}
  const cover = (mi.cover || (mi.raw && mi.raw.Image) || '').toString()
  if (!cover) throw new Error('这首歌没有封面')
  return cover
}

/** 单张封面（前端渲染后逐张要）：
 *  榜单/歌单落地时只有 hash，条目里没有图；这里按 hash 走 getSongInfo 补一张。
 *  失败返回空串而不是抛错 —— 前端静默保留占位块，翻页回来会再试一次。 */
async function cover(info) {
  const mi = (info && info.musicInfo) || {}
  const direct = httpsImg(String(mi.cover || (mi.raw && mi.raw.Image) || ''))
  if (direct) return direct
  try {
    return await fetchCover(hashOf(mi))
  } catch (e) {
    return ''
  }
}

/* ---------------- 账号 ---------------- */

async function account() {
  if (!auth.token) return { loggedIn: false }
  try {
    await ensureVipInfo(false)
  } catch (e) {}
  const vip = !!(auth.vip || (vipInfo && vipInfo.vip))
  return {
    loggedIn: true,
    /* 酷狗 web 侧的用户信息接口全封了（user/userinfo 回 Access Deny），
       昵称与头像只能在扫码那一次拿到。旧的 token 没有就留空，界面用昵称首字兜底。 */
    nickname: auth.nickname || '',
    avatar: auth.avatar || '',
    userId: auth.userid || '',
    userid: auth.userid || '',
    vip,
    isVip: vip,
    vipLevel: auth.vipLevel || (vip ? 1 : 0),
    vipExpire: auth.vipExpire || '',
    svip: !!auth.svip,
    svipLevel: auth.svipLevel || 0,
    svipExpire: auth.svipExpire || '',
    vipLabel: auth.vipLabel || (vip ? (auth.svip ? 'SVIP' : 'VIP') : ''),
    authPatch: vipPatch()
  }
}

/* ---------------- 扫码登录 ----------------
   状态码：0 过期 / 1 等待扫码 / 2 已扫待确认 / 4 成功（返回 token + userid） */

async function loginStart() {
  const d = await ensureDevice()
  const p = {
    dfid: d.dfid,
    mid: d.mid,
    uuid: '-',
    appid: QR_APPID,
    clientver: CLIENTVER,
    clienttime: Math.floor(Date.now() / 1000),
    type: 1,
    plat: 4,
    // 二维码里装的是酷狗官方这个 H5 地址，扫了才会进它自己的登录流程
    qrcode_txt: 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=' + APPID + '&',
    srcappid: SRCAPPID
  }
  p.signature = signWeb(p)

  const resp = await http('https://login-user.kugou.com/v2/qrcode?' + qs(p))
  const body = resp.body || {}
  const key = body.data && body.data.qrcode
  if (!key) throw new Error(body.error || '没有拿到酷狗二维码')

  return {
    // 宿主统一用 QRCodeLite 画图，这里只给内容
    text: 'https://h5.kugou.com/apps/loginQRCode/html/index.html?qrcode=' + key,
    key,
    hint: '用酷狗音乐 App 扫一扫'
  }
}

async function loginPoll(info) {
  const key = (info && info.key) || ''
  if (!key) return { ok: false, state: 'error', error: '缺少 key' }

  const dv = await ensureDevice()
  const p = {
    dfid: dv.dfid,
    mid: dv.mid,
    uuid: '-',
    appid: QR_APPID_CHECK,
    clientver: CLIENTVER,
    clienttime: Math.floor(Date.now() / 1000),
    plat: 4,
    qrcode: key,
    srcappid: SRCAPPID
  }
  p.signature = signWeb(p)

  const resp = await http('https://login-user.kugou.com/v2/get_userinfo_qrcode?' + qs(p))
  const body = resp.body || {}
  const d = body.data || {}
  const st = Number(d.status)

  if (st === 0) return { ok: true, state: 'expired' }
  if (st === 1) return { ok: true, state: 'pending' }
  if (st === 2) return { ok: true, state: 'scanned' }
  if (st === 4) {
    const token = String(d.token || '')
    const userid = String(d.userid || '')
    if (!token) return { ok: false, state: 'error', error: '扫码成功但没拿到 token' }
    const nickname = d.nickname || d.username || ''
    const vip = num(d.vip_type) > 0
    // 扫码成功响应里若带头像字段就一并留下；没有时界面用昵称首字兜底
    const avatar = String(d.pic || d.user_pic || d.avatar || d.img || '')
    // 设备三件套一起存：以后云歌单 / 我喜欢要靠这枚 token ↔ 设备的绑定
    applyAuth({ token, userid, nickname, vip, avatar, guid: dv.guid, mid: dv.mid, dfid: dv.dfid })
    // 轮询里的 vip_type 不可信：登完立刻查一次真实会员（拿不到就退回轮询结果）
    vipInfo = null
    try { await ensureVipInfo(true) } catch (e) {}
    const finVip = !!auth.vip
    const vipPatchObj = vipPatch() || {}
    // 宿主拿 auth 去持久化（token/userid/nickname/vip/avatar + 会员到期 + guid/mid/dfid）
    return {
      ok: true,
      state: 'done',
      auth: Object.assign({ token, userid, nickname, vip: finVip, avatar, guid: dv.guid, mid: dv.mid, dfid: dv.dfid }, vipPatchObj),
      account: {
        loggedIn: true,
        nickname: nickname,
        avatar: avatar,
        userId: userid,
        userid: userid,
        vip: finVip,
        isVip: finVip,
        vipExpire: auth.vipExpire || '',
        svip: !!auth.svip,
        svipLevel: auth.svipLevel || 0,
        svipExpire: auth.svipExpire || '',
        vipLabel: auth.vipLabel || (finVip ? (auth.svip ? 'SVIP' : 'VIP') : '')
      }
    }
  }
  return { ok: true, state: 'pending', note: 'status ' + st }
}

async function loginStatus() {
  if (!auth.token) return { supported: true, loggedIn: false }
  try { await ensureVipInfo(false) } catch (e) {}
  const vip = !!(auth.vip || (vipInfo && vipInfo.vip))
  return {
    supported: true,
    loggedIn: true,
    nickname: auth.nickname || '',
    avatar: auth.avatar || '',
    userId: auth.userid || '',
    vip,
    isVip: vip,
    vipLevel: auth.vipLevel || (vip ? 1 : 0),
    vipExpire: auth.vipExpire || '',
    svip: !!auth.svip,
    svipLevel: auth.svipLevel || 0,
    svipExpire: auth.svipExpire || '',
    vipLabel: auth.vipLabel || (vip ? (auth.svip ? 'SVIP' : 'VIP') : ''),
    authPatch: vipPatch()
  }
}

async function logout() {
  favListId = ''
  invalidateAccountCache()
  guessCache.day = ''
  guessCache.val = null
  auth = { token: '', userid: '', nickname: '', vip: false, avatar: '', vipExpire: '', svip: false, svipLevel: 0, svipExpire: '', vipLabel: '', vipLevel: 0, vipAt: 0 }
  vipInfo = null
  vipPending = null
  // 设备指纹保留：同一台机器重新扫码还是这组 mid/dfid，不用重复注册
  // 宿主收到 clearCookies 会清掉持久化的那份
  return { ok: true, clearCookies: true }
}

/* ---------------- 首页推荐：排行榜 / 热门精选 ----------------
   每日推荐要登录态，未登录拿不到；榜单是公开的，两条接口实测都通
   （2026-12-14：rank/list 22 个榜、rank/song 给完整 hash + album_audio_id）。
   坑：这两个端点只有 http，https 直接握手失败，所以 Android 侧要在
   network_security_config 里给 mobilecdnbj.kugou.com 放行明文。
*/

/* 酷狗给的封面一串 http://，WebView 里会被 mixed content 拦成破图。
   图片域名（imge/imgs.kugou.com）都支持 TLS，统一升到 https。 */
function httpsImg(u) {
  if (!u) return ''
  return String(u).indexOf('http://') === 0 ? 'https://' + String(u).slice(7) : String(u)
}

/** 封面 URL 统一出口：http→https、{size}→400、去空白。所有列表的 cover 都过这里 */
function normCover(u) {
  return httpsImg(String(u || '').replace(/\{size\}/g, '400')).trim()
}

/* ---------------- 补封面 ----------------
   榜单和歌单接口都不返专辑封面，只有 album_id；而 album/info 在 web 端
   拿不到（mobilecdnbj 直接 fetch failed，m.kugou.com 返回 HTML）。
   唯一能给图的是 getSongInfo，按 hash 一首一次。

   所以只在曲目落地时补前 16 首（横滑第一屏够看），并发 6，带内存缓存：
   同一个 hash 只请求一次，滚回首页不会重新拉。 */

const coverCache = new Map()

function fetchCover(hash) {
  const key = String(hash || '').toLowerCase()
  if (!key) return Promise.resolve('')
  if (coverCache.has(key)) return Promise.resolve(coverCache.get(key))
  return http('https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=' + encodeURIComponent(key))
    .then((resp) => {
      const b = bodyJson(resp)
      const img = normCover(b.album_img || b.imgUrl || '')
      /* 只缓存成功的。以前失败也写了个空串进缓存，那首歌从此永远没封面，
         表现就是「第一次打开一半是占位，之后一直占位」。 */
      if (img) coverCache.set(key, img)
      else coverCache.delete(key)
      return img
    })
    .catch(() => {
      coverCache.delete(key)
      return ''
    })
}

/** 并发 6 补封面；失败的单首留空，前端会用首字母色块兜底。
    跑两轮：首次打开时连接池还没热，头几个请求容易失败，
    单轮的话这几首会一直是占位，直到用户手动刷新。 */
async function fillCovers(list, max) {
  /* 串行补：沙箱里的 request 是单通道中转，6 路并发时后发的几个会被
     前面的大响应挤掉（实测并发下命中率接近 0，串行才是 100%）。
     只补第一屏够看的数量，其余等滚到再说 —— 反正有内存缓存。 */
  const n = Math.min(list.length, max || 8)
  for (let i = 0; i < n; i++) {
    const t = list[i]
    if (!t || t.cover || !t.id) continue
    const c = await fetchCover(t.id)
    if (c) t.cover = c
  }
  return list
}

async function rankList() {
  const resp = await http(
    'http://mobilecdnbj.kugou.com/api/v3/rank/list?apiver=2&plat=0&parentid=0&page=1&pagesize=30'
  )
  const body = bodyJson(resp)
  const info = (body.data && body.data.info) || []
  return info
    .map((r) => ({
      id: 'rank:' + r.rankid,
      name: r.rankname || '榜单',
      intro: r.intro || '',
      cover: httpsImg(String(r.imgurl || r.banner_url || '').replace('{size}', '400')),
      kind: 'rank',
      rankId: r.rankid
    }))
    .filter((r) => r.rankId)
}

/** 榜单曲目 → 和搜索结果同一套 track 结构（musicUrl 靠 raw.album_audio_id 取流） */
function rankToTrack(s) {
  const file = String(s.filename || '')
  const dash = file.indexOf(' - ')
  const author = (s.authors && s.authors[0] && s.authors[0].author_name) || ''
  const cover = normCover(
    s.album_sizable_cover ||
      (s.trans_param && s.trans_param.union_cover) ||
      s.album_cover ||
      s.cover ||
      ''
  )
  return {
    id: String(s.hash || '').toLowerCase(),
    title: s.songname || (dash > 0 ? file.slice(dash + 3) : file) || '未知曲目',
    artist: author || (dash > 0 ? file.slice(0, dash) : '未知歌手'),
    album: s.remark || '',
    duration: num(s.duration),
    cover,
    language: '',
    privilege: num(s.privilege),
    raw: s
  }
}

/* 响应体三种形态都见过：已解析的对象、字符串、只有 bodyBase64。
   rank/info 走的是 m.kugou.com 的 H5 接口，content-type 是 html，拿回来是文本。 */
function bodyJson(resp) {
  const b = resp && resp.body
  if (b && typeof b === 'object') return b
  if (typeof b === 'string' && b.trim()) {
    try { return JSON.parse(b) } catch (e) { return {} }
  }
  if (resp && resp.bodyBase64) {
    try { return JSON.parse(b64ToText(resp.bodyBase64)) } catch (e) { return {} }
  }
  return {}
}

/* 榜单曲目：mobilecdn 的 rank/song 才是真分页接口（page=2 给第 31–60 首、total=500），
   还能直接带 album_sizable_cover 封面，不用再逐首补图。
   旧写法 m.kugou.com/rank/info 写死 page=1，加载更多永远重复同一批。 */
async function rankSongs(rankId, limit, page) {
  const ps = Math.min(50, Math.max(1, num(limit) || 30))
  const p = Math.max(1, num(page) || 1)
  const resp = await http(
    'http://mobilecdn.kugou.com/api/v3/rank/song?rankid=' + encodeURIComponent(rankId) +
      '&page=' + p + '&pagesize=' + ps + '&version=8990'
  )
  const body = bodyJson(resp)
  const info = (body.data && body.data.info) || []
  const total = num(body.data && body.data.total)
  const list = info.map(rankToTrack).filter((t) => t.id)
  return { list, total: total || list.length, page: p, hasMore: total ? p * ps < total : list.length >= ps }
}

/* ---------------- 公开推荐歌单 ----------------
   m.kugou.com 的 H5 歌单页不需要登录也不用签名，一次给 30 个，
   带 specialid / specialname / songcount / imgurl / intro / playcount。

   注意：**账号自己的歌单拿不到**。api/v3/user/playlist 和 get_fav_song
   在 web 端一律回 `Access Deny !!!`，要客户端那一套 gateway 签名 + 加密参数。
   所以这里只做公开推荐，界面上也不能叫「我的歌单」。 */

async function recommendSheets(page) {
  const resp = await http('https://m.kugou.com/plist/index?json=true&page=' + (page || 1))
  const body = bodyJson(resp)
  const info = (body.plist && body.plist.list && body.plist.list.info) || []
  return info
    .map((r) => ({
      id: String(r.specialid || ''),
      name: r.specialname || '推荐歌单',
      intro: r.intro || (r.username ? r.username + ' 创建' : ''),
      cover: httpsImg(String(r.imgurl || '').replace('{size}', '400')),
      count: num(r.songcount),
      playCount: num(r.playcount)
    }))
    .filter((p) => p.id)
}

/** 公开歌单曲目：mobilecdn special/song 是真正认 page 的接口（旧 m.kugou.com/plist/list 忽略 page，
    每页都回同样 10 首）。条目没有 songname/authors，用 filename 拆；封面在 trans_param.union_cover。
    注意：mobilecdn 只有 http（https 证书不匹配），宿主已放开明文。 */
function sheetToTrack(s) {
  const file = String(s.filename || '')
  const dash = file.indexOf(' - ')
  return {
    id: String(s.hash || '').toLowerCase(),
    title: (dash > 0 ? file.slice(dash + 3) : file) || '未知曲目',
    artist: (dash > 0 ? file.slice(0, dash) : '未知歌手'),
    album: s.remark || '',
    duration: num(s.duration),
    cover: normCover((s.trans_param && s.trans_param.union_cover) || s.album_sizable_cover || ''),
    language: '',
    privilege: num(s.privilege),
    raw: s
  }
}

async function sheetTracks(listId, page) {
  const p = Math.max(1, num(page) || 1)
  const ps = 30
  const resp = await http(
    'http://mobilecdn.kugou.com/api/v3/special/song?specialid=' + encodeURIComponent(listId) +
      '&page=' + p + '&pagesize=' + ps + '&version=8990'
  )
  const body = bodyJson(resp)
  const info = (body.data && body.data.info) || []
  const total = num(body.data && body.data.total)
  const list = info.map(sheetToTrack).filter((t) => t.id)
  return { list, total: total || list.length, page: p, hasMore: total ? p * ps < total : list.length >= ps }
}


/* ---------------- 每日推荐 / 热搜（gateway） ---------------- */

function dailyToTrack(s) {
  const cover = httpsImg(
    String((s.trans_param && s.trans_param.union_cover) || s.sizable_cover || '').replace('{size}', '400')
  );
  const artist =
    s.author_name ||
    (Array.isArray(s.singerinfo) && s.singerinfo[0] && s.singerinfo[0].name) ||
    (String(s.filename || '').split(' - ')[0] || '未知歌手');
  return {
    id: String(s.hash || '').toLowerCase(),
    title: s.songname || s.filename || '未知曲目',
    artist,
    album: s.album_name || '',
    duration: num(s.time_length || s.timelength_320 || s.timelength_128 || s.timelength),
    cover,
    language: '',
    privilege: num(s.privilege),
    raw: s
  };
}

async function dailySongs() {
  const resp = await gateway('/everyday_song_recommend', {
    method: 'POST',
    params: { platform: 'android' },
    router: 'everydayrec.service.kugou.com'
  });
  const b = bodyJson(resp);
  const list = (b.data && b.data.song_list) || [];
  return list.map(dailyToTrack).filter((t) => t.id);
}

/** 热搜榜：keywords[*] 带 keyword 与 reason（reason 就是一句话简介，搜索页可显示） */
async function hotKeywords() {
  const resp = await gateway('/api/v3/search/hot_tab', {
    params: { navid: 1, plat: 2 },
    router: 'msearch.kugou.com'
  });
  const b = bodyJson(resp);
  const groups = (b.data && b.data.list) || [];
  const g = groups.find((x) => /热搜榜/.test(x.name || '')) || groups[0];
  return ((g && g.keywords) || [])
    .map((k) => ({ keyword: String((k && k.keyword) || '').trim(), reason: String((k && k.reason) || '').trim() }))
    .filter((x) => x.keyword)
    .slice(0, 12);
}

/* ---------------- 猜你喜欢（酷狗原生 = 私人 FM） ----------------
   POST gateway /v2/personal_recommend（x-router persnfm.service.kugou.com）。
   首次 action=login 拉一队（实测 5 首），带 sizable_cover / author_name / filename。
   按本地日期缓存：每天只拉一次，不推进队列、不发任何反馈。 */
const guessCache = { day: '', val: null }
function localDayKey() {
  const d = new Date()
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate() + ':' + (auth.userid || 'guest')
}
/* 一批只给 5 首；连拉 6 批按 hash 去重到 30 首（实测 3 并发 + 3 串行共 30 首互不重复，约 3 秒）。
   仍然只发 action=login，不发播放/跳过/不喜欢等反馈请求。 */
async function guessBatch() {
  try {
    const body = {
      appid: APPID,
      clienttime: Date.now(),
      mid: dev.mid || MID,
      action: 'login',
      recommend_source_locked: 0,
      song_pool_id: 0,
      callerid: 0,
      m_type: 1,
      platform: 'android',
      area_code: 1,
      remain_songcnt: 0,
      clientver: CLIENTVER,
      is_overplay: 0,
      mode: 'normal',
      fakem: 'ca981cfc583a4c37f28d2d49000013c16a0a'
    }
    if (auth.userid) {
      body.userid = Number(auth.userid)
      body.kguid = Number(auth.userid)
      body.token = auth.token
    }
    const resp = await gateway('/v2/personal_recommend', {
      method: 'POST',
      router: 'persnfm.service.kugou.com',
      data: body
    })
    const b = bodyJson(resp)
    return ((b.data && b.data.song_list) || []).map(dailyToTrack).filter((t) => t.id)
  } catch (e) {
    return []
  }
}
async function guessLike() {
  if (guessCache.day === localDayKey() && guessCache.val) return guessCache.val
  try {
    const seen = new Map()
    const add = (list) => {
      for (const t of list || []) if (t && t.id && !seen.has(t.id)) seen.set(t.id, t)
    }
    const first = await Promise.all([guessBatch(), guessBatch(), guessBatch()])
    first.forEach(add)
    for (let round = 0; round < 3 && seen.size < 30; round++) {
      const more = await guessBatch()
      if (!more.length) break
      add(more)
    }
    const list = Array.from(seen.values()).slice(0, 30)
    if (!list.length) return null
    guessCache.day = localDayKey()
    guessCache.val = { title: '猜你喜欢', items: list }
    return guessCache.val
  } catch (e) {
    return null
  }
}

/** 封面补图（前端按可视区批量要）：只补缓存里还没有的，串行 + 写缓存，失败不缓存 */
async function covers(info) {
  const hashes = Array.isArray(info && info.hashes) ? info.hashes : []
  const out = {}
  for (const h of hashes.slice(0, 30)) {
    const k = String(h || '').toLowerCase()
    if (!k) continue
    if (coverCache.has(k)) {
      out[k] = coverCache.get(k)
      continue
    }
    const c = await fetchCover(k)
    if (c) out[k] = c
  }
  return out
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

/* 统一 sections 协议：每个音源返回自己命名的板块；旧字段保留给桌面旧版渲染兜底 */
async function discovery() {
  const out = { ok: true, sourceId: 'kugou', sourceName: '酷狗音乐', sections: [] };
  // 5 路并行（热搜已从首页去掉，改由搜索页 action hot 单独取），每路单独限时
  const TOP500_ID = 8888;
  const [ranks, daily, recs, picksRes, guess] = await Promise.all([
    within(rankList(), 8000, []),
    within(dailySongs(), 8000, []),
    within(recommendSheets(1), 8000, []),
    within(rankSongs(TOP500_ID, 30, 1), 8000, { list: [], total: 0 }),
    within(guessLike(), 10000, null)
  ]);
  const top = ranks.find((r) => /TOP500/i.test(r.name)) || ranks[0];
  const picks = (picksRes && picksRes.list) || [];

  if (daily.length) out.sections.push({ id: 'daily', title: '每日推荐', hint: '每天更新', kind: 'tracks', items: daily });
  if (picks.length) {
    out.sections.push({
      id: 'picks',
      title: '热门精选',
      hint: top ? top.name + ' · 每天更新' : '',
      kind: 'tracks',
      items: picks
    });
  }
  if (ranks.length) {
    out.sections.push({
      id: 'ranks',
      title: '排行榜',
      kind: 'cards',
      items: ranks.slice(0, 12).map((r) => ({
        id: String(r.rankId),
        name: r.name,
        cover: r.cover,
        intro: r.intro || '榜单',
        kind: 'rank',
        listId: 'rank:' + r.rankId
      }))
    });
  }
  if (recs.length) {
    out.sections.push({
      id: 'recommends',
      title: '推荐歌单',
      kind: 'cards',
      items: recs.slice(0, 12).map((p) => ({
        id: String(p.id),
        name: p.name,
        cover: p.cover,
        intro: p.intro || '',
        count: p.count,
        playCount: p.playCount,
        kind: 'playlist',
        listId: String(p.id)
      }))
    });
  }
  if (guess && guess.items && guess.items.length) out.guess = guess;

  if (!out.sections.length) return { ok: false, error: '酷狗暂时没有取到首页推荐' };

  // 旧字段（桌面旧版 discoveryShelf 还在用）
  if (daily.length) out.daily = daily;
  if (picks.length) out.picks = { title: '热门精选', hint: top ? top.name + ' · 每天更新' : '', list: picks };
  if (ranks.length) {
    out.ranks = ranks.slice(0, 6).map((r) => ({
      id: String(r.rankId),
      name: r.name,
      cover: r.cover,
      intro: r.intro || '榜单',
      kind: 'rank'
    }));
  }
  if (recs.length) out.recommends = recs.slice(0, 6);
  return out;
}

/* ---------------- 账号歌单 / 我喜欢 / 同步喜欢 ----------------
   云歌单接口（cloudlist.service，需要 token 与扫码时的设备绑定一致）：
     列表   POST /v7/get_all_list              x-router cloudlist
     曲目   POST /v4/get_list_all_file         x-router cloudlist（body 必须小写键）
     收藏   GET  /pubsongs/v2/get_other_list_file_nofilt（传 list_create_gid）
     加歌   POST /cloudlist.service/v6/add_song
     删歌   POST /cloudlist.service/v4/delete_songs
   「我喜欢」是系统默认歌单（is_def=2），没有独立红心接口。 */

let favListId = ''
const ownCoverCache = new Map()
let kgListsCache = { at: 0, val: null } // kgAllLists 60s 缓存（登录/退出/加删歌时清）
let likedIdsCache = null // 「我喜欢」id 列表会话缓存
const ownCache = new Map() // 自建歌单 / 我喜欢 全量曲目缓存（已按 sort 升序）
function invalidateAccountCache() {
  kgListsCache = { at: 0, val: null }
  likedIdsCache = null
  ownCache.clear()
  ownCoverCache.clear()
}

/* 云歌单接口按 sort 从大到小返回（新加的在前）；酷狗 App 按 sort 从小到大显示（早加的在前）。
   实测「我喜欢」sort 0..740 升序与 App 逐首一致；相等 / 缺字段时用 fileid 升序兜底。 */
function sortOwnTracks(arr) {
  return arr.slice().sort((a, b) => {
    const ar = (a && a.raw) || {}
    const br = (b && b.raw) || {}
    const as = num(ar.sort)
    const bs = num(br.sort)
    if (as !== bs) return as - bs
    const af = num(ar.fileid != null ? ar.fileid : ar.file_id)
    const bf = num(br.fileid != null ? br.fileid : br.file_id)
    return af - bf
  })
}

function kgFail(b) {
  const code = Number((b && (b.error_code != null ? b.error_code : b.errcode)) || 0)
  const msg = (b && (b.error || b.message)) || ''
  if (code === 20017 || code === 20018) {
    throw new Error('酷狗登录态与这台设备不匹配，请到音源面板退出登录后重新扫码')
  }
  if (code === 20028 || /需要验证/.test(String(msg))) {
    throw new Error('触发酷狗安全验证，请稍后重试，或重新扫码登录')
  }
  if (code === 1002) throw new Error('操作太频繁，请稍后再试')
  throw new Error(msg || '酷狗接口错误' + (code ? '（' + code + '）' : ''))
}

async function kgCloud(path, body, params, headers) {
  const d = requireCloudAuth()
  const resp = await gateway(path, {
    method: 'POST',
    params: Object.assign({ userid: Number(auth.userid), token: auth.token }, params || {}),
    data: body,
    headers: headers || {}
  })
  const b = bodyJson(resp)
  const ok = b && (Number(b.status) === 1 || (b.status == null && Number(b.error_code) === 0))
  if (!ok) kgFail(b)
  return { b, d }
}

/* 云歌单曲目字段：hash / name("歌手 - 标题.mp3") / singerinfo / timelen(ms) / fileid / relate_goods */
function kgCloudTrack(o) {
  if (!o || typeof o !== 'object') return null
  const hash = String(o.hash || o.FileHash || '').toLowerCase()
  if (!hash) return null
  const file = String(o.name || o.filename || o.file_name || '')
  const singers = Array.isArray(o.singerinfo)
    ? o.singerinfo.map((x) => (x && (x.name || x.author_name)) || '').filter(Boolean)
    : []
  const dash = file.lastIndexOf(' - ')
  const artist = (singers.join(' / ') || o.author_name || (dash > 0 ? file.slice(0, dash) : '') || '未知歌手').trim()
  const title = String(o.songname || o.song_name || (dash > 0 ? file.slice(dash + 3) : file) || '未知曲目')
    .replace(/\.(mp3|flac|m4a|ape|wav|ogg)$/i, '')
    .trim()
  const msec = num(o.timelen || o.duration || o.time_length)
  const duration = msec > 10000 ? Math.round(msec / 1000) : msec
  const rawCover = o.cover || (o.trans_param && o.trans_param.union_cover) || ''
  const cover = httpsImg(String(rawCover).replace('{size}', '400'))
  const mix = num(o.mixsongid || o.audio_id || o.album_audio_id || o.add_mixsongid)
  const albumId = num(o.album_id)
  const fileid = num(o.fileid != null ? o.fileid : o.file_id)
  return {
    id: hash,
    title,
    artist,
    album: o.album_name || o.albumname || '',
    duration,
    cover,
    language: '',
    privilege: num(o.privilege != null ? o.privilege : o.media_privilege),
    raw: Object.assign({}, o, {
      hash,
      fileid,
      album_id: albumId,
      mixsongid: mix,
      album_audio_id: mix,
      filename: file,
      songname: title,
      author_name: artist
    })
  }
}

async function kgAllLists() {
  if (kgListsCache.val && Date.now() - kgListsCache.at < 60000) return kgListsCache.val
  const { b } = await kgCloud(
    '/v7/get_all_list',
    { userid: String(auth.userid), token: auth.token, total_ver: 979, type: 2, page: 1, pagesize: 80 },
    { plat: 1 },
    { 'x-router': 'cloudlist.service.kugou.com' }
  )
  const info = Array.isArray(b.data && b.data.info) ? b.data.info : []
  const list = []
  let likeId = ''
  for (const o of info) {
    if (!o || typeof o !== 'object') continue
    const id = String(o.listid != null ? o.listid : o.id != null ? o.id : '')
    if (!id) continue
    const isCollect = Number(o.type) === 1
    const isDef = Number(o.is_def) || 0
    const name = String(o.name || o.listname || '歌单')
    const isFav = isDef === 2 || /^我喜欢|我喜欢的音乐|我的喜欢/.test(name)
    if (isFav) likeId = id
    // 收藏别人的歌单要带创建者 gid 才能读曲目（云副本常是空的）
    const gid = isCollect ? String(o.list_create_gid != null ? o.list_create_gid : o.global_collection_id || '') : ''
    list.push({
      id,
      name,
      cover: httpsImg(String(o.pic || o.imgurl || o.cover || '').replace('{size}', '400')),
      count: num(o.count != null ? o.count : o.source_count != null ? o.source_count : o.songcount),
      isFav,
      isCollect,
      creator: isCollect ? String(o.list_create_username || o.creator_name || '') : '',
      intro: String(o.intro || ''),
      // 自建/默认歌单带 kgown: 前缀，和公开歌单的数字 id 区分开（登录后数字 id 会被误当云歌单）
      listId: isCollect && gid ? 'kgcoll:' + gid : 'kgown:' + id,
      creatorGid: gid,
      kind: 'playlist',
      sourceId: 'kugou',
      sourceName: '酷狗音乐'
    })
  }
  // 自建歌单常没封面：这里只补缓存里已有的，不再阻塞等请求；
  // 缺的由前端按需调 playlistCover（worker 串行 + 缓存首曲封面）
  for (const item of list) {
    if (item.cover || item.isFav || item.isCollect) continue
    const key = auth.userid + ':' + item.id
    if (ownCoverCache.has(key)) item.cover = ownCoverCache.get(key)
  }
  const val = { list, likeId }
  kgListsCache = { at: Date.now(), val }
  return val
}

/** 单个歌单封面兜底（前端对无封面卡片逐个要）：取歌单第一首歌的封面并缓存 */
async function playlistCover(info) {
  const listid = String((info && (info.id || info.listid)) || '').replace(/^kgown:/, '')
  if (!listid) return ''
  const key = auth.userid + ':' + listid
  if (ownCoverCache.has(key)) return ownCoverCache.get(key)
  try {
    // 封面要取「我们列表里真正排第一的那首」（sort 升序，早加的在前），和点进歌单看到的首曲一致。
    // 不能用 kgOwnList(listid, 1, 1)：云接口按 sort 从大到小分页，第一页第一首是最近加的歌，
    // 「我喜欢」就会配上别人（比如封面成了新加的那首），而不是 Pacific Rim。
    // kgOwnAll 翻完全量后按 sort 升序缓存，这里直接取 [0]（点开歌单详情也复用同一份缓存）。
    const songs = await kgOwnAll(listid)
    const c = (songs && songs[0] && songs[0].cover) || ''
    if (c) ownCoverCache.set(key, c)
    return c
  } catch (e) {
    return ''
  }
}

async function playlists() {
  return (await kgAllLists()).list
}

async function kgOwnList(listid, page, pagesize) {
  const ps = pagesize || 300
  const { b } = await kgCloud(
    '/v4/get_list_all_file',
    {
      listid: String(listid),
      userid: String(auth.userid),
      area_code: 1,
      show_relate_goods: 1,
      pagesize: ps,
      allplatform: 1,
      show_cover: 1,
      type: 0,
      token: auth.token,
      page: page || 1
    },
    { plat: 1 },
    { 'x-router': 'cloudlist.service.kugou.com' }
  )
  const info = Array.isArray(b.data && b.data.info) ? b.data.info : []
  return info.map(kgCloudTrack).filter((t) => t && t.id)
}

/* 一次把歌单歌曲翻完（300/页，最多 10 页）再整体按 sort 升序重排并缓存：
   sort 升序后的第一页是最早加的歌（在接口的最后一页），所以首屏也得多翻几页才拿得到全序。
   缓存按账号区分，加/删歌、切账号、退出登录时清掉。 */
async function kgOwnAll(listid) {
  const key = String(auth.userid || '') + ':' + String(listid)
  if (ownCache.has(key)) return ownCache.get(key).slice()
  const out = []
  for (let page = 1; page <= 10; page++) {
    const chunk = await kgOwnList(listid, page, 300)
    out.push(...chunk)
    if (chunk.length < 300) break
  }
  const sorted = sortOwnTracks(out)
  ownCache.set(key, sorted)
  return sorted.slice()
}

async function kgCollectList(gid, page) {
  const d = requireCloudAuth()
  const pagesize = 300
  const resp = await gateway('/pubsongs/v2/get_other_list_file_nofilt', {
    method: 'GET',
    params: {
      userid: Number(auth.userid),
      token: auth.token,
      area_code: 1,
      begin_idx: ((page || 1) - 1) * pagesize,
      plat: 1,
      type: 1,
      mode: 1,
      personal_switch: 1,
      extend_fields: 'abtags,hot_cmt,popularization',
      pagesize,
      global_collection_id: gid
    }
  })
  const b = bodyJson(resp)
  if (!(b && (Number(b.status) === 1 || (b.status == null && Number(b.error_code) === 0)))) kgFail(b)
  const raw = Array.isArray(b.data && b.data.songs) ? b.data.songs : []
  return raw.map(kgCloudTrack).filter((t) => t && t.id)
}

async function kgFavListId() {
  if (favListId) return favListId
  const r = await kgAllLists()
  const fav = r.list.find((p) => p.isFav)
  if (r.likeId) favListId = r.likeId
  else if (fav) favListId = fav.id
  if (!favListId) throw new Error('酷狗账号里没有找到「我喜欢」歌单')
  return favListId
}

async function liked(info) {
  const listid = await kgFavListId()
  if (info && info.idsOnly) {
    if (likedIdsCache) return { ids: likedIdsCache.slice() }
    const tracks = await kgOwnAll(listid)
    likedIdsCache = tracks.map((t) => String(t.id))
    return { ids: likedIdsCache.slice() }
  }
  const page = Math.max(1, num(info && info.page) || 1)
  const limit = 100
  // total 用云歌单 meta 的 count（kgAllLists 有 60s 缓存）；曲目走全量缓存（已按 sort 升序），
  // 首屏只返回前 100 首，但顺序已经和酷狗 App 一致。
  let total = 0
  try {
    const meta = await kgAllLists()
    const fav = meta.list.find((p) => p.isFav)
    total = (fav && fav.count) || 0
  } catch (e) {}
  const tracks = await kgOwnAll(listid)
  if (!total) total = tracks.length
  const start = (page - 1) * limit
  return {
    list: tracks.slice(start, start + limit),
    total,
    hasMore: page * limit < total
  }
}

async function like(info) {
  const listid = Number(await kgFavListId())
  const mi = (info && info.musicInfo) || info || {}
  const raw = mi.raw || (info && info.raw) || {}
  const hash = String((info && info.id) || mi.id || raw.hash || '')
    .replace(/^src:[^:]*:/, '')
    .trim()
    .toLowerCase()
  if (!hash) throw new Error('缺少歌曲 hash')
  const want = !!(info && info.liked)
  const now = Math.floor(Date.now() / 1000)
  if (want) {
    const name = String(raw.title || raw.songname || raw.name || raw.filename || mi.title || info.title || '未知歌曲')
      .replace(/[|,]/g, ' ')
      .slice(0, 60)
    const albumId = num(raw.album_id || (raw.album_info && raw.album_info.album_id))
    const mixId = num(raw.mixsongid || raw.audio_id || raw.album_audio_id || raw.mixsong_id || raw.MixSongID)
    const durRaw = num(raw.duration || raw.timelen || raw.interval || mi.duration)
    const dur = durRaw > 10000 ? Math.round(durRaw / 1000) : durRaw
    await kgCloud(
      '/cloudlist.service/v6/add_song',
      {
        userid: String(auth.userid),
        token: auth.token,
        listid,
        list_ver: 0,
        type: 0,
        slow_upload: 1,
        scene: 'false;null',
        data: [
          {
            number: 1,
            name: name || '未知歌曲',
            hash,
            size: 0,
            sort: 0,
            timelen: dur,
            bitrate: 0,
            album_id: albumId,
            mixsongid: mixId
          }
        ]
      },
      { last_time: now, last_area: 'gztx' }
    )
    invalidateAccountCache()
    return { ok: true, liked: true }
  }
  // 取消喜欢：删歌要 fileid，先从「我喜欢」列表里按 hash 找
  const tracks = await kgOwnAll(listid)
  const hit = tracks.find((t) => String(t.id).toLowerCase() === hash)
  const fileid = hit && hit.raw && num(hit.raw.fileid)
  if (!fileid) throw new Error('酷狗「我喜欢」里没有这首歌，可能已经取消了')
  await kgCloud(
    '/cloudlist.service/v4/delete_songs',
    { listid, userid: String(auth.userid), data: [{ fileid }], type: 0, token: auth.token, list_ver: 0 },
    { last_time: now, last_area: 'gztx' }
  )
  invalidateAccountCache()
  return { ok: true, liked: false }
}

/* ---------------- 分发 ---------------- */

on(EVENT_NAMES.request, (payload) => {
  const { action, info } = payload || {}
  /* 登录态的注入口只有这一个：宿主每次 call 都会带 info.auth。
     以前只在 musicUrl 里 applyAuth，于是重启后 Worker 重建、auth 变量是空的，
     account/loginStatus/discovery 全当未登录 —— 表现就是「登录存不住」。
     放在分发口统一收，任何 action 都吃得到。 */
  applyAuth(info && info.auth)
  switch (action) {
    case 'musicSearch':
      return search(info)
    case 'musicUrl':
      return musicUrl(info)
    case 'lyric':
      return lyric(info)
    case 'pic':
      return pic(info)
    case 'cover':
      return cover(info)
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
    case 'playlistTracks': {
      const lid = String((info && info.id) || '');
      if (lid.indexOf('rank:') === 0) {
        return rankSongs(num(lid.slice(5)), Math.min(50, num(info && info.limit) || 30), info && info.page);
      }
      // 收藏的别人的歌单：列表项带 kgcoll:<list_create_gid>
      if (lid.indexOf('kgcoll:') === 0) {
        return kgCollectList(lid.slice(7), info && info.page);
      }
      // 自己账号下的歌单：列表项带 kgown:<listid>，走云歌单接口读
      if (lid.indexOf('kgown:') === 0) {
        const ownId = lid.slice(6);
        if (auth.token && dev.mid && dev.dfid) {
          return kgOwnAll(ownId)
            .then((all) => {
              const p = Math.max(1, num(info && info.page) || 1);
              const list = all.slice((p - 1) * 100, p * 100);
              return { list, total: all.length, page: p, hasMore: p * 100 < all.length };
            })
            .catch((err) => {
              if (/登录|设备|扫码|验证/.test(String((err && err.message) || ''))) throw err;
              return sheetTracks(ownId, info && info.page);
            });
        }
        return sheetTracks(ownId, info && info.page);
      }
      // 公开歌单（推荐/搜索/榜单页）一律走旧歌单接口，不碰云歌单
      return sheetTracks(lid, info && info.page);
    }
    case 'liked':
      return liked(info)
    case 'like':
      return like(info)
    case 'discovery':
      return discovery()
    case 'hot':
      return hotKeywords()
    case 'covers':
      return covers(info)
    case 'playlistCover':
      return playlistCover(info)
    default:
      throw new Error('不支持的 action：' + action)
  }
})

send(EVENT_NAMES.inited, {
  status: true,
  openDevTools: false,
  sources: {
    kugou: {
      name: '酷狗音乐',
      type: 'music',
      actions: [EVENT_NAMES.request],
      qualitys: ['128k', '320k', 'flac']
    }
  }
})
