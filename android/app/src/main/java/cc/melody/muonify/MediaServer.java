package cc.melody.muonify;

import android.content.ContentResolver;
import android.content.ContentUris;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.ParcelFileDescriptor;

import java.io.BufferedOutputStream;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.HttpURLConnection;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 本地 HTTP 媒体服务（仅监听 127.0.0.1）。
 *
 * WebView 的 <audio> 读不了 content:// 地址，SAF 的 URI 也没法直接交给它。
 * 这里起一个极小的 HTTP 服务把虚拟路径转成 http 地址，带 Range 支持，
 * 播放器才能拖动进度条、才能做分段请求。
 *
 * 顺带代理 MediaStore 的专辑封面（content://media/external/audio/albumart/<id>）。
 */
final class MediaServer {

    interface Resolver {
        Uri resolve(String vpath);
    }

    private static final int POOL = 4;

    /* 页面源是 https://localhost，本地端点是 http://127.0.0.1:port，
       跨域且属于混合内容。CORS 头 + 放开 mixed content 才能让 <audio> 和 fetch 都通。 */
    private static final String CORS =
            "Access-Control-Allow-Origin: *\r\n"
            + "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n"
            + "Access-Control-Allow-Headers: Range\r\n"
            + "Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n";

    private final ContentResolver cr;
    private final Resolver resolver;
    private final java.io.File bgDir;
    private final ExecutorService workers = Executors.newFixedThreadPool(POOL);

    private ServerSocket socket;
    private Thread acceptor;
    private volatile boolean running;

    MediaServer(ContentResolver cr, Resolver resolver, java.io.File bgDir) {
        this.cr = cr;
        this.resolver = resolver;
        this.bgDir = bgDir;
    }

    /** 绑定随机可用端口，返回实际端口号 */
    int start() throws IOException {
        socket = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
        running = true;
        acceptor = new Thread(this::acceptLoop, "muonify-media");
        acceptor.setDaemon(true);
        acceptor.start();
        return socket.getLocalPort();
    }

    int port() {
        return socket == null ? 0 : socket.getLocalPort();
    }

    void stop() {
        running = false;
        try {
            if (socket != null) socket.close();
        } catch (IOException ignored) {
        }
        workers.shutdownNow();
    }

    private void acceptLoop() {
        while (running) {
            try {
                Socket s = socket.accept();
                workers.execute(() -> handle(s));
            } catch (IOException e) {
                if (!running) return;
            }
        }
    }

    /* ---------------- 请求处理 ---------------- */

    private void handle(Socket s) {
        try (Socket sock = s) {
            sock.setSoTimeout(15000);
            InputStream in = sock.getInputStream();
            OutputStream out = new BufferedOutputStream(sock.getOutputStream(), 64 * 1024);

            String head = readHead(in);
            if (head == null) return;

            String[] lines = head.split("\r\n");
            String[] first = lines[0].split(" ");
            if (first.length < 2) return;

            String method = first[0];
            String target = first[1];

            Map<String, String> headers = new HashMap<>();
            for (int i = 1; i < lines.length; i++) {
                int c = lines[i].indexOf(':');
                if (c > 0) {
                    headers.put(lines[i].substring(0, c).trim().toLowerCase(Locale.ROOT),
                            lines[i].substring(c + 1).trim());
                }
            }

            if ("OPTIONS".equals(method)) {
                out.write(("HTTP/1.1 204 No Content\r\n" + CORS
                        + "Access-Control-Max-Age: 86400\r\nConnection: close\r\n\r\n")
                        .getBytes(StandardCharsets.UTF_8));
                out.flush();
                return;
            }
            if (!"GET".equals(method) && !"HEAD".equals(method)) {
                sendStatus(out, 405, "Method Not Allowed", null, 0);
                return;
            }

            String path = target;
            Map<String, String> query = new HashMap<>();
            int q = target.indexOf('?');
            if (q >= 0) {
                path = target.substring(0, q);
                for (String kv : target.substring(q + 1).split("&")) {
                    int e = kv.indexOf('=');
                    if (e > 0) {
                        query.put(kv.substring(0, e), urlDecode(kv.substring(e + 1)));
                    }
                }
            }

            if ("/a".equals(path)) {
                serveAudio(out, headers, query.get("p"), "HEAD".equals(method));
            } else if ("/sr".equals(path)) {
                // 在线音源取到的地址往往有防盗链（校验 UA / Referer）。
                // <audio> 发请求时带不了这些头，于是走这里中转：只转发 Range，不落盘。
                serveRemote(out, headers, query.get("u"), query.get("r"), "HEAD".equals(method));
            } else if ("/sp".equals(path)) {
                // Spotify：librespot 解密出来的 Ogg/MP3 字节，票据已经打开了流
                serveSpotify(out, headers, query.get("t"), "HEAD".equals(method));
            } else if ("/art".equals(path)) {
                serveAlbumArt(out, query.get("id"));
            } else if ("/c".equals(path)) {
                serveFile(out, query.get("p"));
            } else if ("/bg".equals(path)) {
                // 自定义背景（BgPlugin 导入到 filesDir/bg 的图片/视频）：支持 Range，视频可拖动
                serveBg(out, headers, query.get("p"), "HEAD".equals(method));
            } else {
                sendStatus(out, 404, "Not Found", "text/plain", 0);
            }
            out.flush();
        } catch (Exception ignored) {
        }
    }

    private void serveAudio(OutputStream out, Map<String, String> headers, String vpath, boolean headOnly)
            throws IOException {
        if (vpath == null || vpath.isEmpty()) {
            sendStatus(out, 400, "Bad Request", "text/plain", 0);
            return;
        }
        Uri uri = resolver.resolve(vpath);
        if (uri == null) {
            sendStatus(out, 404, "Not Found", "text/plain", 0);
            return;
        }

        ParcelFileDescriptor pfd = null;
        try {
            pfd = cr.openFileDescriptor(uri, "r");
            if (pfd == null) {
                sendStatus(out, 404, "Not Found", "text/plain", 0);
                return;
            }
            long total = pfd.getStatSize();
            String mime = mimeOf(vpath);

            long start = 0;
            long end = total > 0 ? total - 1 : 0;
            boolean partial = false;

            String range = headers.get("range");
            if (range != null && range.startsWith("bytes=") && total > 0) {
                String spec = range.substring(6).trim();
                int dash = spec.indexOf('-');
                if (dash >= 0) {
                    try {
                        String a = spec.substring(0, dash).trim();
                        String b = spec.substring(dash + 1).trim();
                        if (a.isEmpty()) {
                            // bytes=-N：最后 N 字节
                            long n = Long.parseLong(b);
                            start = Math.max(0, total - n);
                            end = total - 1;
                        } else {
                            start = Long.parseLong(a);
                            if (!b.isEmpty()) end = Long.parseLong(b);
                        }
                        if (start < 0) start = 0;
                        if (end >= total) end = total - 1;
                        if (start > end) {
                            sendStatus(out, 416, "Range Not Satisfiable", "text/plain", 0);
                            return;
                        }
                        partial = true;
                    } catch (NumberFormatException e) {
                        partial = false;
                        start = 0;
                        end = total - 1;
                    }
                }
            }

            long len = total > 0 ? (end - start + 1) : 0;
            StringBuilder sb = new StringBuilder();
            sb.append(partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
            sb.append("Content-Type: ").append(mime).append("\r\n");
            sb.append("Accept-Ranges: bytes\r\n");
            if (total > 0) {
                sb.append("Content-Length: ").append(len).append("\r\n");
                if (partial) {
                    sb.append("Content-Range: bytes ").append(start).append('-').append(end)
                            .append('/').append(total).append("\r\n");
                }
            }
            sb.append(CORS);
            sb.append("Cache-Control: no-store\r\n");
            sb.append("Connection: close\r\n\r\n");
            out.write(sb.toString().getBytes(StandardCharsets.UTF_8));
            if (headOnly || total <= 0) return;

            FileChannel ch = new FileInputStream(pfd.getFileDescriptor()).getChannel();
            ch.position(start);
            byte[] buf = new byte[64 * 1024];
            long remain = len;
            while (remain > 0) {
                int want = (int) Math.min(buf.length, remain);
                ByteBuffer bb = ByteBuffer.wrap(buf, 0, want);
                int n = ch.read(bb);
                if (n <= 0) break;
                out.write(buf, 0, n);
                remain -= n;
            }
            out.flush();
        } catch (Exception e) {
            try {
                sendStatus(out, 500, "Internal Error", "text/plain", 0);
            } catch (IOException ignored) {
            }
        } finally {
            if (pfd != null) try { pfd.close(); } catch (IOException ignored) {}
        }
    }

    /**
     * Spotify 解密流（/sp?t=&lt;票据&gt;）。
     *
     * 票据对应 SpotifyStreamPlugin 里已经打开的 librespot 流：resolve() 时就把密钥和首块
     * 拿到了，这里只按 Range 在流上 seek 再读。拖动进度条时 &lt;audio&gt; 会新开一条 Range 请求，
     * 旧连接由 write 失败自行退出，同一票据的并发读在 Ticket.writeTo 的锁上排队。
     */
    private void serveSpotify(OutputStream out, Map<String, String> headers, String ticketId, boolean headOnly)
            throws IOException {
        SpotifyStreamPlugin.Ticket t = SpotifyStreamPlugin.findTicket(ticketId);
        if (t == null) {
            sendStatus(out, 404, "Not Found", "text/plain", 0);
            return;
        }
        long total = t.total;
        long start = 0;
        long end = total - 1;
        boolean partial = false;
        String range = headers.get("range");
        if (range != null && range.startsWith("bytes=") && total > 0) {
            String spec = range.substring(6).trim();
            int dash = spec.indexOf('-');
            if (dash >= 0) {
                try {
                    String a = spec.substring(0, dash).trim();
                    String b = spec.substring(dash + 1).trim();
                    if (a.isEmpty()) {
                        long n = Long.parseLong(b);
                        start = Math.max(0, total - n);
                        end = total - 1;
                    } else {
                        start = Long.parseLong(a);
                        if (!b.isEmpty()) end = Long.parseLong(b);
                    }
                    if (start < 0) start = 0;
                    if (end >= total) end = total - 1;
                    if (start > end) {
                        sendStatus(out, 416, "Range Not Satisfiable", "text/plain", 0);
                        return;
                    }
                    partial = true;
                } catch (NumberFormatException e) {
                    partial = false;
                    start = 0;
                    end = total - 1;
                }
            }
        }

        long len = total > 0 ? (end - start + 1) : 0;
        StringBuilder sb = new StringBuilder();
        sb.append(partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
        sb.append("Content-Type: ").append(t.mime).append("\r\n");
        sb.append("Accept-Ranges: bytes\r\n");
        sb.append("Content-Length: ").append(len).append("\r\n");
        if (partial) {
            sb.append("Content-Range: bytes ").append(start).append('-').append(end)
                    .append('/').append(total).append("\r\n");
        }
        sb.append(CORS);
        sb.append("Cache-Control: no-store\r\nConnection: close\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.UTF_8));
        if (headOnly) {
            out.flush();
            return;
        }
        try {
            t.writeTo(out, start, len);
        } catch (Exception ignored) {
            // 连接被 <audio> 主动断掉（拖动进度/切歌）属正常，写不进去就结束
        }
    }

    /**
     * 远程音频中转（/sr?u=<编码后的 url>&r=<referer>）。
     *
     * 目的是把「平台鉴权头 + 跟随重定向」这两件事留在原生，交给 &lt;audio&gt; 一个干净的本地地址。
     * 只透传 Range / Accept-Ranges，不缓存整首（一首无损几十 MB，没意义）。
     */
    private void serveRemote(OutputStream out, Map<String, String> headers, String rawUrl,
                             String referer, boolean headOnly) throws IOException {
        if (rawUrl == null || rawUrl.isEmpty()) {
            sendStatus(out, 400, "Bad Request", "text/plain", 0);
            return;
        }

        /* HttpURLConnection 只在同协议内自己跟重定向。音乐平台的取流地址偏偏是
           https 的接口 302 到 http 的 CDN，跨协议时它直接放弃（结果就是浏览器拿不到
           Location、body 为空、<audio> 报 MEDIA_ERR_SRC_NOT_SUPPORTED）。
           所以这里手动跟：拿到 Location 就换地址重来。 */
        String current = rawUrl;
        HttpURLConnection conn = null;
        try {
            for (int hop = 0; hop < 5; hop++) {
                conn = (HttpURLConnection) new URL(current).openConnection();
                conn.setConnectTimeout(12000);
                conn.setReadTimeout(20000);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("User-Agent",
                        "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) "
                                + "Chrome/120.0.0.0 Mobile Safari/537.36");
                conn.setRequestProperty("Accept", "*/*");
                if (referer != null && !referer.isEmpty()) conn.setRequestProperty("Referer", referer);
                String range = headers.get("range");
                if (range != null) conn.setRequestProperty("Range", range);

                int code = conn.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String loc = conn.getHeaderField("Location");
                    conn.disconnect();
                    conn = null;
                    if (loc == null || loc.isEmpty()) break;
                    current = new URL(new URL(current), loc).toString();
                    continue;
                }

                String type = conn.getContentType();
                long len = conn.getContentLengthLong();
                String contentRange = conn.getHeaderField("Content-Range");

                String typeLower = type == null ? "" : type.toLowerCase(Locale.ROOT);
                /* HLS 清单不喂给 <audio>：WebView 的 <audio> 不认 m3u8，几百字节文本
                   吐过去只会让它卡着或报一个看不懂的解码错。明确回 415，播放器侧也有对应文案。 */
                boolean hls = typeLower.contains("mpegurl") || typeLower.contains("m3u8");
                if (hls) {
                    sendStatus(out, 415, "Unsupported Media Type (HLS)", "text/plain", 0);
                    return;
                }

                /* 没版权 / 需要会员时，平台会跳到一张 HTML 下载页并回 200。
                   这种包不能喂给 <audio>，直接判 404，让播放器立刻报错而不是干等。 */
                boolean html = typeLower.startsWith("text/html");
                if (code >= 400 || html) {
                    sendStatus(out, 404, "Not Found", "text/plain", 0);
                    return;
                }

                StringBuilder sb = new StringBuilder();
                sb.append("HTTP/1.1 ").append(code == 206 ? "206 Partial Content" : "200 OK").append("\r\n");
                sb.append("Content-Type: ").append(type == null ? "audio/mpeg" : type).append("\r\n");
                sb.append("Accept-Ranges: bytes\r\n");
                if (len > 0) sb.append("Content-Length: ").append(len).append("\r\n");
                if (contentRange != null) sb.append("Content-Range: ").append(contentRange).append("\r\n");
                sb.append(CORS);
                sb.append("Cache-Control: no-store\r\nConnection: close\r\n\r\n");
                out.write(sb.toString().getBytes(StandardCharsets.UTF_8));
                if (headOnly) {
                    out.flush();
                    return;
                }

                InputStream in = conn.getInputStream();
                if (in == null) {
                    out.flush();
                    return;
                }
                byte[] buf = new byte[64 * 1024];
                int n;
                try (InputStream is = in) {
                    while ((n = is.read(buf)) > 0) {
                        out.write(buf, 0, n);
                    }
                }
                out.flush();
                return;
            }
            sendStatus(out, 502, "Bad Gateway", "text/plain", 0);
        } catch (Exception e) {
            try {
                sendStatus(out, 502, "Bad Gateway", "text/plain", 0);
            } catch (IOException ignored) {
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** MediaStore 专辑封面。
     *
     * content://media/external/audio/albumart/<id> 在 API 29 之后已经废弃（返回 404），
     * 现在要拿音频文件的 content URI 再用 loadThumbnail。这里按 album_id 找到同专辑的
     * 一首歌，取它的缩略图 —— 系统对同一专辑的缩略图是共用的。
     */
    private void serveAlbumArt(OutputStream out, String id) throws IOException {
        if (id == null || id.isEmpty()) {
            sendStatus(out, 400, "Bad Request", "text/plain", 0);
            return;
        }
        byte[] data = null;
        Cursor c = null;
        try {
            c = cr.query(
                    android.provider.MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                    new String[]{android.provider.MediaStore.Audio.Media._ID},
                    "album_id=?", new String[]{id}, null);
            String audioId = null;
            if (c != null && c.moveToFirst()) audioId = c.getString(0);
            if (audioId != null) {
                Uri audioUri = ContentUris.withAppendedId(
                        android.provider.MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                        Long.parseLong(audioId));
                Bitmap bmp = cr.loadThumbnail(audioUri, new android.util.Size(512, 512), null);
                if (bmp != null) {
                    java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                    bmp.compress(Bitmap.CompressFormat.JPEG, 88, bos);
                    data = bos.toByteArray();
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (c != null) c.close();
        }

        if (data == null) {
            sendStatus(out, 404, "Not Found", "image/jpeg", 0);
            return;
        }
        out.write(("HTTP/1.1 200 OK\r\nContent-Type: image/jpeg"
                + "\r\nContent-Length: " + data.length
                + "\r\n" + CORS
                + "Cache-Control: max-age=86400\r\nConnection: close\r\n\r\n")
                .getBytes(StandardCharsets.UTF_8));
        out.write(data);
        out.flush();
    }

    /** 本地文件（封面落盘后的 jpg/png） */
    private static String bgMime(String name) {
        String p = name.toLowerCase(Locale.ROOT);
        if (p.endsWith(".mp4") || p.endsWith(".m4v")) return "video/mp4";
        if (p.endsWith(".webm")) return "video/webm";
        if (p.endsWith(".mov")) return "video/quicktime";
        if (p.endsWith(".mkv")) return "video/x-matroska";
        if (p.endsWith(".ogv")) return "video/ogg";
        if (p.endsWith(".3gp")) return "video/3gpp";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".webp")) return "image/webp";
        if (p.endsWith(".gif")) return "image/gif";
        if (p.endsWith(".bmp")) return "image/bmp";
        return "image/jpeg";
    }

    /** 背景文件：只允许 bg 目录下的纯文件名（防目录穿越），按扩展名给 MIME，支持 Range */
    private void serveBg(OutputStream out, Map<String, String> headers, String name, boolean headOnly)
            throws IOException {
        if (name == null || name.isEmpty() || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0
                || name.contains("..") || bgDir == null) {
            sendStatus(out, 400, "Bad Request", "text/plain", 0);
            return;
        }
        java.io.File f = new java.io.File(bgDir, name);
        if (!f.isFile()) {
            sendStatus(out, 404, "Not Found", "text/plain", 0);
            return;
        }
        long total = f.length();
        String mime = bgMime(name);
        long start = 0;
        long end = total > 0 ? total - 1 : 0;
        boolean partial = false;
        String range = headers.get("range");
        if (range != null && range.startsWith("bytes=") && total > 0) {
            String spec = range.substring(6).trim();
            int dash = spec.indexOf('-');
            if (dash >= 0) {
                try {
                    String a = spec.substring(0, dash).trim();
                    String b = spec.substring(dash + 1).trim();
                    if (a.isEmpty()) {
                        long n = Long.parseLong(b);
                        start = Math.max(0, total - n);
                        end = total - 1;
                    } else {
                        start = Long.parseLong(a);
                        if (!b.isEmpty()) end = Long.parseLong(b);
                    }
                    if (start < 0) start = 0;
                    if (end >= total) end = total - 1;
                    if (start > end) {
                        sendStatus(out, 416, "Range Not Satisfiable", "text/plain", 0);
                        return;
                    }
                    partial = true;
                } catch (NumberFormatException ignored) {
                    start = 0;
                    end = total - 1;
                    partial = false;
                }
            }
        } else if (range != null) {
            start = 0;
            end = total - 1;
        }
        long len = end - start + 1;
        if (len < 0) len = 0;
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(partial ? "206 Partial Content" : "200 OK").append("\r\n");
        sb.append("Content-Type: ").append(mime).append("\r\n");
        sb.append("Content-Length: ").append(len).append("\r\n");
        sb.append("Accept-Ranges: bytes\r\n");
        if (partial) sb.append("Content-Range: bytes ").append(start).append("-").append(end)
                .append("/").append(total).append("\r\n");
        sb.append(CORS);
        sb.append("Cache-Control: max-age=3600\r\nConnection: close\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.UTF_8));
        if (headOnly) return;
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r")) {
            raf.seek(start);
            byte[] buf = new byte[64 * 1024];
            long left = len;
            while (left > 0) {
                int n = raf.read(buf, 0, (int) Math.min(buf.length, left));
                if (n <= 0) break;
                out.write(buf, 0, n);
                left -= n;
            }
        }
    }

    private void serveFile(OutputStream out, String path) throws IOException {
        if (path == null) {
            sendStatus(out, 400, "Bad Request", "text/plain", 0);
            return;
        }
        java.io.File f = new java.io.File(path);
        if (!f.isFile()) {
            sendStatus(out, 404, "Not Found", "text/plain", 0);
            return;
        }
        byte[] data;
        try (InputStream is = new FileInputStream(f)) {
            data = readAll(is);
        }
        out.write(("HTTP/1.1 200 OK\r\nContent-Type: " + guessImage(data)
                + "\r\nContent-Length: " + data.length
                + "\r\n" + CORS
                + "Cache-Control: max-age=86400\r\nConnection: close\r\n\r\n")
                .getBytes(StandardCharsets.UTF_8));
        out.write(data);
        out.flush();
    }

    /* ---------------- 工具 ---------------- */

    private static String readHead(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        int c;
        while ((c = in.read()) >= 0) {
            sb.append((char) c);
            int n = sb.length();
            // 空行（\r\n\r\n）即请求头结束
            if (n >= 4 && sb.charAt(n - 4) == '\r' && sb.charAt(n - 3) == '\n'
                    && sb.charAt(n - 2) == '\r' && sb.charAt(n - 1) == '\n') {
                break;
            }
            if (n > 16384) return null;
        }
        return sb.length() == 0 ? null : sb.toString();
    }

    private static void sendStatus(OutputStream out, int code, String msg, String mime, long len)
            throws IOException {
        String body = code + " " + msg;
        byte[] b = body.getBytes(StandardCharsets.UTF_8);
        String head = "HTTP/1.1 " + code + " " + msg + "\r\n"
                + "Content-Type: " + (mime == null ? "text/plain" : mime) + "\r\n"
                + "Content-Length: " + b.length + "\r\n"
                + CORS
                + "Connection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.UTF_8));
        out.write(b);
        out.flush();
    }

    private static byte[] readAll(InputStream is) throws IOException {
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream(8192);
        byte[] buf = new byte[16 * 1024];
        int n;
        while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
        return bos.toByteArray();
    }

    private static String mimeOf(String path) {
        String p = path.toLowerCase(Locale.ROOT);
        if (p.endsWith(".flac")) return "audio/flac";
        if (p.endsWith(".m4a") || p.endsWith(".aac")) return "audio/mp4";
        if (p.endsWith(".ogg") || p.endsWith(".opus")) return "audio/ogg";
        if (p.endsWith(".wav")) return "audio/wav";
        if (p.endsWith(".aiff") || p.endsWith(".aif")) return "audio/aiff";
        if (p.endsWith(".wma")) return "audio/x-ms-wma";
        return "audio/mpeg";
    }

    private static String guessImage(byte[] b) {
        if (b.length > 3 && (b[0] & 0xFF) == 0x89 && b[1] == 'P') return "image/png";
        if (b.length > 11 && b[8] == 'W' && b[9] == 'E') return "image/webp";
        if (b.length > 2 && b[0] == 'G' && b[1] == 'I') return "image/gif";
        return "image/jpeg";
    }

    private static String urlDecode(String s) {
        try {
            return java.net.URLDecoder.decode(s, "UTF-8");
        } catch (Exception e) {
            return s;
        }
    }
}
