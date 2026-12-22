# Muonify Mobile

Muonify 的安卓端。Capacitor 7 套一层 WebView，原生侧管播放服务、通知栏、悬浮歌词和 Spotify 播放。

桌面版在 [kamiao520/muonify](https://github.com/kamiao520/muonify)，两个仓库分开维护。前端从桌面渲染层分叉过来（`app/src`），版本号、发布通道各自独立。

## 目录

```
app/src                     前端源码（html / css / js），移动布局在 css/mobile.css
bridge/                     注入到 WebView 的桥接层
  muonium.js                window.muonium 实现，替代桌面 preload
  lx-shim.js / lx-worker.js / lx-host.js   音源脚本沙箱
  qr.js / ne-party.js       二维码、网易云一起听
sources/                    内置音源脚本（audius / kugou / netease / qq / spotify）
build-web.mjs               把 app/src 拷进 www 并注入桥接层与 CSP 补丁
capacitor.config.json       Capacitor 配置（appId cc.melody.muonify）
android/                    Android 工程
  app/src/main/java/cc/melody/muonify/   原生插件与服务
  app/libs/librespot-1.6.5.jar           Spotify 播放内核
  keys/README.md                         签名钥匙说明（钥匙本身不入仓）
www/                        生成目录，已忽略
```

## 构建

Node 18+、JDK 17+、Android SDK 35。

```bash
npm install
npm run sync      # 生成 www 并同步进 android
npm run release   # 出 release APK
```

机器上没有 Node 时，`www` 和 `android/app/src/main/assets/public` 里已经放着上次的构建产物，直接进 `android/` 跑 `gradlew.bat assembleRelease` 就能出包。改过前端要重新出包，得先把 `www` 拷进 `assets/public`。

`android/local.properties` 不入仓，本机自己指向 SDK，或者设 `ANDROID_HOME`。

## 产物与版本

- 产物在 `android/app/build/outputs/apk/release/app-release.apk`，发布时改名 `Muonify-Android-<version>.apk`
- 版本号在 `android/app/build.gradle`：`versionCode` 每次发版 +1（现在 5），`versionName` 走主.次.修订

## 签名

钥匙怎么备份见 `android/keys/README.md`。`*.jks` 和 `keystore.properties` 已忽略，不进仓库。

钥匙换了只能卸载重装，播放记录和授权会一起丢。真要换，先改包名让新旧版本并存。

## 发版前检查

- `capacitor.config.json` 的 `webContentsDebuggingEnabled` 改成 `false`，否则 adb 连上就能调试 WebView、读 localStorage
- `allowMixedContent` 和 `server.cleartext` 现在是开的，只为了音源和本地媒体服务能用，别再放宽
- 原生侧申请了 `SYSTEM_ALERT_WINDOW`（悬浮歌词）和前台媒体服务权限，删功能时把权限一起收掉

## 许可

`LICENSE`、`NOTICE`。内置音源的来源和许可见 `SOURCES.md`。
