package cc.melody.muonify;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * SpotifyAuth —— Spotify 浏览器授权（Authorization Code + PKCE）与 token 管理。
 *
 * 为什么不走扫码：Spotify 没有登录二维码，官方给桌面/移动端的都是浏览器授权。
 * 这里不要求用户填 Client ID，默认用 librespot 的公开 client id
 * (65b708073fc0480ea92a077233ca87bd) 和它注册的回环回调 http://127.0.0.1:5588/login；
 * 用户仍可在音源面板手动填自己的 Client ID（回调 http://127.0.0.1:47478/callback）。
 *
 * 授权成功后 refresh_token / access_token 只保存在本机 SharedPreferences，
 * 由 token() 按需刷新后交给音源脚本使用，不写日志、不上传。
 */
@CapacitorPlugin(name = "SpotifyAuth")
public class SpotifyAuthPlugin extends Plugin {

    private static final String PREFS = "muonify_spotify_auth";
    private static final String CLIENT_ID_DEFAULT = "65b708073fc0480ea92a077233ca87bd";
    private static final String REDIRECT_DEFAULT = "http://127.0.0.1:5588/login";
    private static final int PORT_DEFAULT = 5588;
    private static final String REDIRECT_CUSTOM = "http://127.0.0.1:47478/callback";
    private static final int PORT_CUSTOM = 47478;
    private static final String AUTHORIZE_URL = "https://accounts.spotify.com/authorize";
    private static final String TOKEN_URL = "https://accounts.spotify.com/api/token";
    private static final String ME_URL = "https://api.spotify.com/v1/me";
    private static final String SCOPES =
            "streaming user-read-private user-read-email " +
            "playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public " +
            "user-library-read user-library-modify user-follow-read user-follow-modify " +
            "user-read-playback-state user-modify-playback-state user-read-currently-playing " +
            "user-read-recently-played user-top-read app-remote-control";
    private static final long FLOW_TTL_MS = 180_000;

    private static final ExecutorService POOL = Executors.newSingleThreadExecutor();
    private final Object lock = new Object();
    private final SecureRandom random = new SecureRandom();
    private Flow flow;

    private static class Flow {
        String key;
        String state;
        String verifier;
        String clientId;
        String redirectUri;
        int port;
        String path;
        String status = "pending";
        String error = "";
        JSObject account;
        long expiresAt;
        ServerSocket socket;
        Thread thread;
    }

    static class HttpResult {
        int status;
        String body;
    }

    @Override
    public void load() {
        super.load();
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private void resolveOnUi(final PluginCall call, final JSObject ret) {
        if (getActivity() != null) getActivity().runOnUiThread(() -> call.resolve(ret));
        else call.resolve(ret);
    }

    /* ==================== 授权流程 ==================== */

    @PluginMethod
    public void authStart(final PluginCall call) {
        final String reqClientId = call.getString("clientId", "");
        POOL.execute(() -> {
            JSObject ret = new JSObject();
            try {
                String cid = reqClientId == null ? "" : reqClientId.trim();
                boolean custom = !cid.isEmpty() && !CLIENT_ID_DEFAULT.equals(cid);
                if (cid.isEmpty()) cid = CLIENT_ID_DEFAULT;
                int port = custom ? PORT_CUSTOM : PORT_DEFAULT;
                String path = custom ? "/callback" : "/login";
                String redirect = custom ? REDIRECT_CUSTOM : REDIRECT_DEFAULT;

                Flow f = new Flow();
                f.key = randomHex(8);
                f.state = randomHex(16);
                f.verifier = randomVerifier();
                f.clientId = cid;
                f.redirectUri = redirect;
                f.port = port;
                f.path = path;
                f.expiresAt = System.currentTimeMillis() + FLOW_TTL_MS;

                String challenge = base64Url(sha256(f.verifier));
                StringBuilder sb = new StringBuilder(AUTHORIZE_URL);
                sb.append("?client_id=").append(urlEnc(cid));
                sb.append("&response_type=code&redirect_uri=").append(urlEnc(redirect));
                sb.append("&scope=").append(urlEnc(SCOPES));
                sb.append("&code_challenge_method=S256&code_challenge=").append(urlEnc(challenge));
                sb.append("&state=").append(urlEnc(f.state));

                synchronized (lock) {
                    cancelLocked();
                    ServerSocket ss = new ServerSocket();
                    ss.setReuseAddress(true);
                    ss.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port));
                    f.socket = ss;
                    flow = f;
                }
                ret.put("ok", true);
                ret.put("url", sb.toString());
                ret.put("key", f.key);
                ret.put("redirectUri", redirect);
                ret.put("customClientId", custom);

                Thread t = new Thread(() -> listen(f), "SpotifyAuth-Listener");
                f.thread = t;
                t.start();
            } catch (Exception e) {
                ret.put("ok", false);
                ret.put("error", "本地授权端口被占用或无法监听：" + shortMsg(e));
            }
            resolveOnUi(call, ret);
        });
    }

    @PluginMethod
    public void authPoll(final PluginCall call) {
        final String key = call.getString("key", "");
        JSObject ret = new JSObject();
        ret.put("ok", true);
        Flow f;
        synchronized (lock) {
            f = flow;
            if (f == null || key == null || !key.equals(f.key)) {
                ret.put("state", "expired");
                resolveOnUi(call, ret);
                return;
            }
            if ("pending".equals(f.status) && System.currentTimeMillis() > f.expiresAt) {
                f.status = "expired";
                closeSocket(f);
            }
            ret.put("state", f.status);
            ret.put("error", f.error == null ? "" : f.error);
            if (f.account != null) ret.put("account", f.account);
        }
        resolveOnUi(call, ret);
    }

    @PluginMethod
    public void cancel(final PluginCall call) {
        synchronized (lock) {
            Flow f = flow;
            if (f != null && "pending".equals(f.status)) {
                f.status = "expired";
                closeSocket(f);
            }
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        resolveOnUi(call, ret);
    }

    @PluginMethod
    public void logout(final PluginCall call) {
        synchronized (lock) {
            cancelLocked();
        }
        prefs().edit().clear().apply();
        // 播放通道的 Session 绑在旧 token 上，退出登录要一并放掉
        try {
            SpotifyStreamPlugin.reset();
        } catch (Throwable ignored) {
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        resolveOnUi(call, ret);
    }

    @PluginMethod
    public void status(final PluginCall call) {
        SharedPreferences p = prefs();
        String refresh = p.getString("refresh_token", "");
        String access = p.getString("access_token", "");
        boolean logged = !refresh.isEmpty() || !access.isEmpty();
        JSObject ret = new JSObject();
        ret.put("supported", true);
        ret.put("loggedIn", logged);
        if (logged) {
            ret.put("nickname", p.getString("nickname", ""));
            ret.put("avatar", p.getString("avatar", ""));
            ret.put("vip", p.getBoolean("vip", false));
            ret.put("product", p.getString("product", ""));
            ret.put("userId", p.getString("userid", ""));
        }
        resolveOnUi(call, ret);
    }

    @PluginMethod
    public void token(final PluginCall call) {
        final boolean force = Boolean.TRUE.equals(call.getBoolean("force", false));
        POOL.execute(() -> {
            JSObject ret = tokenNow(force);
            resolveOnUi(call, ret);
        });
    }

    @PluginMethod
    public void openUrl(final PluginCall call) {
        JSObject ret = new JSObject();
        String url = call.getString("url", "");
        if (url == null || !(url.startsWith("http://") || url.startsWith("https://"))) {
            ret.put("ok", false);
            ret.put("error", "只允许打开 http/https 链接");
            resolveOnUi(call, ret);
            return;
        }
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            ret.put("ok", true);
        } catch (Exception e) {
            ret.put("ok", false);
            ret.put("error", shortMsg(e));
        }
        resolveOnUi(call, ret);
    }

    /* ==================== 本地回调监听 ==================== */

    private void listen(Flow f) {
        while (true) {
            synchronized (lock) {
                if (flow != f || !"pending".equals(f.status)) return;
            }
            Socket client;
            try {
                f.socket.setSoTimeout(1200);
                client = f.socket.accept();
            } catch (SocketTimeoutException e) {
                continue;
            } catch (Exception e) {
                break;
            }
            try {
                handleBrowser(f, client);
            } catch (Exception e) {
                try {
                    respond(client, 500, page("授权回调处理失败", shortMsg(e)));
                } catch (Exception ignored) {
                }
            } finally {
                try {
                    client.close();
                } catch (Exception ignored) {
                }
            }
            boolean done;
            synchronized (lock) {
                done = !"pending".equals(f.status);
            }
            if (done) break;
        }
        synchronized (lock) {
            if (flow == f && "pending".equals(f.status) && System.currentTimeMillis() > f.expiresAt) {
                f.status = "expired";
            }
        }
    }

    private void handleBrowser(Flow f, Socket client) throws Exception {
        BufferedReader br = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
        String first = br.readLine();
        if (first == null) {
            respond(client, 400, page("请求无效", ""));
            return;
        }
        String[] parts = first.split(" ");
        if (parts.length < 2 || !"GET".equalsIgnoreCase(parts[0])) {
            respond(client, 405, page("只接受 GET", ""));
            return;
        }
        String target = parts[1];
        String path = target;
        String query = "";
        int q = target.indexOf('?');
        if (q >= 0) {
            path = target.substring(0, q);
            query = target.substring(q + 1);
        }
        if (!f.path.equals(path)) {
            respond(client, 404, page("这里没有页面", "请回到刚才的授权页完成登录"));
            return;
        }
        Map<String, String> params = parseQuery(query);
        String err = params.get("error");
        String state = params.get("state");
        String code = params.get("code");

        if (err != null && !err.isEmpty()) {
            String desc = params.get("error_description");
            String msg = desc == null || desc.isEmpty() ? err : desc;
            synchronized (lock) {
                if (flow == f) {
                    f.status = "error";
                    f.error = "Spotify 授权失败：" + msg;
                }
            }
            respond(client, 200, page("授权没有完成", msg));
            return;
        }
        if (state == null || !state.equals(f.state)) {
            synchronized (lock) {
                if (flow == f) {
                    f.status = "error";
                    f.error = "授权回调的 state 不匹配，请重新发起授权";
                }
            }
            respond(client, 400, page("授权校验失败", "state 不匹配，请回到 Muonify 重新发起授权"));
            return;
        }
        if (code == null || code.isEmpty()) {
            respond(client, 400, page("回调缺少授权码", "请重新发起授权"));
            return;
        }

        // 先把 code 换成 token，再回浏览器页：换失败时用户看到的是失败原因，
        // 不会出现「浏览器说授权完成，应用里却报错」的两头话
        String error = exchangeCode(f, code);
        synchronized (lock) {
            if (flow != f) return;
            if (error == null) {
                f.status = "done";
                f.error = "";
            } else {
                f.status = "error";
                f.error = error;
            }
        }
        if (error == null) {
            respond(client, 200, page("授权完成", "可以回到 Muonify 了，这个页面可以关掉。"));
        } else {
            respond(client, 400, page("授权没有完成", error));
        }
    }

    private String exchangeCode(Flow f, String code) {
        try {
            String form = "grant_type=authorization_code" +
                    "&code=" + urlEnc(code) +
                    "&redirect_uri=" + urlEnc(f.redirectUri) +
                    "&client_id=" + urlEnc(f.clientId) +
                    "&code_verifier=" + urlEnc(f.verifier);
            HttpResult r = http(TOKEN_URL, "POST", form, null, 18000);
            JSONObject j = parseJson(r.body);
            if (r.status != 200 || j == null || j.optString("access_token", "").isEmpty()) {
                return "换取 token 失败：" + describeTokenError(r, j);
            }
            String access = j.optString("access_token", "");
            String refresh = j.optString("refresh_token", "");
            long expiresIn = j.optLong("expires_in", 3600);
            long expiresAt = System.currentTimeMillis() + expiresIn * 1000L;
            SharedPreferences.Editor ed = prefs().edit();
            ed.putString("access_token", access);
            if (!refresh.isEmpty()) ed.putString("refresh_token", refresh);
            ed.putLong("expires_at", expiresAt);
            ed.putString("client_id", f.clientId);
            ed.apply();

            JSObject account = fetchProfile(access);
            if (account == null) {
                account = new JSObject();
                account.put("loggedIn", true);
                account.put("nickname", "Spotify 账号");
                account.put("vip", false);
                account.put("product", "");
                account.put("userId", "");
            }
            ed = prefs().edit();
            ed.putString("nickname", account.optString("nickname", ""));
            ed.putString("avatar", account.optString("avatar", ""));
            ed.putBoolean("vip", account.optBoolean("vip", false));
            ed.putString("product", account.optString("product", ""));
            ed.putString("userid", account.optString("userId", ""));
            ed.apply();
            f.account = account;
            // 新登录（或换号）后旧 Session 的 reusable 凭证已不对应，下一次取流重建
            try {
                SpotifyStreamPlugin.reset();
            } catch (Throwable ignored) {
            }
            return null;
        } catch (Exception e) {
            return "授权换 token 出错：" + shortMsg(e);
        }
    }

    private JSObject fetchProfile(String access) {
        try {
            Map<String, String> h = new HashMap<>();
            h.put("Authorization", "Bearer " + access);
            HttpResult r = http(ME_URL, "GET", null, h, 12000);
            if (r.status != 200) return null;
            JSONObject j = parseJson(r.body);
            if (j == null) return null;
            String product = j.optString("product", "");
            String display = j.optString("display_name", "");
            String id = j.optString("id", "");
            String avatar = "";
            JSONArray imgs = j.optJSONArray("images");
            if (imgs != null && imgs.length() > 0) {
                JSONObject img = imgs.optJSONObject(0);
                if (img != null) avatar = img.optString("url", "");
            }
            boolean premium = "premium".equalsIgnoreCase(product);
            JSObject a = new JSObject();
            a.put("loggedIn", true);
            a.put("nickname", !display.isEmpty() ? display : (!id.isEmpty() ? id : "Spotify 账号"));
            a.put("avatar", avatar);
            a.put("vip", premium);
            a.put("vipType", premium ? 1 : 0);
            a.put("product", product);
            a.put("userId", id);
            return a;
        } catch (Exception e) {
            return null;
        }
    }

    private JSObject tokenNow(boolean force) {
        JSObject ret = new JSObject();
        synchronized (lock) {
            SharedPreferences p = prefs();
            String access = p.getString("access_token", "");
            String refresh = p.getString("refresh_token", "");
            long expiresAt = p.getLong("expires_at", 0);
            long now = System.currentTimeMillis();
            if (!force && !access.isEmpty() && now < expiresAt - 60_000L) {
                ret.put("ok", true);
                ret.put("token", access);
                ret.put("expiresAt", expiresAt);
                return ret;
            }
            if (refresh.isEmpty()) {
                ret.put("ok", false);
                ret.put("error", "请先登录 Spotify");
                return ret;
            }
            String cid = p.getString("client_id", CLIENT_ID_DEFAULT);
            try {
                String form = "grant_type=refresh_token" +
                        "&refresh_token=" + urlEnc(refresh) +
                        "&client_id=" + urlEnc(cid);
                HttpResult r = http(TOKEN_URL, "POST", form, null, 18000);
                JSONObject j = parseJson(r.body);
                if (r.status != 200 || j == null || j.optString("access_token", "").isEmpty()) {
                    String desc = describeTokenError(r, j);
                    if (r.status == 400 && j != null && "invalid_grant".equals(j.optString("error", ""))) {
                        p.edit().clear().apply();
                        ret.put("ok", false);
                        ret.put("error", "Spotify 登录已失效，请在音源面板重新授权");
                        return ret;
                    }
                    ret.put("ok", false);
                    ret.put("error", "刷新 Spotify 登录失败：" + desc);
                    return ret;
                }
                String newAccess = j.optString("access_token", "");
                String newRefresh = j.optString("refresh_token", "");
                long expiresIn = j.optLong("expires_in", 3600);
                long newExp = now + expiresIn * 1000L;
                SharedPreferences.Editor ed = p.edit();
                ed.putString("access_token", newAccess);
                if (!newRefresh.isEmpty()) ed.putString("refresh_token", newRefresh);
                ed.putLong("expires_at", newExp);
                ed.apply();
                ret.put("ok", true);
                ret.put("token", newAccess);
                ret.put("expiresAt", newExp);
                return ret;
            } catch (Exception e) {
                ret.put("ok", false);
                ret.put("error", "刷新 Spotify 登录出错：" + shortMsg(e));
                return ret;
            }
        }
    }

    /* ==================== 给原生播放通道（SpotifyStream）用的取 token ==================== */

    private static final Object TOKEN_LOCK = new Object();

    /** 只看本地有没有登录态，不刷新也不触网（SpotifyStream.status 用） */
    static String peekToken(Context ctx) {
        if (ctx == null) return "";
        SharedPreferences p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String access = p.getString("access_token", "");
        if (!access.isEmpty()) return access;
        return p.getString("refresh_token", "");
    }

    /**
     * 取一个可用的 access token，过期就顺手用 refresh_token 换新的。
     * 未登录返回 null；刷新失败抛 IllegalStateException（message 是给人看的原因）。
     */
    static String accessToken(Context ctx) {
        if (ctx == null) return null;
        synchronized (TOKEN_LOCK) {
            SharedPreferences p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String access = p.getString("access_token", "");
            String refresh = p.getString("refresh_token", "");
            long expiresAt = p.getLong("expires_at", 0);
            long now = System.currentTimeMillis();
            if (!access.isEmpty() && now < expiresAt - 60_000L) return access;
            if (refresh.isEmpty()) return null;
            String cid = p.getString("client_id", CLIENT_ID_DEFAULT);
            try {
                String form = "grant_type=refresh_token" +
                        "&refresh_token=" + urlEnc(refresh) +
                        "&client_id=" + urlEnc(cid);
                HttpResult r = http(TOKEN_URL, "POST", form, null, 18000);
                JSONObject j = parseJson(r.body);
                if (r.status != 200 || j == null || j.optString("access_token", "").isEmpty()) {
                    if (r.status == 400 && j != null && "invalid_grant".equals(j.optString("error", ""))) {
                        p.edit().clear().apply();
                        return null;
                    }
                    throw new IllegalStateException("刷新 Spotify 登录失败：" + describeTokenError(r, j));
                }
                String newAccess = j.optString("access_token", "");
                String newRefresh = j.optString("refresh_token", "");
                long newExp = now + j.optLong("expires_in", 3600) * 1000L;
                SharedPreferences.Editor ed = p.edit();
                ed.putString("access_token", newAccess);
                if (!newRefresh.isEmpty()) ed.putString("refresh_token", newRefresh);
                ed.putLong("expires_at", newExp);
                ed.apply();
                return newAccess;
            } catch (IllegalStateException e) {
                throw e;
            } catch (Exception e) {
                throw new IllegalStateException("刷新 Spotify 登录出错：" + shortMsg(e));
            }
        }
    }

    /* ==================== 工具 ==================== */

    private void cancelLocked() {
        Flow f = flow;
        if (f != null) {
            if ("pending".equals(f.status)) f.status = "expired";
            closeSocket(f);
        }
        flow = null;
    }

    private static void closeSocket(Flow f) {
        try {
            if (f.socket != null) f.socket.close();
        } catch (Exception ignored) {
        }
    }

    private static String randomVerifier() {
        String chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
        SecureRandom r = new SecureRandom();
        StringBuilder sb = new StringBuilder(64);
        for (int i = 0; i < 64; i++) sb.append(chars.charAt(r.nextInt(chars.length())));
        return sb.toString();
    }

    private String randomHex(int bytes) {
        byte[] b = new byte[bytes];
        random.nextBytes(b);
        StringBuilder sb = new StringBuilder(bytes * 2);
        for (byte x : b) sb.append(String.format("%02x", x & 0xff));
        return sb.toString();
    }

    private static byte[] sha256(String s) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        return md.digest(s.getBytes(StandardCharsets.UTF_8));
    }

    private static String base64Url(byte[] b) {
        return Base64.encodeToString(b, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    private static String urlEnc(String s) {
        try {
            return URLEncoder.encode(s == null ? "" : s, "UTF-8").replace("+", "%20");
        } catch (Exception e) {
            return "";
        }
    }

    private static Map<String, String> parseQuery(String q) {
        Map<String, String> m = new HashMap<>();
        if (q == null || q.isEmpty()) return m;
        for (String kv : q.split("&")) {
            int i = kv.indexOf('=');
            try {
                if (i < 0) m.put(URLDecoder.decode(kv, "UTF-8"), "");
                else m.put(URLDecoder.decode(kv.substring(0, i), "UTF-8"),
                        URLDecoder.decode(kv.substring(i + 1), "UTF-8"));
            } catch (Exception ignored) {
            }
        }
        return m;
    }

    private static JSONObject parseJson(String s) {
        if (s == null) return null;
        try {
            return new JSONObject(s);
        } catch (Exception e) {
            return null;
        }
    }

    private static String describeTokenError(HttpResult r, JSONObject j) {
        if (j != null) {
            String d = j.optString("error_description", "");
            if (!d.isEmpty()) return d;
            String e = j.optString("error", "");
            if (!e.isEmpty()) return e;
        }
        return "HTTP " + r.status;
    }

    private static String shortMsg(Exception e) {
        String m = e.getMessage();
        return m == null || m.isEmpty() ? e.getClass().getSimpleName() : m;
    }

    private static HttpResult http(String url, String method, String body,
                                   Map<String, String> headers, int timeoutMs) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(timeoutMs);
        conn.setReadTimeout(timeoutMs);
        conn.setInstanceFollowRedirects(true);
        conn.setUseCaches(false);
        conn.setRequestMethod(method);
        conn.setRequestProperty("Accept", "application/json");
        conn.setRequestProperty("User-Agent", "Muonify/1.0 (Android)");
        if (headers != null) {
            for (Map.Entry<String, String> e : headers.entrySet()) {
                conn.setRequestProperty(e.getKey(), e.getValue());
            }
        }
        if (body != null) {
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
            byte[] out = body.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(out.length);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(out);
            }
        }
        HttpResult res = new HttpResult();
        res.status = conn.getResponseCode();
        InputStream is = null;
        try {
            is = res.status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            res.body = is == null ? "" : readAll(is);
        } finally {
            if (is != null) try { is.close(); } catch (Exception ignored) {}
            conn.disconnect();
        }
        return res;
    }

    private static String readAll(InputStream is) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }

    private static void respond(Socket s, int code, String html) throws Exception {
        byte[] b = html.getBytes(StandardCharsets.UTF_8);
        String reason = code == 200 ? "OK" : code == 400 ? "Bad Request" : code == 404 ? "Not Found" : code == 405 ? "Method Not Allowed" : "Error";
        String head = "HTTP/1.1 " + code + " " + reason + "\r\n" +
                "Content-Type: text/html; charset=utf-8\r\n" +
                "Content-Length: " + b.length + "\r\n" +
                "Cache-Control: no-store\r\n" +
                "Connection: close\r\n\r\n";
        OutputStream os = s.getOutputStream();
        os.write(head.getBytes(StandardCharsets.UTF_8));
        os.write(b);
        os.flush();
    }

    private static String page(String title, String detail) {
        StringBuilder sb = new StringBuilder();
        sb.append("<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">")
          .append("<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">")
          .append("<title>").append(esc(title)).append("</title>")
          .append("<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;")
          .append("background:#0a0a0a;color:#f4f4f5;font-family:system-ui,-apple-system,'PingFang SC',sans-serif}")
          .append("main{max-width:420px;padding:32px;text-align:center}h1{font-size:22px;font-weight:600;margin:0 0 12px}")
          .append("p{font-size:14px;line-height:1.6;color:#a3a3a3;margin:0}</style></head><body><main>")
          .append("<h1>").append(esc(title)).append("</h1><p>").append(esc(detail == null ? "" : detail)).append("</p>")
          .append("</main></body></html>");
        return sb.toString();
    }

    private static String esc(String s) {
        if (s == null) return "";
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }
}
