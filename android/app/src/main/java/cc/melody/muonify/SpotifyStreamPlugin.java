package cc.melody.muonify;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.protobuf.ByteString;

import java.io.IOException;
import java.io.OutputStream;
import java.security.SecureRandom;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.locks.ReentrantLock;

import com.spotify.Authentication;
import com.spotify.connectstate.Connect;

import xyz.gianlu.librespot.audio.AbsChunkedInputStream;
import xyz.gianlu.librespot.audio.PlayableContentFeeder;
import xyz.gianlu.librespot.audio.decoders.AudioQuality;
import xyz.gianlu.librespot.audio.decoders.VorbisOnlyAudioQuality;
import xyz.gianlu.librespot.core.Session;
import xyz.gianlu.librespot.core.TimeProvider;
import xyz.gianlu.librespot.metadata.TrackId;

/**
 * SpotifyStream —— Spotify 音频解密播放通道（P9 第二步）。
 *
 * Spotify 的音频是 AES 加密的 Ogg Vorbis，Web API 只给元数据不给音频。
 * 这里用 librespot-java（Apache-2.0，整包打在 app/libs/librespot-1.6.5.jar）：
 *   1. 用浏览器授权拿到的 access token 建一个 Session（AP 登录 + AudioKey 协商）
 *   2. PlayableContentFeeder 取流拿到 AES 分块解密的 AbsChunkedInputStream
 *   3. 把解密后的原始 Ogg 字节通过 MediaServer 的 /sp?t=<票据> 交给 <audio>
 *
 * 每次 resolve() 都会真的打开一次流（拿到密钥和前 128KB），
 * 错误在这一步就能变成人话返回给页面；随后 <audio> 发来的 Range 请求只是
 * 在已打开的流上 seek + 读，不再重新协商。
 */
@CapacitorPlugin(name = "SpotifyStream")
public class SpotifyStreamPlugin extends Plugin {

    private static final int MAX_TICKETS = 3;
    private static final long TICKET_TTL_MS = 15 * 60_000L;

    /** 同步建会话/取流很慢（握手 + 取元数据 + AudioKey + 首块），全部丢到单线程里做 */
    private static final ExecutorService POOL = Executors.newSingleThreadExecutor();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final SecureRandom RANDOM = new SecureRandom();

    /* ==================== 会话 ==================== */

    private static final Object SESS_LOCK = new Object();
    private static Session SESSION;

    /** 退出登录或换账号时调用：把旧会话关掉，下次 resolve 用新 token 重建 */
    static void reset() {
        synchronized (SESS_LOCK) {
            closeSessionLocked();
        }
        clearTickets();
    }

    private static void closeSessionLocked() {
        Session s = SESSION;
        SESSION = null;
        if (s != null) {
            try {
                s.close();
            } catch (Throwable ignored) {
            }
        }
    }

    /** 建会话很重（TCP 握手 + AP 登录 + Dealer 建连），只在第一次取流或断线后做 */
    private static Session session(Context ctx, String token) throws Exception {
        synchronized (SESS_LOCK) {
            if (SESSION != null) {
                try {
                    if (SESSION.isValid()) return SESSION;
                } catch (Throwable ignored) {
                }
                closeSessionLocked();
            }
            Session.Configuration conf = new Session.Configuration.Builder()
                    .setCacheEnabled(false)
                    .setStoreCredentials(false)
                    .setRetryOnChunkError(true)
                    .setConnectionTimeout(15000)
                    // 默认是 NTP 对时：UDP 123 被拦时 TimeProvider 会无限递归重试（真机实测卡死），
                    // 手机系统时钟本来就准，直接用系统时间
                    .setTimeSynchronizationMethod(TimeProvider.Method.MANUAL)
                    .build();
            Authentication.LoginCredentials cred = Authentication.LoginCredentials.newBuilder()
                    .setTyp(Authentication.AuthenticationType.AUTHENTICATION_SPOTIFY_TOKEN)
                    .setAuthData(ByteString.copyFromUtf8(token))
                    .build();
            Session s = new Session.Builder(conf)
                    .credentials(cred)
                    .setDeviceName("Muonify")
                    .setDeviceType(Connect.DeviceType.SMARTPHONE)
                    .setPreferredLocale("zh")
                    .create();
            SESSION = s;
            return s;
        }
    }

    /* ==================== 票据 ==================== */

    /** 一条已打开的解密流。HTTP Range 请求共用它，seek 由 lock 串行化。 */
    static final class Ticket {
        final String uri;
        final String codec;
        final String mime;
        final int baseOffset;
        final int total;
        final long createdAt = System.currentTimeMillis();
        private final AbsChunkedInputStream in;
        private final ReentrantLock lock = new ReentrantLock();

        Ticket(String uri, AbsChunkedInputStream in, int baseOffset, int total, String codec, String mime) {
            this.uri = uri;
            this.in = in;
            this.baseOffset = baseOffset;
            this.total = total;
            this.codec = codec;
            this.mime = mime;
        }

        /** 从解密流里取 [start, start+len) 写给 <audio>；按位置 seek，块已缓存的不会重下 */
        void writeTo(OutputStream out, long start, long len) throws IOException {
            lock.lock();
            try {
                in.seek(baseOffset + (int) start);
                byte[] buf = new byte[64 * 1024];
                long remain = len;
                while (remain > 0) {
                    int want = (int) Math.min(buf.length, remain);
                    int n = in.read(buf, 0, want);
                    if (n <= 0) break;
                    out.write(buf, 0, n);
                    remain -= n;
                }
                out.flush();
            } finally {
                lock.unlock();
            }
        }

        void close() {
            try {
                in.close();
            } catch (Throwable ignored) {
            }
        }
    }

    private static final LinkedHashMap<String, Ticket> TICKETS = new LinkedHashMap<>();
    private static final Object TICKET_LOCK = new Object();

    static Ticket findTicket(String id) {
        if (id == null || id.isEmpty()) return null;
        synchronized (TICKET_LOCK) {
            Ticket t = TICKETS.get(id);
            if (t == null) return null;
            if (System.currentTimeMillis() - t.createdAt > TICKET_TTL_MS) {
                TICKETS.remove(id);
                t.close();
                return null;
            }
            return t;
        }
    }

    private static String putTicket(Ticket t) {
        byte[] r = new byte[12];
        RANDOM.nextBytes(r);
        StringBuilder sb = new StringBuilder();
        for (byte b : r) sb.append(String.format(Locale.ROOT, "%02x", b & 0xFF));
        String id = sb.toString();
        synchronized (TICKET_LOCK) {
            // 先清过期的，再按最旧淘汰
            Iterator<Map.Entry<String, Ticket>> it = TICKETS.entrySet().iterator();
            long now = System.currentTimeMillis();
            while (it.hasNext()) {
                Map.Entry<String, Ticket> e = it.next();
                if (now - e.getValue().createdAt > TICKET_TTL_MS) {
                    it.remove();
                    e.getValue().close();
                }
            }
            while (TICKETS.size() >= MAX_TICKETS) {
                Iterator<Map.Entry<String, Ticket>> old = TICKETS.entrySet().iterator();
                if (!old.hasNext()) break;
                Map.Entry<String, Ticket> e = old.next();
                old.remove();
                e.getValue().close();
            }
            TICKETS.put(id, t);
        }
        return id;
    }

    static void clearTickets() {
        synchronized (TICKET_LOCK) {
            for (Ticket t : TICKETS.values()) t.close();
            TICKETS.clear();
        }
    }

    /* ==================== 音质映射 ==================== */

    /**
     * 应用内音质档 → Spotify 三档（Ogg Vorbis 96k / 160k / 320k）。
     * 应用没有单独的「高品 160k」档：128k 走 HIGH（160k，最接近「标准」），
     * 320k 及以上走 VERY_HIGH（320k），并如实报实际档位。
     */
    private static AudioQuality pickQuality(String want) {
        String q = want == null ? "" : want.toLowerCase(Locale.ROOT);
        if (q.isEmpty() || "128k".equals(q)) return AudioQuality.HIGH;
        return AudioQuality.VERY_HIGH;
    }

    private static String parseUri(String raw) {
        String s = raw == null ? "" : raw.trim();
        if (s.isEmpty()) throw new IllegalArgumentException("缺少歌曲 id");
        if (s.startsWith("spotify:")) return s;
        return "spotify:track:" + s;
    }

    /* ==================== 错误翻译 ==================== */

    private static String humanize(Throwable e) {
        String cls = e.getClass().getName();
        String msg = e.getMessage() == null ? "" : e.getMessage();
        if (cls.contains("SpotifyAuthenticationException")) {
            // 这里是 librespot 的 Keyexchange.ErrorCode 名字（BadCredentials / PremiumAccountRequired…）
            String code = msg.toUpperCase(Locale.ROOT);
            if (code.contains("PREMIUM")) return "这个 Spotify 账号不是 Premium，没法解密播放";
            if (code.contains("BADCREDENTIALS") || code.contains("COULDNOTVALIDATE")
                    || code.contains("INVALID") || code.contains("EXPIRED")) {
                return "Spotify 登录已失效，请到音源面板重新授权";
            }
            if (code.contains("TRAVEL")) return "Spotify 账号的地区与当前网络不一致，登录被拒";
            if (code.contains("TRYANOTHERAP") || code.contains("BADCONNECTION")
                    || code.contains("PROTOCOL") || code.contains("CONNECTION")) {
                return "连不上 Spotify 接入点，检查网络后再试";
            }
            return "Spotify 拒绝了这次登录（" + msg + "）";
        }
        if (cls.contains("ContentRestrictedException")) return "这首歌在 Spotify 当前地区受限制";
        if (cls.contains("FeederException")) return "这首歌没有可播放的音频文件（可能需要 Premium）";
        if (cls.contains("UnknownHostException") || cls.contains("ConnectException")
                || cls.contains("SocketTimeoutException") || cls.contains("CdnException")) {
            return "Spotify 音频服务连接失败，检查网络后再试";
        }
        if (cls.contains("InvalidGrant") || msg.contains("invalid_grant")) {
            return "Spotify 登录已失效，请到音源面板重新授权";
        }
        if (cls.contains("NoClassDefFoundError") || cls.contains("ClassNotFoundException")
                || cls.contains("VerifyError") || cls.contains("NoSuchMethodError")) {
            return "Spotify 播放组件在当前系统上没跑起来（" + cls + "）";
        }
        if (!msg.isEmpty()) return "Spotify 播放失败：" + msg;
        return "Spotify 播放失败：" + e.getClass().getSimpleName();
    }

    /* ==================== 插件方法 ==================== */

    private void resolveOnUi(final PluginCall call, final JSObject ret) {
        MAIN.post(() -> call.resolve(ret));
    }

    /** 告诉页面原生通道 + 登录态是否齐了（不建会话，不触网） */
    @PluginMethod
    public void status(final PluginCall call) {
        JSObject ret = new JSObject();
        String token = "";
        try {
            token = SpotifyAuthPlugin.peekToken(getContext());
        } catch (Throwable ignored) {
        }
        ret.put("ok", true);
        ret.put("loggedIn", token != null && !token.isEmpty());
        ret.put("ready", true);
        call.resolve(ret);
    }

    /**
     * 打开一首歌的解密流。
     * 参数：id（trackId 或 spotify:track:xxx）、quality（128k/320k/flac/flac24bit）
     * 返回：{ ok, ticket, path: '/sp?t=...', uri, codec, mime, contentLength, quality:{...}, error }
     */
    @PluginMethod
    public void resolve(final PluginCall call) {
        final String rawId = call.getString("id", "");
        final String want = call.getString("quality", "128k");
        POOL.execute(() -> {
            JSObject ret = new JSObject();
            try {
                Context ctx = getContext();
                String token = SpotifyAuthPlugin.accessToken(ctx);
                if (token == null || token.isEmpty()) {
                    ret.put("ok", false);
                    ret.put("needLogin", true);
                    ret.put("error", "请先在音源面板登录 Spotify");
                    resolveOnUi(call, ret);
                    return;
                }
                String uri = parseUri(rawId);
                TrackId trackId = TrackId.fromUri(uri);
                AudioQuality pick = pickQuality(want);
                Session s = session(ctx, token);
                PlayableContentFeeder.LoadedStream loaded =
                        s.contentFeeder().load(trackId, new VorbisOnlyAudioQuality(pick), true, null);
                AbsChunkedInputStream in = loaded.in.stream();

                // load() 已经把 Spotify 的 167 字节文件头跳过去了，这里再确认一次真正的
                // Ogg/MP3 起点（不假设固定偏移，前 512 字节里找同步字），之后 seek 回去
                int start = in.position();
                byte[] head = new byte[512];
                int got = 0;
                while (got < head.length) {
                    int n = in.read(head, got, head.length - got);
                    if (n <= 0) break;
                    got += n;
                }
                int off = 0;
                for (int i = 0; i + 3 < got; i++) {
                    if (head[i] == 'O' && head[i + 1] == 'g' && head[i + 2] == 'g' && head[i + 3] == 'S') {
                        off = i;
                        break;
                    }
                    if ((head[i] & 0xFF) == 0xFF && (head[i + 1] & 0xE0) == 0xE0) {
                        off = i;
                        break;
                    }
                }
                int base = start + off;
                int size = in.size();
                int total = size - base;
                if (total <= 0) throw new IOException("音频流为空");
                in.seek(base);

                String codec = (got - off >= 4
                        && head[off] == 'O' && head[off + 1] == 'g'
                        && head[off + 2] == 'g' && head[off + 3] == 'S') ? "ogg" : "mp3";
                String mime = "ogg".equals(codec) ? "audio/ogg" : "audio/mpeg";

                Ticket t = new Ticket(uri, in, base, total, codec, mime);
                String ticket = putTicket(t);

                // 页面拿 actual/requested 去查自己的音质标签表，这里只报 id
                String reqNorm = (want == null || want.isEmpty())
                        ? "128k" : want.toLowerCase(Locale.ROOT);
                String actual = "128k".equals(reqNorm) ? "128k" : "320k";
                JSObject q = new JSObject();
                q.put("id", actual);
                q.put("requested", reqNorm);
                q.put("downgraded", !reqNorm.equals(actual));
                q.put("trial", false);
                q.put("trialSeconds", 0);

                ret.put("ok", true);
                ret.put("ticket", ticket);
                ret.put("path", "/sp?t=" + ticket);
                ret.put("uri", uri);
                ret.put("codec", codec);
                ret.put("mime", mime);
                ret.put("contentLength", total);
                ret.put("quality", q);
            } catch (Throwable e) {
                ret.put("ok", false);
                ret.put("error", humanize(e));
            }
            resolveOnUi(call, ret);
        });
    }

    /**
     * 诊断：用给定（或故意写错的）token 走一遍 AP 握手，验证 librespot 的类在本机真的能跑。
     * 不读写登录态、不打开流，只返回 Session 建的成不成立 / 失败原因。
     */
    @PluginMethod
    public void selftest(final PluginCall call) {
        final String token = call.getString("token", "bogus-token-for-selftest");
        POOL.execute(() -> {
            JSObject ret = new JSObject();
            try {
                synchronized (SESS_LOCK) {
                    closeSessionLocked();
                }
                Session s = session(getContext(), token);
                ret.put("ok", true);
                ret.put("username", s.username());
            } catch (Throwable e) {
                ret.put("ok", false);
                ret.put("error", humanize(e));
                ret.put("raw", e.getClass().getSimpleName() + ": " + (e.getMessage() == null ? "" : e.getMessage()));
            }
            resolveOnUi(call, ret);
        });
    }

    /** 页面主动放掉已打开的流（切源 / 退出登录时） */
    @PluginMethod
    public void release(final PluginCall call) {
        Runnable r = () -> {
            clearTickets();
            JSObject ret = new JSObject();
            ret.put("ok", true);
            MAIN.post(() -> call.resolve(ret));
        };
        POOL.execute(r);
    }
}
