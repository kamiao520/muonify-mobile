// 把 ../app/src 拷进 www，并在所有业务脚本之前插入桥接层。
// 源目录保持纯净：所有安卓相关的注入都发生在 www 副本里。
import { cp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, 'app', 'src');
const www = join(here, 'www');
const bridge = join(here, 'bridge', 'muonium.js');

/* 音源沙箱要跟着一起进包：垫片 + Worker + 宿主 + 二维码 + 内置音源 */
const BRIDGE_EXTRA = ['lx-shim.js', 'lx-worker.js', 'lx-host.js', 'qr.js', 'ne-party.js'];

if (!existsSync(src)) {
  console.error('找不到前端源目录：' + src);
  process.exit(1);
}

await rm(www, { recursive: true, force: true });
await mkdir(www, { recursive: true });
await cp(src, www, { recursive: true });
await mkdir(join(www, 'js'), { recursive: true });
await cp(bridge, join(www, 'js', 'bridge.js'));

for (const f of BRIDGE_EXTRA) {
  await cp(join(here, 'bridge', f), join(www, 'js', f));
}
/* 许可文件：从仓库根拷成 .txt。
   不能直接叫 LICENSE —— Capacitor 的本地服务把「没有扩展名的路径」当成前端路由，
   fetch('LICENSE') 会返回 index.html，关于页就会显示成一坨网页源码。 */
await cp(join(here, 'LICENSE'), join(www, 'LICENSE.txt'));
await cp(join(here, 'NOTICE'), join(www, 'NOTICE.txt'));

// 内置音源单独一个目录，前端 fetch('sources/xxx.js') 读它
await mkdir(join(www, 'sources'), { recursive: true });
await cp(join(here, 'sources'), join(www, 'sources'), { recursive: true });

const indexPath = join(www, 'index.html');
let html = await readFile(indexPath, 'utf8');

// 桥接层必须排在所有业务脚本之前。
// library.js 等模块在顶层就执行 const api = window.muonium，
// 晚一步加载会让它们拿到 undefined，之后所有原生调用静默失效。
const NEEDLE = '<script src="js/util.js"></script>';
if (!html.includes(NEEDLE)) {
  console.error('index.html 里没找到 util.js 的引入，注入失败');
  process.exit(1);
}
if (!html.includes('js/bridge.js')) {
  html = html.replace(NEEDLE, '<script src="js/bridge.js"></script>\n' + NEEDLE);
}

/* 顺序有讲究：
   lx-shim 先加载 —— 网易云一起听的 weapi 要借它的 AES/RSA；
   ne-party 再加载 —— 它只往 window 上挂一个类；
   bridge 最后 —— 它 new 出房间对象，晚一步就拿不到类了。 */
if (!html.includes('js/ne-party.js')) {
  html = html.replace(
    '<script src="js/bridge.js"></script>',
    '<script src="js/lx-shim.js"></script>\n<script src="js/ne-party.js"></script>\n<script src="js/bridge.js"></script>'
  );
}

/* 二维码 + 音源宿主（宿主用到 QRCodeLite，所以排在它后面） */
if (!html.includes('js/qr.js')) {
  html = html.replace(
    '<script src="js/bridge.js"></script>',
    '<script src="js/bridge.js"></script>\n<script src="js/qr.js"></script>\n<script src="js/lx-host.js"></script>'
  );
}

/* 音源沙箱要把脚本当代码跑：Worker 里用 importScripts(blob:) 装载，
   万一 CSP 拦了 blob 还要能退回 eval。这两项只在安卓产物里放开。 */
html = html.replace(
  "script-src 'self' 'unsafe-inline'",
  "script-src 'self' 'unsafe-inline' blob: 'unsafe-eval'"
);

/* 空 favicon：WebView 会自己去要 /favicon.ico，本地服务没有这个文件，
   控制台每次都留一条 404。用一个空 data URI 顶上，日志干净。 */
if (!html.includes('rel="icon"')) {
  html = html.replace('</title>', '</title>\n<link rel="icon" href="data:,">');
}

// 安卓端不需要桌面光标/选中行为，顺手补一个标记类，方便 CSS 分支
// 默认主题可能是 light 或 dark（第一版新装已改默认浅色），两种都要能打上标记
html = html.replace(/<html lang="zh-CN" data-theme="(dark|light)">/, '<html lang="zh-CN" data-theme="$1" data-shell="android">');

// 本地媒体服务是 http://127.0.0.1:<随机端口>，页面 CSP 的 media-src / img-src 里没有它，
// <audio> 和封面会被直接拒绝（控制台报 Refused to load media ... violates CSP）。
// 只在安卓产物里放开，源目录的 CSP 保持原样。
html = html.replace(
  "media-src 'self' media: blob: file: https:",
  "media-src 'self' media: blob: file: https: http://127.0.0.1:*"
);
html = html.replace(
  "img-src 'self' data: media: blob: https:",
  "img-src 'self' data: media: blob: https: http://127.0.0.1:*"
);

// targetSdk 35 在 Android 15+ 强制 edge-to-edge：WebView 会画到状态栏/导航栏底下。
// 只有加上 viewport-fit=cover，env(safe-area-inset-*) 才会给出真实 inset，
// 页面里的安全区 padding 才能生效。
html = html.replace(
  /<meta name="viewport"[^>]*>/,
  '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">'
);

// 调试期把探针带进包，方便在同一台机器上量 WebView 的真实帧率
await writeFile(indexPath, html, 'utf8');

const files = html.length;
console.log(`✓ www 已生成（${files} 字节 html，含 bridge.js）`);
