# Muonify Mobile

Muonify 的安卓端。同一个播放器搬到手机上：Capacitor 7 套一层 WebView，播放、通知栏和桌面歌词走原生。

桌面版在 [kamiao520/muonify](https://github.com/kamiao520/muonify)，两个仓库分开维护。

## 功能

- 本地音乐库：选一个目录，原生扫描标签和内嵌封面
- 在线音源：酷狗、网易云、QQ、汽水、Spotify 五家，也支持 LX 脚本格式
- 逐字歌词：和桌面同一套排版，纯音乐还有节奏画面
- 桌面歌词：系统悬浮窗，压在其他应用上面
- 后台播放：通知栏和锁屏都能控制
- 一起听：网易云房间，或者同一局域网自建中转
- Spotify：内置 librespot 直接播放，不用另开客户端
- 听歌记录：本地统计，按天翻

## 下载

Android 7.0 及以上（minSdk 24）。

安装包在 [Releases](https://github.com/kamiao520/muonify-mobile/releases)，文件名 `Muonify-Android-<版本>.apk`。

APK 没有上架任何商店，安装时系统会提示“未知来源”，允许即可。首次启动要授予媒体读取权限；开桌面歌词还要在系统设置里打开“显示在其他应用上层”。

## 从源码构建

需要 Node 18+、JDK 17+、Android SDK 35。

```bash
npm install
npm run sync      # 生成 www 并同步进 android
npm run release   # 出 release APK
```

产物在 `android/app/build/outputs/apk/release/app-release.apk`。

机器上没有 Node 时，`www` 和 `android/app/src/main/assets/public` 里已经放着上次的构建产物，进 `android/` 跑 `gradlew.bat assembleRelease` 也能出包。改过前端要重新出包，得先把 `www` 拷进 `assets/public`。

`android/local.properties` 不入仓，本机自己指向 SDK，或者设 `ANDROID_HOME`。

## 版本与签名

版本号在 `android/app/build.gradle`：`versionCode` 每次发版 +1（现在 5），`versionName` 走主.次.修订。

签名钥匙的备份说明在 `android/keys/README.md`。`*.jks` 和 `keystore.properties` 不入仓。钥匙换了只能卸载重装，播放记录会一起丢；真要换，先改包名让新旧版本并存。

## 发版前检查

- `capacitor.config.json` 的 `webContentsDebuggingEnabled` 改成 `false`，否则 adb 连上就能调试 WebView、读 localStorage
- `allowMixedContent` 和 `server.cleartext` 现在是开的，只为了音源和本地媒体服务能用，别再放宽
- `SYSTEM_ALERT_WINDOW` 和前台媒体服务权限跟着功能走，删功能时把权限一起收掉

## 许可

`LICENSE`、`NOTICE`。内置音源的来源和许可见 `SOURCES.md`。
