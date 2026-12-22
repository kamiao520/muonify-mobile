# 音源可用性（P5 · 手机端实测口径）

手机端不跑 Node，音源脚本一律进 **Web Worker 沙箱**，能力由垫片补齐：

| 垫片 | 实现 | 验证 |
| --- | --- | --- |
| `lx.request` | 转给原生 `HttpPlugin`（自定义 UA/Referer、持久 Cookie、跟随重定向、二进制 base64） | 第三方源与内置源的所有请求都过这条线 |
| `lx.utils.crypto.aesEncrypt` | 纯 JS AES-128/192/256（ecb/cbc/ctr + PKCS7） | 与 Node `createCipheriv` 逐字节一致（25 组） |
| `lx.utils.crypto.rsaEncrypt` | 纯 JS RSA 公钥裸加密（PKCS1 no padding，BigInt 模幂） | 与 Node `publicEncrypt` 一致，且能私钥解回原文 |
| `lx.utils.crypto.md5` | 纯 JS MD5 | 与 Node 一致（含中文与 1000 字节长串） |
| `lx.utils.buffer` / `Buffer` | Uint8Array 子类，`from/alloc/concat/toString(hex/base64/binary/utf8)` | 与 Node `Buffer` 同语义 |
| `lx.utils.zlib` | `DecompressionStream` / `CompressionStream` | 环境无此 API 时明确拒绝，不静默 |

`lx.env = 'mobile'`、`lx.version = '2.0.0'`、`currentScriptInfo` 取脚本头部的 `@name/@version` ——
**元信息必须对**：野花源会拿 `currentScriptInfo.version` 去自己的版本接口查能力表，随便填会导致它报「服务器异常」。

## 逐家状态（P6 收尾时更新）

| 平台 | 状态 | 搜索 | 取流 | 歌词 | 登录 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| 网易云音乐 | **可用**（内置 `sources/netease.js`） | ✅ 30 条 | ✅ 128k | ✅ | ✅ 扫码 | 公开 web 接口。VIP 曲只给 45 秒片段，按 `content-length/16000` 反推时长并打 `trial` 标记。 |
| 酷狗音乐 | **可用**（内置 `sources/kugou.js`） | ✅ 30 条 | ✅ 免费曲 | ✅ | — | 搜索 `songsearch.kugou.com/song_search_v2`（免签），取流 `trackercdn.kugou.com/i/v2/`，`key = md5(hash + 'kgcloudv2')`。`Privilege=8` 可放、`=10` 返回 `status:2`，按「要会员」报错。 |
| QQ音乐 | **可用**（内置 `sources/qq.js`） | ⚠️ 4 条 | ✅ 免费曲 | ✅ | — | 搜索只能走 `smartbox_new.fcg`（一次 4 条，无分页），再用 `fcg_play_single_song` 补时长/专辑/封面；取流走 `music.vkey.GetVkey`，VIP 曲 `purl` 为空（errtype 104003）。老的 `client_search_cp` / `search_for_qq_cp` 现在直接 500，`DoSearchForQQMusicDesktop` 不带 sign 回空。 |
| 汽水音乐 | **做不了** | — | — | — | — | `api.qishui.com/luna/pc/search/track` 带全设备参数仍回 **200 + 空 body**，说明要字节的 `X-Argus`/`X-Gorgon` 签名头。那套签名随客户端版本变，逆向进来几天就废，不做。 |
| Spotify | **做不了** | — | — | — | — | 播放要 Widevine DRM，WebView 放不了；只做搜索没意义。真要做得上原生 SDK + OAuth，是另一个项目。 |
| 野花（第三方 LX 源） | 可加载，取流不可达 | ❌ | ❌ | ❌ | ❌ | 原样装载成功（声明 kw/wy/mg/tx/kg），取流指向作者自建中转，本网络不可达。 |

> 一句话：**5 家里 3 家能用**。剩下两家不是「没写」，是平台层面挡着（签名 / DRM），写进去也只能报错。

## 真机数据（一加 PJA110 / Android 16 / 355px 逻辑宽）

| 环节 | 数据 | 说明 |
| --- | --- | --- |
| 沙箱装载 | < 300ms | 一个源一个 Worker，`importScripts(blob:)` 装载脚本 |
| 搜索 30 首 | **389 / 461 / 461ms** | 含一次批量 `song/detail`（补封面，接口不返回 picUrl） |
| 取流（免费曲） | **175ms** | `fee=0/8` 直接给地址，跳过一次 HEAD |
| 取流（VIP 曲） | ~1.6s | 要 HEAD 一次判断是整首还是试听片段 |
| 起播到 `readyState=3` | **930ms** | 经本地 `/sr` 中转，206 + `audio/mpeg` + ID3 头 |
| 歌词 | 888 个节点 | 网易云 LRC，逐行高亮跟播放时间同步 |

VIP 曲只给 45 秒片段：接口一律回 `200 audio/mpeg`，光看类型分不出，
所以按 `content-length / 16000`（128kbps）反推真实时长，明显短于标称时长就打 `trial` 标记，
界面上提示「这首歌只提供试听片段」。

## 已知边界

1. **LX 标准只定义 `musicUrl` / `lyric` / `pic` 三个 action**，搜索是宿主内置的。
   Muonify 把搜索也交给音源，所以内置源额外实现了 `musicSearch / account / loginStart / loginPoll / loginStatus / logout`，
   纯 LX 源在这几个 action 上会如实返回「这个音源不支持搜索」，不会假装能搜。
2. **`.native.cjs` 源跑不了**：它们 `require('fs')/('net')` 或直接读进程信息，WebView 里没有 Node。
   导入时会被标记为「需要 Node 运行时，手机端不支持」，卡片和音源条上都直接显示原因，不会静默失败。
3. 网易云的歌单 / 我喜欢 / 首页推荐需要 `eapi` 加密（AES-ECB + 定长 padding），这一版没做，对应区块在首页不出现。
4. 扫码登录的 **803 成功分支**没法自动化验证（要真人扫码），800/801/802 三种状态都实测过。

## 踩过的坑（都是真机才暴露的）

1. **跨协议重定向**：取流地址是 `https://music.163.com/...` 302 到 `http://m702.music.126.net/...`。
   `HttpURLConnection` 只在同协议内自己跟重定向，跨协议直接放弃 —— 表现是返回 200 但 0 字节，
   `<audio>` 报 `MEDIA_ERR_SRC_NOT_SUPPORTED`。必须手动跟 `Location`。
2. **内置源不会自动更新**：registry 里有就不再落盘，改了半天脚本没生效。改成按内容比对覆盖。
3. **`sources[id].actions` 不是能力白名单**：LX 标准里它永远写 `[request]`，
   拿它拦「不支持搜索」会把自家源也挡掉。只能事后看脚本有没有返回东西。
4. **元信息要对上脚本头**：野花源拿 `currentScriptInfo.version` 去查自己的版本接口，
   `@version` 没解析到就会被判「服务器异常」。
5. **脚本的异步错误会静默逃逸**：它自己的版本检查是「发出去就不管」的 Promise，
   不接 `unhandledrejection`，宿主只能等到 12s 超时，报「音源加载超时」等于什么都没说。


## 复跑命令

```bash
cd m0 && node p5-crypto.test.mjs        # 垫片 vs Node 原生密码学（41 项）
cd m0 && node p5-qr.test.mjs            # 二维码能被 jsQR 解码（8 项）
cd m0 && node p5-stack.test.mjs         # 沙箱 + 内置源，真实网络（12 项）
cd m0 && node p5-thirdparty.test.mjs    # 第三方 LX 源原样装载（6 项）
```
