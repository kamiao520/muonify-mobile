package cc.melody.muonify;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.CookieHandler;
import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.CookieStore;
import java.net.HttpCookie;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Http —— 音源沙箱专用的原生 HTTP 通道。
 *
 * 为什么不直接用 WebView 里的 fetch：
 * 1. 页面源是 https://localhost，去请求各家音乐平台会被 CORS 挡掉；
 * 2. 抓不到自定义 UA / Referer，多数平台直接回 403 或空数据；
 * 3. 需要读 Set-Cookie 并长期保存登录态，WebView 的 cookie jar 不归我们管。
 *
 * 这层只做「照单发请求 + 原样回包」，业务判断全在 JS 音源脚本里。
 * 回包统一 base64，避免二进制过 JSON 时被 UTF-8 编码弄坏。
 */
@CapacitorPlugin(name = "Http")
public class HttpPlugin extends Plugin {

    private static final int MAX_BYTES = 8 * 1024 * 1024;
    private static final int MAX_REDIRECT = 6;

    /* 线程池别开太小：启动那一会儿首页会同时拉推荐 / 榜单 / 封面，
       4 条线程容易被大响应占满，用户此刻点播放，取流请求就排队等到超时
       （表现就是刚打开 app 点歌播不了，过一会儿又能播）。 */
    private static final ExecutorService POOL = Executors.newFixedThreadPool(16);

    private PersistentCookieStore cookieStore;
    private SharedPreferences kv;

    @Override
    public void load() {
        cookieStore = new PersistentCookieStore(getContext());
        kv = getContext().getSharedPreferences("muonify_auth", android.content.Context.MODE_PRIVATE);
        // 交给 java.net 的默认 CookieHandler：
        // HttpURLConnection 与 MediaServer 的远程代理都会自动带上 Cookie / 收下 Set-Cookie，
        // 扫码登录后取流就不用每处手动拼 Cookie 头了。
        CookieHandler.setDefault(new CookieManager(cookieStore, CookiePolicy.ACCEPT_ALL));
    }

    /* ==================== 登录态 KV ====================
       为什么不用 cookie 存 token：
       HttpCookie 的构造函数会校验 value 字符集，酷狗那种 base64 风格的 token
       一旦含 '=' ';' 之类就直接抛 IllegalArgumentException，写不进去还不报错
       （调用方 catch 掉了），结果就是「刚扫码显示已登录，重启又变未登录」。
       登录态本来就是宿主自己的键值对，单独放，别跟 cookie 混。
       ==================================================== */

    @PluginMethod
    public void setStore(PluginCall call) {
        String key = call.getString("key");
        String value = call.getString("value", "");
        if (key == null || key.isEmpty()) {
            call.reject("缺少 key");
            return;
        }
        kv.edit().putString(key, value).apply();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void getStore(PluginCall call) {
        String key = call.getString("key");
        JSObject ret = new JSObject();
        ret.put("value", key == null ? "" : kv.getString(key, ""));
        call.resolve(ret);
    }

    @PluginMethod
    public void delStore(PluginCall call) {
        String key = call.getString("key");
        if (key != null) kv.edit().remove(key).apply();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /* ==================== 存储统计 / 清理（设置页） ====================
       安卓端设置页以前把「存储」整段藏掉了，因为只接桌面版的 api.cache。
       网页缓存（WebView 的 app_webview）、临时目录是可再生的；登录态、设置、
       曲库索引不能动 —— 所以只清前者，清完立刻重算体积返回。
       ================================================================ */

    private static long dirSize(File f) {
        if (f == null || !f.exists()) return 0;
        if (f.isFile()) return f.length();
        long total = 0;
        File[] kids = f.listFiles();
        if (kids != null) {
            for (File k : kids) total += dirSize(k);
        }
        return total;
    }

    private static void deleteInside(File f) {
        if (f == null || !f.exists()) return;
        if (f.isFile()) {
            //noinspection ResultOfMethodCallIgnored
            f.delete();
            return;
        }
        File[] kids = f.listFiles();
        if (kids != null) {
            for (File k : kids) {
                if (k.isDirectory()) {
                    deleteInside(k);
                    //noinspection ResultOfMethodCallIgnored
                    k.delete();
                } else {
                    //noinspection ResultOfMethodCallIgnored
                    k.delete();
                }
            }
        }
    }

    private File appDataDir() {
        return new File(getContext().getApplicationInfo().dataDir);
    }

    private File webViewDir() {
        return new File(appDataDir(), "app_webview");
    }

    private static final String[] CACHE_DIR_NAMES = {
            "Cache", "Code Cache", "GPUCache", "HTTP Cache", "Media Cache",
            "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache", "Shared Dictionary", "CacheStorage"
    };

    /** 可清理的 WebView 缓存体积：只数真正会被 cacheClear 清掉的缓存目录，
     *  不把 IndexedDB / Local Storage（曲库、设置）算进「缓存」里，否则点了清理数字不动会误导。 */
    private static long webCacheableSize(File dir, int depth) {
        if (dir == null || !dir.exists() || depth > 5) return 0;
        long total = 0;
        File[] kids = dir.listFiles();
        if (kids == null) return 0;
        for (File k : kids) {
            if (!k.isDirectory()) continue;
            boolean hit = false;
            for (String n : CACHE_DIR_NAMES) {
                if (k.getName().equals(n)) { hit = true; break; }
            }
            if (hit) total += dirSize(k);
            else total += webCacheableSize(k, depth + 1);
        }
        return total;
    }

    private JSObject cacheInfoObj() {
        File data = appDataDir();
        long webAll = dirSize(webViewDir());
        long web = Math.min(webAll, webCacheableSize(webViewDir(), 0));
        long tmp = dirSize(getContext().getCacheDir());
        long filesAll = dirSize(getContext().getFilesDir());
        // 背景库单列：清缓存不会动它，单独展示体积；剩余 filesDir 才算进「曲库与设置」
        long bg = dirSize(new File(getContext().getFilesDir(), "bg"));
        long files = Math.max(0, filesAll - bg);
        long dbs = dirSize(getContext().getDatabasePath("x").getParentFile());
        long prefs = dirSize(new File(data, "shared_prefs"));
        JSObject out = new JSObject();
        out.put("ok", true);
        long total = web + tmp;
        out.put("total", total);
        com.getcapacitor.JSArray groups = new com.getcapacitor.JSArray();
        JSObject g1 = new JSObject();
        g1.put("label", "网页与封面缓存");
        g1.put("bytes", web);
        g1.put("note", "网页资源、封面图、歌词与搜索快照，删了会自动重下");
        groups.put(g1);
        JSObject g2 = new JSObject();
        g2.put("label", "临时文件");
        g2.put("bytes", tmp);
        g2.put("note", "取流与图片的临时文件");
        groups.put(g2);
        out.put("groups", groups);
        com.getcapacitor.JSArray kept = new com.getcapacitor.JSArray();
        JSObject k1 = new JSObject();
        k1.put("label", "曲库与设置");
        k1.put("bytes", (webAll - web) + files + dbs + prefs);
        kept.put(k1);
        if (bg > 64) {
            JSObject k2 = new JSObject();
            k2.put("label", "背景库");
            k2.put("bytes", bg);
            k2.put("note", "导入的背景图片 / 视频，清缓存不会删");
            kept.put(k2);
        }
        out.put("kept", kept);
        return out;
    }

    /** 设置页读占用：只读，不碰任何文件 */
    @PluginMethod
    public void cacheInfo(PluginCall call) {
        try {
            call.resolve(cacheInfoObj());
        } catch (Exception e) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", String.valueOf(e.getMessage()));
            call.resolve(ret);
        }
    }

    /** 一键清缓存：只清网页/临时缓存，不动登录态、设置、曲库索引 */
    @PluginMethod
    public void cacheClear(final PluginCall call) {
        POOL.execute(() -> {
            JSObject out = new JSObject();
            try {
                long before = (long) cacheInfoObj().optLong("total", 0);
                long webBefore = webCacheableSize(webViewDir(), 0);
                // WebView 自带的 HTTP 缓存先让它自己清一次（内存索引 + 磁盘）
                try {
                    if (getBridge() != null && getBridge().getWebView() != null) {
                        getBridge().getWebView().clearCache(true);
                    }
                } catch (Exception ignored) {
                }
                // 再删 app_webview 下的缓存类目录（保留 IndexedDB / Local Storage / Cookies）
                String[] cacheNames = CACHE_DIR_NAMES;
                java.util.ArrayDeque<File> queue = new java.util.ArrayDeque<>();
                File wv = webViewDir();
                if (wv.exists()) queue.add(wv);
                int guard = 0;
                while (!queue.isEmpty() && guard++ < 4000) {
                    File dir = queue.poll();
                    File[] kids = dir.listFiles();
                    if (kids == null) continue;
                    for (File k : kids) {
                        if (!k.isDirectory()) continue;
                        if (k.getName().equals("CacheStorage")) {
                            deleteInside(k);
                            continue;
                        }
                        boolean hit = false;
                        for (String n : cacheNames) {
                            if (k.getName().equals(n)) { hit = true; break; }
                        }
                        if (hit) {
                            deleteInside(k);
                        } else {
                            queue.add(k);
                        }
                    }
                }
                // 临时目录（CacheDir 本身保留，只删里面的文件）
                deleteInside(getContext().getCacheDir());
                long webAfter = webCacheableSize(webViewDir(), 0);
                long after = Math.max(0, webAfter);
                JSObject afterObj = cacheInfoObj();
                out.put("ok", true);
                out.put("freed", Math.max(0, before - (long) afterObj.optLong("total", 0)));
                out.put("after", afterObj);
                out.put("webBefore", webBefore);
                out.put("webAfter", webAfter);
                out.put("tmp", after);
            } catch (Exception e) {
                out.put("ok", false);
                out.put("error", String.valueOf(e.getMessage()));
            }
            if (getActivity() != null) getActivity().runOnUiThread(() -> call.resolve(out));
            else call.resolve(out);
        });
    }

    /* ==================== 请求 ==================== */

    @PluginMethod
    public void request(final PluginCall call) {
        final String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("缺少 url");
            return;
        }

        final String method = String.valueOf(call.getString("method", "GET")).toUpperCase();
        final JSObject headers = call.getObject("headers");
        final String bodyText = call.getString("body");
        final String bodyB64 = call.getString("bodyBase64");
        final JSObject form = call.getObject("form");
        final int timeout = Math.max(1000, Math.min(call.getInt("timeout", 20000), 60000));
        final boolean follow = !Boolean.FALSE.equals(call.getBoolean("followRedirects", true));
        final int maxBytes = Math.max(1024, Math.min(call.getInt("maxBytes", MAX_BYTES), MAX_BYTES));

        POOL.execute(() -> {
            JSObject ret;
            try {
                ret = doRequest(url, method, headers, bodyText, bodyB64, form, timeout, follow, maxBytes);
            } catch (Exception e) {
                ret = new JSObject();
                ret.put("status", 0);
                ret.put("error", String.valueOf(e.getMessage()));
            }
            final JSObject out = ret;
            // Capacitor 的 resolve 在主线程做最稳，避免回调线程里再切
            if (getActivity() != null) getActivity().runOnUiThread(() -> call.resolve(out));
            else call.resolve(out);
        });
    }

    private JSObject doRequest(String url, String method, JSObject headers, String bodyText,
                               String bodyB64, JSObject form, int timeout, boolean follow,
                               int maxBytes) throws Exception {
        byte[] payload = null;
        String contentType = null;

        if (bodyB64 != null && !bodyB64.isEmpty()) {
            payload = Base64.decode(bodyB64, Base64.DEFAULT);
        } else if (form != null) {
            StringBuilder sb = new StringBuilder();
            for (Iterator<String> it = form.keys(); it.hasNext(); ) {
                String k = it.next();
                String v = form.optString(k, "");
                if (sb.length() > 0) sb.append('&');
                sb.append(URLEncoder.encode(k, "UTF-8")).append('=').append(URLEncoder.encode(v, "UTF-8"));
            }
            payload = sb.toString().getBytes(StandardCharsets.UTF_8);
            contentType = "application/x-www-form-urlencoded";
        } else if (bodyText != null) {
            payload = bodyText.getBytes(StandardCharsets.UTF_8);
        }

        String current = url;
        for (int hop = 0; hop <= MAX_REDIRECT; hop++) {
            HttpURLConnection conn = (HttpURLConnection) new URL(current).openConnection();
            /* 连接超时单独收紧：设备网络双栈残缺时（IPv6 不通、只能走 IPv4），
               连接会先等满 timeout 才回落。压到 6s 以内让回落快一点，
               读完整个响应用的仍是调用方给的上限。 */
            conn.setConnectTimeout(Math.min(timeout, 6000));
            conn.setReadTimeout(timeout);
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setRequestMethod(payload == null || "GET".equals(method) ? "GET" : method);

            // 默认 UA 是 Dalvik/…，平台一眼就能认出是爬虫，给个手机浏览器的
            conn.setRequestProperty("User-Agent",
                    "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) "
                            + "Chrome/120.0.0.0 Mobile Safari/537.36");
            conn.setRequestProperty("Accept", "*/*");
            conn.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9");
            boolean hasContentType = false;
            if (headers != null) {
                for (Iterator<String> it = headers.keys(); it.hasNext(); ) {
                    String k = it.next();
                    String v = headers.optString(k, "");
                    if (v == null || v.isEmpty()) continue;
                    if ("content-length".equalsIgnoreCase(k) || "host".equalsIgnoreCase(k)) continue;
                    if ("content-type".equalsIgnoreCase(k)) hasContentType = true;
                    conn.setRequestProperty(k, v);
                }
            }
            if (contentType != null) conn.setRequestProperty("Content-Type", contentType);
            // 调用方没指定才补默认值。以前这里无条件写 application/json，
            // 会把 weapi 的 x-www-form-urlencoded 盖掉 —— 网易云照样回 200，
            // 但 body 是空的，排查了很久。
            else if (payload != null && !hasContentType) {
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            }
            // 自己处理重定向：要拿到最终地址（取流接口 302 到 CDN，真正的 URL 只在 Location 里）
            conn.setRequestProperty("Connection", "close");

            if (payload != null && "GET".equals(method)) {
                // GET 带 body 是非法的，统一按 POST 处理（部分接口就是这么坑）
                conn.setRequestMethod("POST");
            }
            if (payload != null) {
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(payload.length);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(payload);
                }
            }

            int code = conn.getResponseCode();
            String location = conn.getHeaderField("Location");

            boolean redirect = code == 301 || code == 302 || code == 303 || code == 307 || code == 308;
            if (follow && redirect && location != null && !location.isEmpty()) {
                current = new URL(new URL(current), location).toString();
                // 303 与 301/302 的 POST：浏览器都会改成 GET
                if (code == 303 || ((code == 301 || code == 302) && payload != null)) {
                    payload = null;
                    method = "GET";
                }
                conn.disconnect();
                continue;
            }

            JSObject ret = new JSObject();
            ret.put("status", code);
            ret.put("statusMessage", String.valueOf(conn.getResponseMessage()));
            ret.put("url", current);

            JSObject hs = new JSObject();
            for (Map.Entry<String, List<String>> e : conn.getHeaderFields().entrySet()) {
                if (e.getKey() == null) continue;
                StringBuilder sb = new StringBuilder();
                for (String v : e.getValue()) {
                    if (sb.length() > 0) sb.append(", ");
                    sb.append(v);
                }
                hs.put(e.getKey().toLowerCase(), sb.toString());
            }
            ret.put("headers", hs);

            byte[] data;
            try {
                InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
                data = in == null ? new byte[0] : readLimited(in, maxBytes);
            } catch (Exception e) {
                data = new byte[0];
            }
            ret.put("bytes", data.length);
            ret.put("bodyBase64", Base64.encodeToString(data, Base64.NO_WRAP));
            conn.disconnect();
            return ret;
        }

        JSObject ret = new JSObject();
        ret.put("status", 0);
        ret.put("error", "重定向次数过多");
        return ret;
    }

    private static byte[] readLimited(InputStream in, int limit) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream(16384);
        byte[] buf = new byte[16 * 1024];
        int n;
        int total = 0;
        try (InputStream is = in) {
            while ((n = is.read(buf)) > 0) {
                total += n;
                if (total > limit) break;
                bos.write(buf, 0, n);
            }
        }
        return bos.toByteArray();
    }

    /* ==================== Cookie ==================== */

    /** 当前某站点带着的 cookie（给 JS 判断登录态用，不回传具体值以外的东西） */
    @PluginMethod
    public void cookies(PluginCall call) {
        String url = call.getString("url", "https://music.163.com/");
        JSObject ret = new JSObject();
        JSObject map = new JSObject();
        StringBuilder header = new StringBuilder();
        try {
            URI uri = new URI(url);
            List<HttpCookie> list = cookieStore.get(uri);
            for (HttpCookie c : list) {
                map.put(c.getName(), c.getValue());
                if (header.length() > 0) header.append("; ");
                header.append(c.getName()).append('=').append(c.getValue());
            }
        } catch (Exception ignored) {
        }
        ret.put("cookie", header.toString());
        ret.put("map", map);
        call.resolve(ret);
    }

    @PluginMethod
    public void clearCookies(PluginCall call) {
        cookieStore.removeAll();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void setCookie(PluginCall call) {
        String url = call.getString("url", "https://music.163.com/");
        String name = call.getString("name");
        String value = call.getString("value", "");
        if (name == null) {
            call.reject("缺少 name");
            return;
        }
        try {
            HttpCookie c = new HttpCookie(name, value);
            c.setPath("/");
            c.setVersion(0);
            cookieStore.add(new URI(url), c);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject(String.valueOf(e.getMessage()));
        }
    }

    /* ==================== 持久化 CookieStore ==================== */

    /**
     * 落盘的 CookieStore。平台的登录态就是一个 MUSIC_U 之类的 cookie，
     * 跟着进程走会「重启就要重新扫码」，所以序列化到 SharedPreferences。
     * 用 HttpCookie.toString() / HttpCookie.parse() 来序列化，属性（domain/path/expiry）都能保住。
     */
    static final class PersistentCookieStore implements CookieStore {

        private static final String PREF = "muonify_http_cookies";
        private static final String KEY = "items";

        private final SharedPreferences sp;
        private final List<HttpCookie> items = new ArrayList<>();

        PersistentCookieStore(Context ctx) {
            sp = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE);
            for (String line : sp.getString(KEY, "").split("\n")) {
                if (line.isEmpty()) continue;
                try {
                    List<HttpCookie> parsed = HttpCookie.parse(line);
                    if (!parsed.isEmpty()) items.add(parsed.get(0));
                } catch (Exception ignored) {
                }
            }
        }

        private void flush() {
            StringBuilder sb = new StringBuilder();
            long now = System.currentTimeMillis();
            for (HttpCookie c : items) {
                if (c.hasExpired()) continue;
                if (sb.length() > 0) sb.append('\n');
                sb.append(c.toString());
            }
            sp.edit().putString(KEY, sb.toString()).apply();
        }

        @Override
        public synchronized void add(URI uri, HttpCookie cookie) {
            String domain = cookie.getDomain();
            if (domain == null && uri != null && uri.getHost() != null) {
                cookie.setDomain(uri.getHost());
            }
            items.removeIf(c -> c.getName().equalsIgnoreCase(cookie.getName())
                    && String.valueOf(c.getDomain()).equalsIgnoreCase(String.valueOf(cookie.getDomain()))
                    && String.valueOf(c.getPath()).equals(String.valueOf(cookie.getPath())));
            items.add(cookie);
            flush();
        }

        @Override
        public synchronized List<HttpCookie> get(URI uri) {
            List<HttpCookie> out = new ArrayList<>();
            if (uri == null || uri.getHost() == null) return out;
            String host = uri.getHost().toLowerCase();
            String path = uri.getPath() == null ? "/" : uri.getPath();
            for (HttpCookie c : items) {
                if (c.hasExpired()) continue;
                String d = c.getDomain();
                if (d != null) {
                    d = d.toLowerCase();
                    boolean match = host.equals(d) || host.endsWith("." + d);
                    if (!match) continue;
                }
                String p = c.getPath();
                if (p != null && !p.isEmpty() && !path.startsWith(p)) continue;
                out.add(c);
            }
            return out;
        }

        @Override
        public synchronized List<HttpCookie> getCookies() {
            return new ArrayList<>(items);
        }

        @Override
        public synchronized List<URI> getURIs() {
            List<URI> out = new ArrayList<>();
            for (HttpCookie c : items) {
                if (c.getDomain() == null) continue;
                try {
                    out.add(new URI("https://" + c.getDomain()));
                } catch (Exception ignored) {
                }
            }
            return out;
        }

        @Override
        public synchronized boolean remove(URI uri, HttpCookie cookie) {
            boolean ok = items.removeIf(c -> c.getName().equalsIgnoreCase(cookie.getName()));
            if (ok) flush();
            return ok;
        }

        @Override
        public synchronized boolean removeAll() {
            items.clear();
            flush();
            return true;
        }
    }
}
