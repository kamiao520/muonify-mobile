package cc.melody.muonify;

import android.content.ContentResolver;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * 递归遍历 SAF 目录。
 *
 * 性能要点：DocumentFile 的 listFiles() 内部是「先查一次拿 id 列表，再逐个
 * 查属性」，一棵目录树下会产生 O(n) 次 IPC。三千首歌实测要好几分钟。
 * 这里改成每个目录只发一条 query，把 displayName/mime/size/mtime 一次取回，
 * IPC 次数从「文件数×2」降到「目录数」。
 */
final class SafScanner {

    static final Set<String> AUDIO_EXT = new HashSet<>(Arrays.asList(
            ".mp3", ".flac", ".m4a", ".aac", ".wav", ".ogg", ".opus", ".wma", ".aiff", ".aif", ".ape", ".alac"
    ));

    /** 侧车歌词顺手一起索引，前端 readText() 就不必再逐级 findFile */
    static final Set<String> SIDECAR_EXT = new HashSet<>(Arrays.asList(".lrc", ".txt"));

    private static final int MAX_DEPTH = 24;
    private static final int MAX_DIRS = 40000;
    private static final int MAX_FILES = 200000;

    static final class Item {
        final String vpath;
        final String uri;
        final long size;
        final long mtime;
        final boolean audio;
        Item(String vpath, String uri, long size, long mtime, boolean audio) {
            this.vpath = vpath;
            this.uri = uri;
            this.size = size;
            this.mtime = mtime;
            this.audio = audio;
        }
    }

    static final class Result {
        final List<Item> items = new ArrayList<>();   // 音频 + 侧车歌词
        /** 含侧车歌词的目录。前端据此跳过绝大多数「注定没有歌词」的探测。 */
        /* 目录 → 该目录下的歌词文件名（不含扩展名）。
           只给「目录里有没有歌词」不够用：一个目录只要藏了一个 .lrc，
           前端就会为目录里每首歌各问一次原生，206 首多花一倍时间。
           带上文件名之后，没配歌词的歌在 JS 侧直接短路。 */
        final Map<String, Set<String>> lrcStems = new HashMap<>();
        int audioCount = 0;
        int dirCount = 0;
        int queryCount = 0;
        long queryMs = 0;
        int truncated = 0;
        String error = null;
    }

    private static final class Pending {
        final String docId;
        final String rel;
        final int depth;
        Pending(String docId, String rel, int depth) {
            this.docId = docId;
            this.rel = rel;
            this.depth = depth;
        }
    }

    private SafScanner() {}

    static Result scan(ContentResolver cr, SafStore.Root root) {
        Result out = new Result();
        Uri treeUri;
        try {
            treeUri = Uri.parse(root.treeUri);
        } catch (Exception e) {
            out.error = "根目录地址无效";
            return out;
        }

        // 同一目录下重名文件（少见但存在），vpath 撞车时补序号
        Map<String, Long> used = new LinkedHashMap<>();

        Deque<Pending> queue = new ArrayDeque<>();
        queue.add(new Pending(root.docId, "", 0));

        while (!queue.isEmpty()) {
            Pending dir = queue.poll();
            if (out.dirCount >= MAX_DIRS) { out.truncated |= 1; break; }
            out.dirCount++;

            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, dir.docId);
            long t0 = System.nanoTime();
            Cursor c = null;
            try {
                c = cr.query(children, new String[] {
                        Document.COLUMN_DOCUMENT_ID,
                        Document.COLUMN_DISPLAY_NAME,
                        Document.COLUMN_MIME_TYPE,
                        Document.COLUMN_SIZE,
                        Document.COLUMN_LAST_MODIFIED
                }, null, null, null);
                out.queryCount++;
                if (c == null) continue;

                int iId = c.getColumnIndex(Document.COLUMN_DOCUMENT_ID);
                int iName = c.getColumnIndex(Document.COLUMN_DISPLAY_NAME);
                int iMime = c.getColumnIndex(Document.COLUMN_MIME_TYPE);
                int iSize = c.getColumnIndex(Document.COLUMN_SIZE);
                int iTime = c.getColumnIndex(Document.COLUMN_LAST_MODIFIED);
                if (iId < 0 || iName < 0) continue;

                while (c.moveToNext()) {
                    String docId = c.getString(iId);
                    String name = c.getString(iName);
                    if (docId == null || name == null || name.isEmpty()) continue;

                    String mime = iMime >= 0 ? c.getString(iMime) : null;
                    boolean isDir = Document.MIME_TYPE_DIR.equals(mime);

                    String rel = dir.rel.isEmpty() ? name : dir.rel + "/" + name;

                    if (isDir) {
                        if (dir.depth + 1 <= MAX_DEPTH) {
                            queue.add(new Pending(docId, rel, dir.depth + 1));
                        } else {
                            out.truncated |= 2;
                        }
                        continue;
                    }

                    String lower = name.toLowerCase(Locale.ROOT);
                    String ext = extOf(lower);
                    boolean audio = AUDIO_EXT.contains(ext);
                    boolean sidecar = !audio && SIDECAR_EXT.contains(ext);
                    if (!audio && !sidecar) continue;

                    if (out.items.size() >= MAX_FILES) { out.truncated |= 4; break; }

                    long size = iSize >= 0 && !c.isNull(iSize) ? c.getLong(iSize) : -1L;
                    long mtime = iTime >= 0 && !c.isNull(iTime) ? c.getLong(iTime) : 0L;

                    String vpath = "saf:/" + root.name + "/" + rel;
                    Long dup = used.get(vpath);
                    if (dup != null) {
                        used.put(vpath, dup + 1);
                        vpath = "saf:/" + root.name + "/" + rel + "#" + dup;
                    } else {
                        used.put(vpath, 1L);
                    }

                    String uri;
                    try {
                        uri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId).toString();
                    } catch (Exception e) {
                        continue;
                    }

                    out.items.add(new Item(vpath, uri, size, mtime, audio));
                    if (audio) {
                        out.audioCount++;
                    } else {
                        String dirPath = "saf:/" + root.name + (dir.rel.isEmpty() ? "" : "/" + dir.rel);
                        String fname = rel.substring(rel.lastIndexOf('/') + 1);
                        int dot = fname.lastIndexOf('.');
                        String stem = dot > 0 ? fname.substring(0, dot) : fname;
                        Set<String> bag = out.lrcStems.get(dirPath);
                        if (bag == null) {
                            bag = new HashSet<>();
                            out.lrcStems.put(dirPath, bag);
                        }
                        bag.add(stem);
                    }
                }
            } catch (Exception e) {
                if (out.error == null) out.error = String.valueOf(e.getMessage());
            } finally {
                if (c != null) c.close();
                out.queryMs += (System.nanoTime() - t0) / 1_000_000L;
            }
        }
        return out;
    }

    static String extOf(String name) {
        int i = name.lastIndexOf('.');
        return i < 0 ? "" : name.substring(i);
    }
}
