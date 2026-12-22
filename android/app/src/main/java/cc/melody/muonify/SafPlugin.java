package cc.melody.muonify;

import android.Manifest;
import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.database.Cursor;
import android.util.Base64;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Saf —— 用 SAF 替代 Electron 里那套 fs 扫描。
 *
 * 对前端暴露的路径是虚拟路径（见 SafStore），真实 content:// 不出现在 JS 里。
 * 这一层把 preload.js 里 library:* / audio:* / state:* 那批方法原样补齐，
 * 业务代码一行不用改。
 */
@CapacitorPlugin(
        name = "Saf",
        permissions = {
                @Permission(alias = "audio", strings = { Manifest.permission.READ_MEDIA_AUDIO }),
                @Permission(alias = "storage", strings = { Manifest.permission.READ_EXTERNAL_STORAGE })
        }
)
public class SafPlugin extends Plugin {

    private static final int HEAD_LIMIT = 8 * 1024 * 1024;   // 单次 readRange 上限，防误传
    private static final int TEXT_LIMIT = 4 * 1024 * 1024;

    private SafStore store;
    private File rootDir;
    private File coverDir;
    private File metaFile;
    private File beatFile;
    private MediaServer mediaServer;

    /* 虚拟路径 → URI（""表示确认不存在）。侧车歌词这类反复探测的路径靠它省掉重复查询 */
    private static final int URI_CACHE_MAX = 20000;
    private final Map<String, String> uriCache = new HashMap<>();

    @Override
    public void load() {
        rootDir = getContext().getFilesDir();
        coverDir = new File(rootDir, "covers");
        //noinspection ResultOfMethodCallIgnored
        coverDir.mkdirs();
        metaFile = new File(rootDir, "library-meta.json");
        beatFile = new File(rootDir, "beat-grid.json");
        store = new SafStore(rootDir);

        // <audio> 读不了 content://，必须有个带 Range 的本地端点
        mediaServer = new MediaServer(getContext().getContentResolver(), this::resolve, new File(rootDir, "bg"));
        try {
            mediaServer.start();
        } catch (Exception e) {
            mediaServer = null;
        }
    }

    /** 本地媒体服务的端口；0 表示没起来，前端会退回空地址 */
    @PluginMethod
    public void mediaPort(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("port", mediaServer == null ? 0 : mediaServer.port());
        call.resolve(ret);
    }

    @Override
    protected void handleOnDestroy() {
        if (mediaServer != null) mediaServer.stop();
        super.handleOnDestroy();
    }

    /* ==================== 媒体库权限 ==================== */

    private boolean hasMediaPermission() {
        if (Build.VERSION.SDK_INT >= 33) {
            return getPermissionState("audio") == PermissionState.GRANTED;
        }
        return getPermissionState("storage") == PermissionState.GRANTED;
    }

    /**
     * 请求读媒体库的权限。没有它也能用（回退到逐个读标签），只是首次导入慢。
     * 前端应在扫描前调用一次，用户拒绝就照常继续。
     */
    @PluginMethod
    public void ensureMediaPermission(PluginCall call) {
        if (hasMediaPermission()) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            ret.put("cached", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias(Build.VERSION.SDK_INT >= 33 ? "audio" : "storage", call, "onMediaPermission");
    }

    @PermissionCallback
    private void onMediaPermission(PluginCall call) {
        if (call == null) return;
        JSObject ret = new JSObject();
        ret.put("granted", hasMediaPermission());
        call.resolve(ret);
    }

    /* ==================== 选目录 ==================== */

    @PluginMethod
    public void pickFolder(final PluginCall call) {
        final Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
                | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
        getActivity().runOnUiThread(() -> startActivityForResult(call, intent, "onPicked"));
    }

    @ActivityCallback
    private void onPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;

        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            call.resolve();                       // 用户取消：前端按 null 处理
            return;
        }

        Uri tree = data.getData();
        ContentResolver cr = getContext().getContentResolver();
        try {
            cr.takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (Exception e) {
            // 少数 ROM 不认 persistable：仍能在本次进程内读，只是重启后要重新选
        }

        String docId;
        try {
            docId = DocumentsContract.getTreeDocumentId(tree);
        } catch (Exception e) {
            call.reject("这个目录无法读取：" + e.getMessage());
            return;
        }

        // 目录显示名：优先用 provider 给的，取不到就退回 docId 最后一段
        String label = null;
        try (Cursor c = cr.query(
                DocumentsContract.buildDocumentUriUsingTree(tree, docId),
                new String[] { Document.COLUMN_DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst()) label = c.getString(0);
        } catch (Exception ignored) {
        }
        if (label == null || label.isEmpty()) {
            int i = docId.lastIndexOf(':');
            String tail = i >= 0 ? docId.substring(i + 1) : docId;
            int j = tail.lastIndexOf('/');
            label = j >= 0 ? tail.substring(j + 1) : tail;
            if (label.isEmpty()) label = "音乐";
        }
        label = label.replace("/", "／").replace("\\", "＼");

        String vname = store.uniqueName(label);
        if (store.findRoot(vname) == null) {
            store.addRoot(new SafStore.Root(vname, tree.toString(), docId));
            store.save();
        }

        JSObject ret = new JSObject();
        ret.put("path", "saf:/" + vname);
        ret.put("name", vname);
        ret.put("docId", docId);
        call.resolve(ret);
    }

    @PluginMethod
    public void roots(PluginCall call) {
        JSArray arr = new JSArray();
        for (SafStore.Root r : store.roots()) {
            JSObject o = new JSObject();
            o.put("name", r.name);
            o.put("path", "saf:/" + r.name);
            o.put("uri", r.treeUri);
            arr.put(o);
        }
        JSObject ret = new JSObject();
        ret.put("roots", arr);
        call.resolve(ret);
    }

    @PluginMethod
    public void removeRoot(PluginCall call) {
        String path = call.getString("path", "");
        String name = stripRoot(path);
        if (!name.isEmpty()) {
            store.removeRoot(name);
            store.save();
        }
        call.resolve();
    }

    /* ==================== 扫描 ==================== */

    @PluginMethod
    public void scanEntries(PluginCall call) {
        JSArray rootsArr = call.getArray("roots");
        List<String> names = new ArrayList<>();
        if (rootsArr != null) {
            for (int i = 0; i < rootsArr.length(); i++) {
                String p = rootsArr.optString(i, "");
                String n = stripRoot(p);
                if (!n.isEmpty()) names.add(n);
            }
        }
        if (names.isEmpty()) {
            // 没传就全扫
            for (SafStore.Root r : store.roots()) names.add(r.name);
        }

        ContentResolver cr = getContext().getContentResolver();
        JSArray entries = new JSArray();
        JSArray errors = new JSArray();
        JSObject lrcMap = new JSObject();
        int dirs = 0, queries = 0, audios = 0, truncated = 0;
        long queryMs = 0;
        long t0 = System.nanoTime();

        /* 先用 MediaStore 一次性把全库元数据取回来。命中条目就不必再逐个开文件，
           这是一次导入从分钟级掉到秒级的关键。没权限就跳过，走原来的慢路径。 */
        Map<String, MediaIndex.Meta> media = new HashMap<>();
        MediaIndex.Stats ms = new MediaIndex.Stats();
        if (hasMediaPermission()) {
            media = MediaIndex.load(cr, store.roots(), ms);
        }

        for (String name : names) {
            SafStore.Root r = store.findRoot(name);
            if (r == null) {
                errors.put("找不到目录：" + name);
                continue;
            }
            SafScanner.Result res = SafScanner.scan(cr, r);
            if (res.error != null) errors.put(name + ": " + res.error);

            Map<String, SafStore.Node> found = new HashMap<>();
            for (SafScanner.Item it : res.items) {
                found.put(it.vpath, new SafStore.Node(it.uri, it.size, it.mtime));
            }
            store.replaceAll(name, found);

            for (SafScanner.Item it : res.items) {
                if (!it.audio) continue;
                JSObject o = new JSObject();
                o.put("path", it.vpath);
                o.put("size", it.size);
                o.put("mtime", it.mtime);

                MediaIndex.Meta m = media.get(it.vpath);
                if (m != null) {
                    if (m.title != null) o.put("title", m.title);
                    if (m.artist != null) o.put("artist", m.artist);
                    if (m.album != null) o.put("album", m.album);
                    if (m.track != null) o.put("track", m.track);
                    if (m.year != null) o.put("year", m.year);
                    if (m.duration > 0) o.put("duration", m.duration);
                    // albumId 是 long，超过 2^53 的数字过 JSON 会丢精度，封面必然查不到，
                    // 所以统一按字符串传，全链路不做 Number() 转换
                    if (m.albumId > 0) o.put("albumId", String.valueOf(m.albumId));
                }
                entries.put(o);
            }
            dirs += res.dirCount;
            queries += res.queryCount;
            queryMs += res.queryMs;
            audios += res.audioCount;
            truncated |= res.truncated;
            for (Map.Entry<String, Set<String>> e : res.lrcStems.entrySet()) {
                String dir = e.getKey();
                JSONArray bag = lrcMap.optJSONArray(dir);
                if (bag == null) bag = new JSONArray();
                for (String s : e.getValue()) bag.put(s);
                lrcMap.put(dir, bag);
            }
        }

        store.save();
        synchronized (uriCache) { uriCache.clear(); }   // 索引变了，旧的解析结果作废

        JSObject stats = new JSObject();
        stats.put("dirs", dirs);
        stats.put("queries", queries);
        stats.put("queryMs", queryMs);
        stats.put("audio", audios);
        stats.put("indexed", store.size());
        stats.put("truncated", truncated);
        stats.put("mediaRows", ms.rows);
        stats.put("mediaMatched", ms.matched);
        stats.put("mediaMs", ms.ms);
        stats.put("mediaPerm", hasMediaPermission());
        stats.put("totalMs", (System.nanoTime() - t0) / 1_000_000L);

        JSObject ret = new JSObject();
        ret.put("entries", entries);
        ret.put("stats", stats);
        ret.put("lrcMap", lrcMap);
        if (errors.length() > 0) ret.put("errors", errors);
        call.resolve(ret);
    }

    /**
     * 原生读标签。只回传解析结果，不回传文件字节：
     * 封面另存到 covers/ 目录，只给路径，前端用本地资源代理加载。
     */
    @PluginMethod
    public void readTags(PluginCall call) {
        String path = call.getString("path", "");
        Uri uri = resolve(path);
        if (uri == null) {
            call.resolve();
            return;
        }
        TagReader.Tags t = TagReader.read(getContext().getContentResolver(), uri);
        if (t == null) {
            call.resolve();
            return;
        }
        JSObject ret = new JSObject();
        putIf(ret, "title", t.title);
        putIf(ret, "artist", t.artist);
        putIf(ret, "album", t.album);
        putIf(ret, "albumArtist", t.albumArtist);
        putIf(ret, "track", t.track);
        putIf(ret, "year", t.year);
        putIf(ret, "genre", t.genre);
        putIf(ret, "lyrics", t.lyrics);
        ret.put("duration", t.duration);
        ret.put("format", t.format == null ? "" : t.format);

        if (t.cover != null && t.cover.length > 0) {
            try {
                String name = sha1(path) + extOfMime(t.coverMime);
                File out = new File(coverDir, name);
                if (!out.isFile() || out.length() != t.cover.length) writeFully(out, t.cover);
                ret.put("coverPath", out.getAbsolutePath());
                ret.put("coverName", name);
                ret.put("coverMime", t.coverMime);
            } catch (Exception ignored) {
            }
        }
        call.resolve(ret);
    }

    private static void putIf(JSObject o, String key, String val) {
        if (val != null && !val.isEmpty()) o.put(key, val);
    }

    private static String extOfMime(String mime) {
        if (mime == null) return ".jpg";
        String m = mime.toLowerCase(Locale.ROOT);
        if (m.contains("png")) return ".png";
        if (m.contains("gif")) return ".gif";
        if (m.contains("webp")) return ".webp";
        if (m.contains("bmp")) return ".bmp";
        return ".jpg";
    }

    /* ==================== 文件读取 ==================== */

    @PluginMethod
    public void stat(PluginCall call) {
        String path = call.getString("path", "");
        SafStore.Node node = store.get(path);
        if (node != null) {
            JSObject ret = new JSObject();
            ret.put("size", node.size);
            ret.put("mtime", node.mtime);
            ret.put("path", path);
            call.resolve(ret);
            return;
        }
        Uri uri = resolve(path);
        if (uri == null) {
            call.resolve();                        // 不存在：前端按 null 处理
            return;
        }
        try (Cursor c = getContext().getContentResolver().query(uri,
                new String[] { Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED }, null, null, null)) {
            JSObject ret = new JSObject();
            if (c != null && c.moveToFirst()) {
                ret.put("size", c.isNull(0) ? -1 : c.getLong(0));
                ret.put("mtime", c.isNull(1) ? 0 : c.getLong(1));
            }
            ret.put("path", path);
            call.resolve(ret);
        } catch (Exception e) {
            call.resolve();
        }
    }

    @PluginMethod
    public void exists(PluginCall call) {
        String path = call.getString("path", "");
        JSObject ret = new JSObject();
        ret.put("exists", store.has(path) || resolve(path) != null);
        call.resolve(ret);
    }

    @PluginMethod
    public void readRange(PluginCall call) {
        String path = call.getString("path", "");
        int start = call.getInt("start", 0);
        int len = call.getInt("len", 65536);
        if (len <= 0) len = 65536;
        if (len > HEAD_LIMIT) len = HEAD_LIMIT;

        Uri uri = resolve(path);
        if (uri == null) {
            call.reject("文件不存在：" + path);
            return;
        }
        try {
            byte[] data = readBytes(uri, Math.max(0, start), len);
            JSObject ret = new JSObject();
            ret.put("data", Base64.encodeToString(data, Base64.NO_WRAP));
            ret.put("bytes", data.length);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("读取失败：" + e.getMessage());
        }
    }

    @PluginMethod
    public void readText(PluginCall call) {
        String path = call.getString("path", "");
        Uri uri = resolve(path);
        if (uri == null) {
            call.resolve();                        // 侧车歌词不存在是常态，不报错
            return;
        }
        try {
            byte[] data = readBytes(uri, 0, TEXT_LIMIT);
            String text = new String(data, StandardCharsets.UTF_8);
            if (!text.isEmpty() && text.charAt(0) == '\uFEFF') text = text.substring(1);
            JSObject ret = new JSObject();
            ret.put("text", text);
            call.resolve(ret);
        } catch (Exception e) {
            call.resolve();
        }
    }

    /**
     * 一次取回侧车歌词。
     * 前端原本要试 .lrc / .LRC / .txt 三个候选，每次一个 bridge 往返 ——
     * 三千首就是九千次调用，光排队就够呛。这里在原生侧一次试完。
     */
    @PluginMethod
    public void readLrc(PluginCall call) {
        String path = call.getString("path", "");
        int dot = path.lastIndexOf('.');
        String base = dot > 0 ? path.substring(0, dot) : path;

        for (String ext : new String[] { ".lrc", ".LRC", ".txt" }) {
            String cand = base + ext;
            Uri uri = resolve(cand);
            if (uri == null) continue;
            try {
                byte[] data = readBytes(uri, 0, TEXT_LIMIT);
                if (data.length == 0) continue;
                String text = new String(data, StandardCharsets.UTF_8);
                if (!text.isEmpty() && text.charAt(0) == '\uFEFF') text = text.substring(1);
                if (text.trim().isEmpty()) continue;
                JSObject ret = new JSObject();
                ret.put("text", text);
                ret.put("path", cand);
                call.resolve(ret);
                return;
            } catch (Exception ignored) {
            }
        }
        call.resolve();
    }

    /* ==================== 缓存 ==================== */

    /* 离线节拍网格。桌面端存 userData，手机上必须落 filesDir——
       不缓存的话每次进节奏模式都要把整首歌解一遍码、再跑一遍 onset + DP，
       一首 3 分钟的歌在中端机上是好几秒的卡顿，且每次重进都重来。 */
    @PluginMethod
    public void loadBeatCache(PluginCall call) {
        if (!beatFile.isFile()) {
            call.resolve();
            return;
        }
        try {
            byte[] data = readFully(beatFile);
            JSONObject obj = new JSONObject(new String(data, StandardCharsets.UTF_8));
            call.resolve(new JSObject(obj.toString()));
        } catch (Exception e) {
            call.resolve();
        }
    }

    @PluginMethod
    public void saveBeatCache(PluginCall call) {
        JSONObject payload = call.getObject("payload");
        try {
            writeFully(beatFile, (payload == null ? "{}" : payload.toString()).getBytes(StandardCharsets.UTF_8));
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("bytes", beatFile.length());
            call.resolve(ret);
        } catch (Exception e) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", String.valueOf(e.getMessage()));
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void loadLibraryCache(PluginCall call) {
        if (!metaFile.isFile()) {
            call.resolve();
            return;
        }
        try {
            byte[] data = readFully(metaFile);
            JSONObject obj = new JSONObject(new String(data, StandardCharsets.UTF_8));
            call.resolve(new JSObject(obj.toString()));
        } catch (Exception e) {
            call.resolve();
        }
    }

    @PluginMethod
    public void saveLibraryCache(PluginCall call) {
        JSONObject payload = call.getObject("payload");
        try {
            writeFully(metaFile, (payload == null ? "{}" : payload.toString()).getBytes(StandardCharsets.UTF_8));
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", String.valueOf(e.getMessage()));
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void saveLibraryCover(PluginCall call) {
        String path = call.getString("path", "");
        String data = call.getString("data", "");
        if (data == null || data.isEmpty()) {
            call.resolve();
            return;
        }
        try {
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            String name = sha1(path) + guessImageExt(bytes);
            File out = new File(coverDir, name);
            writeFully(out, bytes);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("path", out.getAbsolutePath());
            ret.put("name", name);
            call.resolve(ret);
        } catch (Exception e) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", String.valueOf(e.getMessage()));
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void pruneLibraryCovers(PluginCall call) {
        JSArray keepArr = call.getArray("keep");
        Set<String> keep = new HashSet<>();
        if (keepArr != null) {
            for (int i = 0; i < keepArr.length(); i++) {
                String n = keepArr.optString(i, "");
                if (!n.isEmpty()) keep.add(n);
            }
        }
        int removed = 0;
        File[] all = coverDir.listFiles();
        if (all != null) {
            for (File f : all) {
                if (!keep.contains(f.getName()) && f.delete()) removed++;
            }
        }
        JSObject ret = new JSObject();
        ret.put("removed", removed);
        call.resolve(ret);
    }

    /** 诊断入口：索引规模与根目录，排查「扫描没结果」时用 */
    @PluginMethod
    public void diag(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("roots", store.roots().size());
        ret.put("indexed", store.size());
        ret.put("indexBytes", store.indexFile().isFile() ? store.indexFile().length() : 0);
        ret.put("metaBytes", metaFile.isFile() ? metaFile.length() : 0);
        int covers = 0;
        File[] all = coverDir.listFiles();
        if (all != null) covers = all.length;
        ret.put("covers", covers);

        JSArray sample = new JSArray();
        String probe = call.getString("probe", "");
        if (probe != null && !probe.isEmpty()) {
            ret.put("probe", probe);
            ret.put("probeHit", store.has(probe));
        }
        for (String k : store.sampleKeys(3)) sample.put(k);
        ret.put("sampleKeys", sample);
        call.resolve(ret);
    }

    /* ==================== 内部 ==================== */

    private static String stripRoot(String path) {
        String p = path == null ? "" : path.trim();
        if (p.startsWith("saf:/")) p = p.substring(5);
        int slash = p.indexOf('/');
        if (slash >= 0) p = p.substring(0, slash);
        return p;
    }

    /** 虚拟路径 → content URI。
     *
     * 三级短路，按便宜到贵依次判定：
     *  1. 索引里有这个文件 → 直接用；
     *  2. 父目录已索引、且里面确实没这个文件名 → 直接判不存在，不碰 binder；
     *  3. 查结果缓存（含"确认不存在"的负缓存），都没命中才回 ContentResolver 问。
     *
     * 前端每首歌要试 3 个侧车歌词候选，305 首就是 915 次注定失败的查找。
     * 没有第 2 级时这些全走 binder，实测能把导入拖到分钟级。
     */
    private Uri resolve(String vpath) {
        if (vpath == null || vpath.isEmpty()) return null;

        SafStore.Node node = store.get(vpath);
        if (node != null && node.uri != null && !node.uri.isEmpty()) return Uri.parse(node.uri);

        int slash = vpath.lastIndexOf('/');
        if (slash > 5) {
            Boolean has = store.hasInDir(vpath.substring(0, slash), vpath.substring(slash + 1));
            if (has != null && !has) return null;
        }

        synchronized (uriCache) {
            if (uriCache.containsKey(vpath)) {
                String c = uriCache.get(vpath);
                return c.isEmpty() ? null : Uri.parse(c);
            }
        }

        Uri u = resolveSlow(vpath);
        synchronized (uriCache) {
            if (uriCache.size() > URI_CACHE_MAX) uriCache.clear();
            uriCache.put(vpath, u == null ? "" : u.toString());
        }
        return u;
    }

    private Uri resolveSlow(String vpath) {
        String p = vpath;
        if (!p.startsWith("saf:/")) return null;
        p = p.substring(5);

        int slash = p.indexOf('/');
        if (slash <= 0) return null;
        String rootName = p.substring(0, slash);
        String rel = p.substring(slash + 1);
        int hash = rel.indexOf('#');
        if (hash >= 0) rel = rel.substring(0, hash);   // 重名文件的后缀标记

        SafStore.Root root = store.findRoot(rootName);
        if (root == null) return null;

        ContentResolver cr = getContext().getContentResolver();
        // externalstorage 系 provider 的 docId 是路径式，直接拼最省事
        String guessId = root.docId.endsWith("/") ? root.docId + rel : root.docId + "/" + rel;
        Uri guess;
        try {
            guess = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(root.treeUri), guessId);
        } catch (Exception e) {
            guess = null;
        }
        if (guess != null && existsUri(cr, guess)) return guess;

        // 非路径式 provider：逐级 find
        return walkFind(cr, Uri.parse(root.treeUri), root.docId, rel.split("/"), 0);
    }

    private static boolean existsUri(ContentResolver cr, Uri uri) {
        try (Cursor c = cr.query(uri, new String[] { Document.COLUMN_DOCUMENT_ID }, null, null, null)) {
            return c != null && c.moveToFirst();
        } catch (Exception e) {
            return false;
        }
    }

    private static Uri walkFind(ContentResolver cr, Uri treeUri, String docId, String[] segs, int idx) {
        if (idx >= segs.length) return null;
        try (Cursor c = cr.query(
                DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, docId),
                new String[] { Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME },
                null, null, null)) {
            if (c == null) return null;
            while (c.moveToNext()) {
                if (!segs[idx].equals(c.getString(1))) continue;
                String child = c.getString(0);
                if (idx == segs.length - 1) {
                    return DocumentsContract.buildDocumentUriUsingTree(treeUri, child);
                }
                return walkFind(cr, treeUri, child, segs, idx + 1);
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private byte[] readBytes(Uri uri, long start, int len) throws Exception {
        ParcelFileDescriptor pfd = getContext().getContentResolver().openFileDescriptor(uri, "r");
        if (pfd == null) throw new IllegalStateException("无法打开文件");
        try {
            try (FileInputStream fis = new FileInputStream(pfd.getFileDescriptor())) {
                FileChannel ch = fis.getChannel();
                long size = ch.size();
                if (start >= size) return new byte[0];
                int want = (int) Math.min(len, size - start);
                ByteBuffer buf = ByteBuffer.allocate(want);
                ch.position(start);
                int total = 0;
                while (total < want) {
                    int n = ch.read(buf);
                    if (n <= 0) break;
                    total += n;
                }
                byte[] out = new byte[total];
                buf.flip();
                buf.get(out);
                return out;
            }
        } finally {
            try { pfd.close(); } catch (Exception ignored) {}
        }
    }

    private static byte[] readFully(File f) throws Exception {
        try (InputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream((int) Math.max(1024, f.length()));
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            return bos.toByteArray();
        }
    }

    private static void writeFully(File f, byte[] data) throws Exception {
        File tmp = new File(f.getParentFile(), f.getName() + ".tmp");
        try (OutputStream out = new FileOutputStream(tmp)) {
            out.write(data);
            out.flush();
        }
        if (!tmp.renameTo(f)) {
            try (OutputStream out = new FileOutputStream(f)) {
                out.write(data);
            }
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
        }
    }

    private static String sha1(String s) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-1");
            byte[] d = md.digest(s.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (byte b : d) sb.append(String.format(Locale.ROOT, "%02x", b));
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(s.hashCode());
        }
    }

    /* ==================== 导入音源脚本 ==================== */

    /**
     * 选一个 .js 音源脚本读成文本。
     *
     * 桌面版把脚本丢进音源目录就行，手机没有「目录」这个概念可用，
     * 所以改成从文件管理器里点选一个文件：读文本 → 交给 JS 侧存进 registry。
     */
    @PluginMethod
    public void pickSource(final PluginCall call) {
        final Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                "text/javascript", "application/javascript", "text/plain", "application/octet-stream"
        });
        getActivity().runOnUiThread(() -> startActivityForResult(call, intent, "onSourcePicked"));
    }

    @ActivityCallback
    private void onSourcePicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            call.resolve();                        // 取消
            return;
        }
        Uri uri = data.getData();
        try (InputStream in = getContext().getContentResolver().openInputStream(uri)) {
            if (in == null) {
                call.reject("读不到这个文件");
                return;
            }
            byte[] raw = readAll(in, 2 * 1024 * 1024);
            String name = displayNameOf(uri);
            JSObject ret = new JSObject();
            ret.put("name", name);
            ret.put("text", new String(raw, StandardCharsets.UTF_8));
            call.resolve(ret);
        } catch (Exception e) {
            call.reject(String.valueOf(e.getMessage()));
        }
    }

    private String displayNameOf(Uri uri) {
        Cursor c = null;
        try {
            c = getContext().getContentResolver().query(uri, null, null, null, null);
            if (c != null && c.moveToFirst()) {
                int i = c.getColumnIndex("_display_name");
                if (i >= 0) return c.getString(i);
            }
        } catch (Exception ignored) {
        } finally {
            if (c != null) c.close();
        }
        return "source.js";
    }

    private static byte[] readAll(InputStream in, int limit) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream(16384);
        byte[] buf = new byte[16 * 1024];
        int n;
        int total = 0;
        while ((n = in.read(buf)) > 0) {
            total += n;
            if (total > limit) break;
            bos.write(buf, 0, n);
        }
        return bos.toByteArray();
    }

    private static String guessImageExt(byte[] b) {
        if (b.length > 3 && (b[0] & 0xFF) == 0x89 && b[1] == 'P') return ".png";
        if (b.length > 2 && b[0] == 'G' && b[1] == 'I') return ".gif";
        if (b.length > 11 && b[8] == 'W' && b[9] == 'E') return ".webp";
        return ".jpg";
    }
}
