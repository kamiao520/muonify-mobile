package cc.melody.muonify;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.provider.OpenableColumns;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Bg —— 自定义背景（第十一轮）：从系统相册/文件选择器导入图片或视频，
 * 复制到应用私有目录 filesDir/bg/，返回给页面可播放的虚拟路径 bg:/<文件名>。
 *
 * 免存储权限：ACTION_OPEN_DOCUMENT 由系统授权单次读取，拷完就与来源脱钩。
 * 视频缩略图用 MediaMetadataRetriever 取 1 秒处一帧存成 jpg；列表记在 bg_library.json。
 * 本地播放走 MediaServer 的 /bg 路由（支持 Range，视频拖动不卡）。
 */
@CapacitorPlugin(name = "Bg")
public class BgPlugin extends Plugin {

    private static final long WARN_BYTES = 100L * 1024 * 1024;
    private static final long MAX_BYTES = 300L * 1024 * 1024;

    private static final String[] IMAGE_EXT = { "jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "heif" };
    private static final String[] VIDEO_EXT = { "mp4", "m4v", "webm", "mov", "mkv", "3gp", "ogv" };

    private File bgDir() {
        File d = new File(getContext().getFilesDir(), "bg");
        if (!d.exists()) {
            //noinspection ResultOfMethodCallIgnored
            d.mkdirs();
        }
        return d;
    }

    private File libFile() {
        return new File(bgDir(), "bg_library.json");
    }

    private JSONArray readLib() {
        try {
            File f = libFile();
            if (!f.isFile()) return new JSONArray();
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            try (InputStream in = new FileInputStream(f)) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            }
            return new JSONArray(new String(bos.toByteArray(), "UTF-8"));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    private synchronized void writeLib(JSONArray arr) {
        try (FileOutputStream fo = new FileOutputStream(libFile())) {
            fo.write(arr.toString().getBytes("UTF-8"));
        } catch (Exception ignored) {
        }
    }

    private static boolean contains(String[] arr, String v) {
        for (String s : arr) if (s.equals(v)) return true;
        return false;
    }

    private static String extOf(String name) {
        if (name == null) return "";
        int i = name.lastIndexOf('.');
        if (i < 0 || i == name.length() - 1) return "";
        return name.substring(i + 1).toLowerCase(Locale.ROOT);
    }

    private static JSObject errItem(String name, String why) {
        JSObject o = new JSObject();
        o.put("name", name == null ? "" : name);
        o.put("why", why);
        return o;
    }

    private static String queryName(ContentResolver cr, Uri uri) {
        try (Cursor c = cr.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                String n = c.getString(0);
                if (n != null && !n.isEmpty()) return n;
            }
        } catch (Exception ignored) {
        }
        String last = uri.getLastPathSegment();
        return last == null ? "背景" : last;
    }

    private static long querySize(ContentResolver cr, Uri uri) {
        try (Cursor c = cr.query(uri, new String[] { OpenableColumns.SIZE }, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) return c.getLong(0);
        } catch (Exception ignored) {
        }
        return 0;
    }

    private String makeThumb(File video, String id) {
        MediaMetadataRetriever mmr = null;
        try {
            mmr = new MediaMetadataRetriever();
            mmr.setDataSource(video.getAbsolutePath());
            Bitmap bmp = mmr.getFrameAtTime(1_000_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
            if (bmp == null) bmp = mmr.getFrameAtTime(0);
            if (bmp == null) return "";
            int maxW = 480;
            if (bmp.getWidth() > maxW) {
                int h = Math.max(1, bmp.getHeight() * maxW / Math.max(1, bmp.getWidth()));
                bmp = Bitmap.createScaledBitmap(bmp, maxW, h, true);
            }
            File tf = new File(bgDir(), id + ".thumb.jpg");
            try (FileOutputStream fo = new FileOutputStream(tf)) {
                bmp.compress(Bitmap.CompressFormat.JPEG, 72, fo);
            }
            bmp.recycle();
            return tf.getName();
        } catch (Exception e) {
            return "";
        } finally {
            try {
                if (mmr != null) mmr.release();
            } catch (Exception ignored) {
            }
        }
    }

    @PluginMethod
    public void bgLibrary(PluginCall call) {
        JSArray items = new JSArray();
        JSONArray lib = readLib();
        for (int i = 0; i < lib.length(); i++) {
            JSONObject o = lib.optJSONObject(i);
            if (o == null) continue;
            String file = o.optString("file");
            if (file.isEmpty()) continue;
            File f = new File(bgDir(), file);
            if (!f.isFile()) continue;
            JSObject it = new JSObject();
            it.put("id", o.optString("id"));
            it.put("name", o.optString("name"));
            it.put("type", o.optString("type", "image"));
            it.put("file", "bg:/" + file);
            String th = o.optString("thumb", "");
            it.put("thumb", th.isEmpty() ? "" : "bg:/" + th);
            it.put("bytes", o.optLong("bytes", f.length()));
            it.put("added", o.optLong("added", 0));
            items.put(it);
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("items", items);
        call.resolve(ret);
    }

    private Intent importIntent(boolean multiple) {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("*/*");
        i.putExtra(Intent.EXTRA_MIME_TYPES, new String[] { "image/*", "video/*" });
        if (multiple) i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        return i;
    }

    @PluginMethod
    public void bgImportFiles(PluginCall call) {
        Activity act = getActivity();
        if (act == null) {
            call.reject("activity 不在了");
            return;
        }
        act.runOnUiThread(() -> startActivityForResult(call, importIntent(true), "onPickedFiles"));
    }

    @PluginMethod
    public void lyricsPickBg(PluginCall call) {
        Activity act = getActivity();
        if (act == null) {
            call.reject("activity 不在了");
            return;
        }
        act.runOnUiThread(() -> startActivityForResult(call, importIntent(false), "onPickedOne"));
    }

    @ActivityCallback
    private void onPickedFiles(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null) {
            JSObject r = new JSObject();
            r.put("ok", true);
            r.put("canceled", true);
            r.put("added", new JSArray());
            r.put("skipped", new JSArray());
            call.resolve(r);
            return;
        }
        List<Uri> uris = new ArrayList<>();
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) uris.add(clip.getItemAt(i).getUri());
        } else if (data.getData() != null) {
            uris.add(data.getData());
        }
        doImport(call, uris, false);
    }

    @ActivityCallback
    private void onPickedOne(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            JSObject r = new JSObject();
            r.put("ok", false);
            r.put("canceled", true);
            call.resolve(r);
            return;
        }
        List<Uri> uris = new ArrayList<>();
        uris.add(data.getData());
        doImport(call, uris, true);
    }

    private void doImport(final PluginCall call, final List<Uri> uris, final boolean single) {
        final Activity act = getActivity();
        final Context ctx = getContext();
        new Thread(() -> {
            JSArray added = new JSArray();
            JSArray skipped = new JSArray();
            JSArray warn = new JSArray();
            ContentResolver cr = ctx.getContentResolver();
            long base = System.currentTimeMillis();
            int seq = 0;
            for (Uri uri : uris) {
                String name = queryName(cr, uri);
                long size = querySize(cr, uri);
                String mime = cr.getType(uri);
                if (mime == null) mime = "";
                boolean isVideo = mime.startsWith("video/");
                boolean isImage = mime.startsWith("image/");
                String ext = extOf(name);
                if (!isVideo && !isImage) {
                    if (contains(VIDEO_EXT, ext)) isVideo = true;
                    else if (contains(IMAGE_EXT, ext)) isImage = true;
                }
                if (!isVideo && !isImage) {
                    skipped.put(errItem(name, "不是图片或视频"));
                    continue;
                }
                if (size > MAX_BYTES) {
                    skipped.put(errItem(name, "文件太大（超过 300MB）"));
                    continue;
                }
                if (ext.isEmpty() || !(contains(IMAGE_EXT, ext) || contains(VIDEO_EXT, ext))) {
                    ext = isVideo ? (mime.contains("webm") ? "webm" : "mp4") : "jpg";
                }
                String id = "bg_" + base + "_" + (seq++);
                String stored = id + "." + ext;
                File dst = new File(bgDir(), stored);
                try (InputStream in = cr.openInputStream(uri);
                     OutputStream out = new FileOutputStream(dst)) {
                    if (in == null) throw new IllegalStateException("no stream");
                    byte[] buf = new byte[64 * 1024];
                    int r;
                    long total = 0;
                    while ((r = in.read(buf)) > 0) {
                        total += r;
                        if (total > MAX_BYTES) throw new IllegalStateException("too big");
                        out.write(buf, 0, r);
                    }
                    if (size <= 0) size = total;
                } catch (Exception e) {
                    //noinspection ResultOfMethodCallIgnored
                    dst.delete();
                    skipped.put(errItem(name, "读取失败"));
                    continue;
                }
                String thumb = isVideo ? makeThumb(dst, id) : "";
                JSONObject item = new JSONObject();
                try {
                    item.put("id", id);
                    item.put("name", name.isEmpty() ? stored : name);
                    item.put("type", isVideo ? "video" : "image");
                    item.put("file", stored);
                    item.put("thumb", thumb);
                    item.put("bytes", size);
                    item.put("added", System.currentTimeMillis());
                } catch (Exception ignored) {
                }
                JSONArray lib = readLib();
                lib.put(item);
                writeLib(lib);

                JSObject a = new JSObject();
                a.put("id", id);
                a.put("name", name);
                a.put("type", isVideo ? "video" : "image");
                a.put("file", "bg:/" + stored);
                a.put("thumb", thumb.isEmpty() ? "" : "bg:/" + thumb);
                a.put("bytes", size);
                added.put(a);
                if (size > WARN_BYTES) warn.put(name + " 超过 100MB");
                if (single) break;
            }
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("added", added);
            ret.put("skipped", skipped);
            ret.put("warn", warn);
            if (single) {
                JSONObject first = added.optJSONObject(0);
                if (first != null) {
                    ret.put("path", first.optString("file"));
                    ret.put("name", first.optString("name"));
                } else {
                    ret.put("ok", false);
                }
            }
            if (act != null) act.runOnUiThread(() -> call.resolve(ret));
            else call.resolve(ret);
        }, "bg-import").start();
    }

    @PluginMethod
    public void bgRemove(PluginCall call) {
        String id = call.getString("id");
        JSObject ret = new JSObject();
        if (id == null || id.isEmpty()) {
            ret.put("ok", false);
            call.resolve(ret);
            return;
        }
        boolean removed = false;
        try {
            JSONArray lib = readLib();
            JSONArray out = new JSONArray();
            for (int i = 0; i < lib.length(); i++) {
                JSONObject o = lib.optJSONObject(i);
                if (o == null) continue;
                if (id.equals(o.optString("id"))) {
                    removed = true;
                    File f1 = new File(bgDir(), o.optString("file"));
                    if (f1.isFile()) {
                        //noinspection ResultOfMethodCallIgnored
                        f1.delete();
                    }
                    String th = o.optString("thumb", "");
                    if (!th.isEmpty()) {
                        File f2 = new File(bgDir(), th);
                        if (f2.isFile()) {
                            //noinspection ResultOfMethodCallIgnored
                            f2.delete();
                        }
                    }
                } else {
                    out.put(o);
                }
            }
            if (removed) writeLib(out);
        } catch (Exception ignored) {
        }
        ret.put("ok", removed);
        call.resolve(ret);
    }
}
