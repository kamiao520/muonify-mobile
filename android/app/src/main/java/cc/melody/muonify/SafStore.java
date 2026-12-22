package cc.melody.muonify;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;

/**
 * SAF 虚拟路径索引。
 *
 * 前端把 track.path 当普通文件路径用：baseName() 按 '/' 切、readLrc() 拼出
 * "同目录/同名.lrc"。但 SAF 给的 documentId 是 "primary:Music/x/y.mp3" 这种
 * 带冒号的东西，直接当路径用会切错。所以这里维护一层映射：
 *
 *   saf:/Music/周杰伦/叶惠美/03 晴天.mp3
 *        └ root 名 ┘└──── 相对路径 ────┘
 *
 * 第一段是用户选中的根目录名，其余是相对路径。前端按 '/' 切完全正常，
 * 真实 URI 只在原生侧出现，不污染业务层。
 *
 * 索引同时缓存 size/mtime：前端每首歌都会调一次 stat()，
 * 若每次回 ContentResolver 查一遍，三千首就是三千次 IPC。
 */
final class SafStore {

    static final class Root {
        final String name;
        final String treeUri;
        final String docId;
        Root(String name, String treeUri, String docId) {
            this.name = name;
            this.treeUri = treeUri;
            this.docId = docId;
        }
    }

    static final class Node {
        final String uri;
        final long size;
        final long mtime;
        Node(String uri, long size, long mtime) {
            this.uri = uri;
            this.size = size;
            this.mtime = mtime;
        }
    }

    private static final int VERSION = 1;

    private final File file;
    private final List<Root> roots = new ArrayList<>();
    private final Map<String, Node> files = new HashMap<>();

    /* 目录 → 该目录下的文件名集合。
       前端每首歌都会试 3 个侧车歌词候选（.lrc/.LRC/.txt），绝大多数不存在。
       没有这张表的话，每次未命中都要回 ContentResolver 问一遍，
       三千首就是近万次 binder 往返，实测能把导入拖成分钟级。
       索引本来就收进了 .lrc/.txt，直接反推即可，不额外占空间。 */
    private final Map<String, java.util.Set<String>> dirFiles = new HashMap<>();

    SafStore(File dir) {
        this.file = new File(dir, "saf-index.json");
        load();
    }

    synchronized List<Root> roots() {
        return new ArrayList<>(roots);
    }

    synchronized Root findRoot(String name) {
        for (Root r : roots) if (r.name.equals(name)) return r;
        return null;
    }

    /** 根目录名重名时补 -2 / -3，否则虚拟路径会撞车 */
    synchronized String uniqueName(String base) {
        String name = base == null || base.isEmpty() ? "音乐" : base;
        if (findRoot(name) == null) return name;
        int n = 2;
        while (findRoot(name + "-" + n) != null) n++;
        return name + "-" + n;
    }

    synchronized void addRoot(Root r) {
        roots.add(r);
    }

    synchronized void removeRoot(String name) {
        Root r = findRoot(name);
        if (r == null) return;
        roots.remove(r);
        String prefix = "saf:/" + name + "/";
        String exact = "saf:/" + name;
        files.keySet().removeIf(k -> k.equals(exact) || k.startsWith(prefix));
    }

    synchronized Node get(String vpath) {
        return files.get(vpath);
    }

    synchronized boolean has(String vpath) {
        return files.containsKey(vpath);
    }

    /** 整库替换：扫描是全量重建，避免残留已删文件 */
    synchronized void replaceAll(String rootName, Map<String, Node> found) {
        String prefix = "saf:/" + rootName + "/";
        files.keySet().removeIf(k -> k.startsWith(prefix));
        files.putAll(found);
        rebuildDirIndex();
    }

    private void rebuildDirIndex() {
        dirFiles.clear();
        for (String k : files.keySet()) {
            int i = k.lastIndexOf('/');
            if (i <= 5) continue;
            String dir = k.substring(0, i);
            String name = k.substring(i + 1);
            java.util.Set<String> s = dirFiles.get(dir);
            if (s == null) {
                s = new java.util.HashSet<>();
                dirFiles.put(dir, s);
            }
            s.add(name);
        }
    }

    /**
     * 目录里到底有没有这个文件。
     * 返回 null 表示该目录没被索引过（不能下结论），调用方需走慢路径。
     */
    synchronized Boolean hasInDir(String dirVpath, String name) {
        java.util.Set<String> s = dirFiles.get(dirVpath);
        if (s == null) return null;
        return s.contains(name);
    }

    synchronized int size() {
        return files.size();
    }

    File indexFile() {
        return file;
    }

    /** 诊断用：抽样几个 key，确认索引里的路径形态 */
    synchronized List<String> sampleKeys(int n) {
        List<String> out = new ArrayList<>();
        for (String k : files.keySet()) {
            out.add(k);
            if (out.size() >= n) break;
        }
        return out;
    }

    /** 按父目录 + 文件名反查：侧车 .lrc 不在音频索引里，要现找 */
    synchronized Node findByTail(String vpath) {
        Node direct = files.get(vpath);
        if (direct != null) return direct;
        return null;
    }

    /* ---------------- 持久化 ---------------- */

    synchronized void load() {
        if (!file.isFile()) return;
        try (InputStream in = new FileInputStream(file)) {
            byte[] buf = new byte[(int) file.length()];
            int off = 0;
            while (off < buf.length) {
                int n = in.read(buf, off, buf.length - off);
                if (n < 0) break;
                off += n;
            }
            JSONObject root = new JSONObject(new String(buf, 0, off, StandardCharsets.UTF_8));
            if (root.optInt("v") != VERSION) return;

            JSONArray rs = root.optJSONArray("roots");
            if (rs != null) {
                for (int i = 0; i < rs.length(); i++) {
                    JSONObject o = rs.getJSONObject(i);
                    String name = o.optString("name");
                    String uri = o.optString("uri");
                    if (!name.isEmpty() && !uri.isEmpty()) {
                        roots.add(new Root(name, uri, o.optString("docId")));
                    }
                }
            }

            JSONObject fs = root.optJSONObject("files");
            if (fs != null) {
                Iterator<String> it = fs.keys();
                while (it.hasNext()) {
                    String k = it.next();
                    JSONObject o = fs.getJSONObject(k);
                    files.put(k, new Node(o.optString("uri"), o.optLong("size"), o.optLong("mtime")));
                }
            }
            rebuildDirIndex();
        } catch (Exception ignored) {
            /* 索引坏了就当成空的，下次扫描会重建 */
        }
    }

    synchronized void save() {
        try {
            JSONObject root = new JSONObject();
            root.put("v", VERSION);

            JSONArray rs = new JSONArray();
            for (Root r : roots) {
                JSONObject o = new JSONObject();
                o.put("name", r.name);
                o.put("uri", r.treeUri);
                o.put("docId", r.docId);
                rs.put(o);
            }
            root.put("roots", rs);

            JSONObject fs = new JSONObject();
            for (Map.Entry<String, Node> e : files.entrySet()) {
                JSONObject o = new JSONObject();
                o.put("uri", e.getValue().uri);
                o.put("size", e.getValue().size);
                o.put("mtime", e.getValue().mtime);
                fs.put(e.getKey(), o);
            }
            root.put("files", fs);

            File tmp = new File(file.getParentFile(), file.getName() + ".tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(root.toString().getBytes(StandardCharsets.UTF_8));
                out.flush();
            }
            if (!tmp.renameTo(file)) {
                // 某些机型 rename 会失败，退回直接覆盖
                try (FileOutputStream out = new FileOutputStream(file)) {
                    out.write(root.toString().getBytes(StandardCharsets.UTF_8));
                }
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        } catch (Exception ignored) {
        }
    }
}
