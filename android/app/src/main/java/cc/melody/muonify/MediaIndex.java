package cc.melody.muonify;

import android.content.ContentResolver;
import android.database.Cursor;
import android.os.Build;
import android.provider.MediaStore;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * MediaStore 批量元数据。
 *
 * 为什么需要它：SAF 读单个文件有固定开销（openFileDescriptor 约 30-50ms），
 * 三千首逐个解析标签就是两三分钟。而系统媒体库一条 query 就能把全库的
 * 标题/歌手/专辑/时长一次取回，通常只要 100-300ms。
 *
 * 匹配方式：MediaStore 的路径是 /storage/emulated/0/音乐/x.mp3，
 * 我们的是虚拟路径 saf:/音乐/x.mp3。用 root 的 docId 相对段当锚点换算。
 * 匹配不上的（新推入、媒体库还没收录）由调用方回退到 TagReader 逐个解析。
 */
final class MediaIndex {

    static final class Meta {
        String title, artist, album, albumArtist, genre, year, track;
        double duration;
        long albumId;
    }

    static final class Stats {
        int rows;
        int matched;
        long ms;
    }

    private MediaIndex() {}

    static Map<String, Meta> load(ContentResolver cr, List<SafStore.Root> roots, Stats st) {
        Map<String, Meta> out = new HashMap<>();
        long t0 = System.currentTimeMillis();

        String[] proj;
        if (Build.VERSION.SDK_INT >= 29) {
            proj = new String[] {
                    MediaStore.Audio.Media.DATA,
                    MediaStore.Audio.Media.DISPLAY_NAME,
                    MediaStore.Audio.Media.RELATIVE_PATH,
                    MediaStore.Audio.Media.TITLE,
                    MediaStore.Audio.Media.ARTIST,
                    MediaStore.Audio.Media.ALBUM,
                    MediaStore.Audio.Media.DURATION,
                    MediaStore.Audio.Media.TRACK,
                    MediaStore.Audio.Media.YEAR,
                    MediaStore.Audio.Media.ALBUM_ID
            };
        } else {
            proj = new String[] {
                    MediaStore.Audio.Media.DATA,
                    MediaStore.Audio.Media.DISPLAY_NAME,
                    MediaStore.Audio.Media.TITLE,
                    MediaStore.Audio.Media.ARTIST,
                    MediaStore.Audio.Media.ALBUM,
                    MediaStore.Audio.Media.DURATION,
                    MediaStore.Audio.Media.TRACK,
                    MediaStore.Audio.Media.YEAR,
                    MediaStore.Audio.Media.ALBUM_ID
            };
        }

        // 锚点按长度降序，避免「音乐」抢先匹配掉「音乐/无损」这类嵌套根
        List<SafStore.Root> sorted = new ArrayList<>(roots);
        sorted.sort((a, b) -> anchorOf(b).length() - anchorOf(a).length());

        Cursor c = null;
        try {
            c = cr.query(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, proj,
                    MediaStore.Audio.Media.IS_MUSIC + "!=0", null, null);
            if (c == null) return out;

            int iData = c.getColumnIndex(MediaStore.Audio.Media.DATA);
            int iName = c.getColumnIndex(MediaStore.Audio.Media.DISPLAY_NAME);
            int iRel = Build.VERSION.SDK_INT >= 29 ? c.getColumnIndex(MediaStore.Audio.Media.RELATIVE_PATH) : -1;
            int iTitle = c.getColumnIndex(MediaStore.Audio.Media.TITLE);
            int iArtist = c.getColumnIndex(MediaStore.Audio.Media.ARTIST);
            int iAlbum = c.getColumnIndex(MediaStore.Audio.Media.ALBUM);
            int iDur = c.getColumnIndex(MediaStore.Audio.Media.DURATION);
            int iTrack = c.getColumnIndex(MediaStore.Audio.Media.TRACK);
            int iYear = c.getColumnIndex(MediaStore.Audio.Media.YEAR);
            int iAlbumId = c.getColumnIndex(MediaStore.Audio.Media.ALBUM_ID);

            while (c.moveToNext()) {
                st.rows++;
                String data = iData >= 0 ? c.getString(iData) : null;
                String name = iName >= 0 ? c.getString(iName) : null;
                String rel = iRel >= 0 ? c.getString(iRel) : null;

                for (SafStore.Root root : sorted) {
                    String anchor = anchorOf(root);
                    if (anchor.isEmpty()) continue;
                    String tail = tailIn(anchor, data, rel, name);
                    if (tail == null) continue;

                    Meta m = new Meta();
                    m.title = text(c, iTitle);
                    m.artist = text(c, iArtist);
                    m.album = text(c, iAlbum);
                    m.duration = iDur >= 0 ? c.getLong(iDur) / 1000.0 : 0;
                    m.track = iTrack >= 0 && !c.isNull(iTrack) ? String.valueOf(c.getInt(iTrack)) : null;
                    m.year = iYear >= 0 && !c.isNull(iYear) ? String.valueOf(c.getInt(iYear)) : null;
                    m.albumId = iAlbumId >= 0 ? c.getLong(iAlbumId) : 0;

                    out.put("saf:/" + root.name + "/" + tail, m);
                    st.matched++;
                    break;
                }
            }
        } catch (Exception ignored) {
            // 没权限或 provider 异常：返回已收集的部分，调用方会回退到文件解析
        } finally {
            if (c != null) c.close();
            st.ms = System.currentTimeMillis() - t0;
        }
        return out;
    }

    /** docId 冒号之后的部分，即相对存储根的路径片段，用作匹配锚点 */
    private static String anchorOf(SafStore.Root root) {
        String id = root.docId == null ? "" : root.docId;
        int i = id.indexOf(':');
        return i >= 0 ? id.substring(i + 1) : id;
    }

    /** 返回「锚点之后的相对路径」，匹配不上返回 null */
    private static String tailIn(String anchor, String data, String relPath, String displayName) {
        String key = anchor + "/";
        if (relPath != null && displayName != null) {
            String full = relPath + displayName;
            if (full.startsWith(key)) return full.substring(key.length());
        }
        if (data != null) {
            int i = data.indexOf("/" + key);
            if (i >= 0) return data.substring(i + 1 + key.length());
        }
        return null;
    }

    private static String text(Cursor c, int idx) {
        if (idx < 0 || c.isNull(idx)) return null;
        String s = c.getString(idx);
        if (s == null) return null;
        s = s.trim();
        return s.isEmpty() || "<unknown>".equalsIgnoreCase(s) ? null : s;
    }
}
