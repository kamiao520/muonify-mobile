package cc.melody.muonify;

import android.content.ContentResolver;
import android.net.Uri;
import android.os.ParcelFileDescriptor;

import java.io.FileInputStream;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * 原生标签读取：ID3v2 / FLAC / MP4 / WAV。
 *
 * 为什么不下放给 JS：SAF 读一块 64KB 就要 44ms，其中 30ms 是固定往返；
 * 桌面那套「传 1MB 字节让 tags.js 解析」在手机上单首 164ms，
 * 三千首光读字节就十几个分钟。这里只把解析结果（几百字节）传回去。
 *
 * 全程按需读：先看魔数判定格式，再按结构跳读，不整文件载入。
 */
final class TagReader {

    static final class Tags {
        String title, artist, album, albumArtist, genre, year, track, lyrics, coverMime;
        double duration;
        byte[] cover;
        String format;
    }

    interface Source {
        byte[] read(long pos, int len) throws Exception;
        long size();
    }

    static final class ChannelSource implements Source {
        private final FileChannel ch;
        private final long len;
        ChannelSource(FileChannel ch, long len) { this.ch = ch; this.len = len; }
        @Override public long size() { return len; }
        @Override public byte[] read(long pos, int n) throws Exception {
            if (n <= 0 || pos < 0 || pos >= len) return new byte[0];
            int want = (int) Math.min(n, len - pos);
            ByteBuffer buf = ByteBuffer.allocate(want);
            ch.position(pos);
            int total = 0;
            while (total < want) {
                int r = ch.read(buf);
                if (r <= 0) break;
                total += r;
            }
            byte[] out = new byte[total];
            buf.flip();
            buf.get(out);
            return out;
        }
    }

    private static final Charset LATIN1 = StandardCharsets.ISO_8859_1;
    private static final Charset UTF8 = StandardCharsets.UTF_8;
    private static final Charset UTF16LE = StandardCharsets.UTF_16LE;
    private static final Charset UTF16BE = StandardCharsets.UTF_16BE;

    private static final int MAX_COVER = 4 * 1024 * 1024;

    private TagReader() {}

    /** 打开 URI 读标签；调用方负责关闭返回的句柄 */
    static Tags read(ContentResolver cr, Uri uri) {
        ParcelFileDescriptor pfd = null;
        try {
            pfd = cr.openFileDescriptor(uri, "r");
            if (pfd == null) return null;
            try (FileInputStream fis = new FileInputStream(pfd.getFileDescriptor())) {
                FileChannel ch = fis.getChannel();
                ChannelSource src = new ChannelSource(ch, ch.size());
                return read(src);
            }
        } catch (Exception e) {
            return null;
        } finally {
            if (pfd != null) try { pfd.close(); } catch (Exception ignored) {}
        }
    }

    static Tags read(Source src) throws Exception {
        byte[] head = src.read(0, 12);
        if (head.length < 8) return null;
        String magic4 = new String(head, 0, 4, LATIN1);

        if (magic4.startsWith("ID3")) return readId3(src);
        if ("fLaC".equals(magic4)) return readFlac(src);
        if ("RIFF".equals(magic4)) return readWav(src);
        if (head.length >= 12 && "ftyp".equals(new String(head, 4, 4, LATIN1))) return readMp4(src);

        // 无 ID3 头的裸 MP3：直接按帧估算时长，标题交给文件名
        if (looksMp3(head)) {
            Tags t = new Tags();
            t.format = "mp3";
            t.duration = mp3Duration(src, 0);
            return t;
        }
        return null;
    }

    private static boolean looksMp3(byte[] h) {
        return h.length >= 2 && (h[0] & 0xFF) == 0xFF && (h[1] & 0xE0) == 0xE0;
    }

    /* ==================== ID3v2 ==================== */

    private static Tags readId3(Source src) throws Exception {
        Tags t = new Tags();
        t.format = "mp3";

        byte[] h = src.read(0, 10);
        if (h.length < 10) return t;
        int ver = h[3] & 0xFF;
        int tagSize = syncsafe(h, 6);
        if (tagSize <= 0 || tagSize > 32 * 1024 * 1024) return t;

        byte[] body = src.read(10, Math.min(tagSize, 16 * 1024 * 1024));
        int p = 0;

        while (true) {
            String id;
            int fsize = 0;
            if (ver == 2) {
                if (p + 6 > body.length) break;
                id = new String(body, p, 3, LATIN1);
                if (!isFrameId(id, 3)) break;
                fsize = ((body[p + 3] & 0xFF) << 16) | ((body[p + 4] & 0xFF) << 8) | (body[p + 5] & 0xFF);
                p += 6;
            } else {
                if (p + 10 > body.length) break;
                id = new String(body, p, 4, LATIN1);
                if (!isFrameId(id, 4)) break;
                fsize = ver == 4 ? syncsafe(body, p + 4) : be32(body, p + 4);
                p += 10;
            }
            if (fsize <= 0 || p + fsize > body.length) break;

            switch (id) {
                case "TIT2": case "TT2": t.title = decodeText(body, p, fsize); break;
                case "TPE1": case "TP1": t.artist = decodeText(body, p, fsize); break;
                case "TALB": case "TAL": t.album = decodeText(body, p, fsize); break;
                case "TPE2": case "TP2": t.albumArtist = decodeText(body, p, fsize); break;
                case "TRCK": case "TRK": t.track = decodeText(body, p, fsize); break;
                case "TYER": case "TYE": case "TDRC": t.year = decodeText(body, p, fsize); break;
                case "TCON": case "TCO": t.genre = decodeText(body, p, fsize); break;
                case "USLT": case "ULT": t.lyrics = decodeLyrics(body, p, fsize); break;
                case "APIC": case "PIC":
                    if (t.cover == null) decodeApic(body, p, fsize, ver == 2, t);
                    break;
                default: break;
            }
            p += fsize;
        }

        t.duration = mp3Duration(src, 10L + tagSize);
        return t;
    }

    private static boolean isFrameId(String id, int n) {
        if (id.length() != n) return false;
        for (int i = 0; i < n; i++) {
            char c = id.charAt(i);
            if (!((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'))) return false;
        }
        return true;
    }

    private static String decodeText(byte[] b, int off, int len) {
        if (len <= 1) return null;
        int enc = b[off] & 0xFF;
        int start = off + 1;
        int n = len - 1;
        Charset cs = LATIN1;
        if (enc == 1) {
            if (n >= 2 && (b[start] & 0xFF) == 0xFF && (b[start + 1] & 0xFF) == 0xFE) {
                cs = UTF16LE; start += 2; n -= 2;
            } else if (n >= 2 && (b[start] & 0xFF) == 0xFE && (b[start + 1] & 0xFF) == 0xFF) {
                cs = UTF16BE; start += 2; n -= 2;
            } else {
                cs = UTF16LE;
            }
        } else if (enc == 2) {
            cs = UTF16BE;
        } else if (enc == 3) {
            cs = UTF8;
        }
        if (n <= 0) return null;
        String s = new String(b, start, n, cs);
        int z = s.indexOf('\0');
        if (z >= 0) s = s.substring(0, z);
        s = s.trim();
        return s.isEmpty() ? null : s;
    }

    private static String decodeLyrics(byte[] b, int off, int len) {
        if (len <= 4) return null;
        // enc(1) + language(3) + descriptor(null-terminated) + 正文
        int enc = b[off] & 0xFF;
        int p = off + 4;
        boolean wide = enc == 1 || enc == 2;
        int descEnd = p;
        int limit = off + len;
        if (wide) {
            while (descEnd + 1 < limit) {
                if (b[descEnd] == 0 && b[descEnd + 1] == 0) { descEnd += 2; break; }
                descEnd += 2;
            }
        } else {
            while (descEnd < limit && b[descEnd] != 0) descEnd++;
            descEnd++;
        }
        if (descEnd >= limit) return null;
        Charset cs = enc == 3 ? UTF8 : (wide ? UTF16LE : LATIN1);
        String s = new String(b, descEnd, limit - descEnd, cs);
        int z = s.indexOf('\0');
        if (z >= 0) s = s.substring(0, z);
        s = s.trim();
        return s.isEmpty() ? null : s;
    }

    private static void decodeApic(byte[] b, int off, int len, boolean v22, Tags t) {
        try {
            int p = off;
            int end = off + len;
            p++; // encoding
            String mime;
            if (v22) {
                String fmt = new String(b, p, 3, LATIN1);
                p += 3;
                mime = fmt.equalsIgnoreCase("PNG") ? "image/png" : "image/jpeg";
            } else {
                int s = p;
                while (p < end && b[p] != 0) p++;
                mime = new String(b, s, p - s, LATIN1);
                p++;
            }
            if (p >= end) return;
            p++; // picture type
            // 描述串
            boolean wide = (b[off] & 0xFF) == 1 || (b[off] & 0xFF) == 2;
            if (wide) {
                while (p + 1 < end && !(b[p] == 0 && b[p + 1] == 0)) p += 2;
                p += 2;
            } else {
                while (p < end && b[p] != 0) p++;
                p++;
            }
            int dataLen = end - p;
            if (dataLen <= 0 || dataLen > MAX_COVER) return;
            byte[] img = new byte[dataLen];
            System.arraycopy(b, p, img, 0, dataLen);
            t.cover = img;
            t.coverMime = guessMime(img, mime);
        } catch (Exception ignored) {
        }
    }

    /* ==================== MP3 时长 ==================== */

    private static double mp3Duration(Source src, long audioStart) throws Exception {
        byte[] buf = src.read(audioStart, 64 * 1024);
        if (buf.length < 4) return 0;

        for (int i = 0; i + 4 <= buf.length && i < 8192; i++) {
            if ((buf[i] & 0xFF) != 0xFF || (buf[i + 1] & 0xE0) != 0xE0) continue;

            int b1 = buf[i + 1] & 0xFF;
            int b2 = buf[i + 2] & 0xFF;
            int verBits = (b1 >> 3) & 0x03;   // 0=2.5, 2=2, 3=1
            int layerBits = (b1 >> 1) & 0x03;
            int brIdx = (b2 >> 4) & 0x0F;
            int srIdx = (b2 >> 2) & 0x03;
            if (verBits == 1 || layerBits == 0 || brIdx == 0 || brIdx == 15 || srIdx == 3) continue;

            int[] brTable = verBits == 3
                    ? new int[] {0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320}
                    : new int[] {0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160};
            int[] srTable = verBits == 3
                    ? new int[] {44100, 48000, 32000}
                    : (verBits == 2 ? new int[] {22050, 24000, 16000} : new int[] {11025, 12000, 8000});

            int kbps = brTable[brIdx];
            int sr = srTable[srIdx];
            if (kbps <= 0 || sr <= 0) continue;

            long audioBytes = src.size() - (audioStart + i);
            if (audioBytes <= 0) return 0;
            return audioBytes * 8.0 / (kbps * 1000.0);
        }
        return 0;
    }

    /* ==================== FLAC ==================== */

    private static Tags readFlac(Source src) throws Exception {
        Tags t = new Tags();
        t.format = "flac";
        long size = src.size();
        long p = 4;

        while (p + 4 <= size) {
            byte[] bh = src.read(p, 4);
            if (bh.length < 4) break;
            int type = bh[0] & 0x7F;
            boolean last = (bh[0] & 0x80) != 0;
            int len = ((bh[1] & 0xFF) << 16) | ((bh[2] & 0xFF) << 8) | (bh[3] & 0xFF);
            p += 4;
            if (len < 0 || p + len > size) break;

            if (type == 0) {
                byte[] b = src.read(p, Math.min(len, 64));
                if (b.length >= 18) {
                    int sr = ((b[10] & 0xFF) << 12) | ((b[11] & 0xFF) << 4) | ((b[12] & 0xFF) >> 4);
                    long total = ((long) (b[13] & 0x0F) << 32)
                            | ((long) (b[14] & 0xFF) << 24) | ((long) (b[15] & 0xFF) << 16)
                            | ((long) (b[16] & 0xFF) << 8) | (long) (b[17] & 0xFF);
                    if (sr > 0 && total > 0) t.duration = (double) total / sr;
                }
            } else if (type == 4) {
                byte[] b = src.read(p, Math.min(len, 1024 * 1024));
                parseVorbis(b, t);
            } else if (type == 6 && t.cover == null) {
                if (len <= MAX_COVER + 4096) {
                    byte[] b = src.read(p, len);
                    int q = 0;
                    q += 4;                                   // picture type
                    int mimeLen = be32(b, q); q += 4;
                    String mime = mimeLen > 0 && q + mimeLen <= b.length ? new String(b, q, mimeLen, LATIN1) : "image/jpeg";
                    q += mimeLen;
                    int descLen = be32(b, q); q += 4;
                    q += descLen;
                    q += 16;                                  // w/h/depth/colors
                    int dataLen = be32(b, q); q += 4;
                    if (dataLen > 0 && q + dataLen <= b.length && dataLen <= MAX_COVER) {
                        byte[] img = new byte[dataLen];
                        System.arraycopy(b, q, img, 0, dataLen);
                        t.cover = img;
                        t.coverMime = guessMime(img, mime);
                    }
                }
            }

            if (last) break;
            p += len;
        }
        return t;
    }

    private static void parseVorbis(byte[] b, Tags t) {
        try {
            int p = 0;
            int vlen = le32(b, p); p += 4;
            if (vlen < 0 || p + vlen > b.length) return;
            p += vlen;
            int count = le32(b, p); p += 4;
            for (int i = 0; i < count && p + 4 <= b.length; i++) {
                int clen = le32(b, p); p += 4;
                if (clen < 0 || p + clen > b.length) break;
                String kv = new String(b, p, clen, UTF8);
                p += clen;
                int eq = kv.indexOf('=');
                if (eq <= 0) continue;
                String k = kv.substring(0, eq).toUpperCase(Locale.ROOT);
                String v = kv.substring(eq + 1).trim();
                if (v.isEmpty()) continue;
                switch (k) {
                    case "TITLE": if (t.title == null) t.title = v; break;
                    case "ARTIST": if (t.artist == null) t.artist = v; break;
                    case "ALBUM": if (t.album == null) t.album = v; break;
                    case "ALBUMARTIST": case "ALBUM ARTIST": t.albumArtist = v; break;
                    case "TRACKNUMBER": t.track = v; break;
                    case "DATE": if (t.year == null) t.year = v; break;
                    case "GENRE": if (t.genre == null) t.genre = v; break;
                    case "LYRICS": case "UNSYNCEDLYRICS": if (t.lyrics == null) t.lyrics = v; break;
                    default: break;
                }
            }
        } catch (Exception ignored) {
        }
    }

    /* ==================== MP4 / M4A ==================== */

    private static Tags readMp4(Source src) throws Exception {
        Tags t = new Tags();
        t.format = "m4a";
        long size = src.size();
        long p = 0;

        while (p + 8 <= size) {
            byte[] h = src.read(p, 8);
            if (h.length < 8) break;
            long asize = be32(h, 0) & 0xFFFFFFFFL;
            String type = new String(h, 4, 4, LATIN1);
            long hdr = 8;
            if (asize == 1) {
                byte[] h2 = src.read(p + 8, 8);
                if (h2.length < 8) break;
                asize = be64(h2, 0);
                hdr = 16;
            } else if (asize == 0) {
                asize = size - p;
            }
            if (asize < hdr) break;

            if ("moov".equals(type)) {
                int want = (int) Math.min(asize - hdr, 16 * 1024 * 1024);
                byte[] moov = src.read(p + hdr, want);
                parseMoov(moov, t);
                break;
            }
            p += asize;
        }
        return t;
    }

    private static void parseMoov(byte[] b, Tags t) {
        walkAtoms(b, 0, b.length, (type, off, len) -> {
            if ("mvhd".equals(type)) {
                try {
                    int ver = b[off] & 0xFF;
                    if (ver == 1) {
                        long timescale = be32(b, off + 20) & 0xFFFFFFFFL;
                        long dur = be64(b, off + 24);
                        if (timescale > 0) t.duration = (double) dur / timescale;
                    } else {
                        long timescale = be32(b, off + 12) & 0xFFFFFFFFL;
                        long dur = be32(b, off + 16) & 0xFFFFFFFFL;
                        if (timescale > 0) t.duration = (double) dur / timescale;
                    }
                } catch (Exception ignored) {}
            } else if ("udta".equals(type)) {
                walkAtoms(b, off, off + len, (t2, o2, l2) -> {
                    if ("meta".equals(t2)) {
                        // meta 是 full box：跳过 4 字节 version/flags
                        walkAtoms(b, o2 + 4, o2 + l2, (t3, o3, l3) -> {
                            if ("ilst".equals(t3)) parseIlst(b, o3, o3 + l3, t);
                        });
                    }
                });
            } else if ("meta".equals(type)) {
                walkAtoms(b, off + 4, off + len, (t2, o2, l2) -> {
                    if ("ilst".equals(t2)) parseIlst(b, o2, o2 + l2, t);
                });
            }
        });
    }

    private interface AtomVisitor { void visit(String type, int off, int len); }

    private static void walkAtoms(byte[] b, int start, int end, AtomVisitor v) {
        int p = start;
        while (p + 8 <= end) {
            long asize = be32(b, p) & 0xFFFFFFFFL;
            if (asize < 8) return;
            String type = new String(b, p + 4, 4, LATIN1);
            int off = p + 8;
            int len = (int) Math.min(asize - 8, end - off);
            if (len < 0) return;
            try { v.visit(type, off, len); } catch (Exception ignored) {}
            p += (int) asize;
        }
    }

    private static void parseIlst(byte[] b, int start, int end, Tags t) {
        walkAtoms(b, start, end, (type, off, len) -> {
            // 每一项内部是一个 data atom
            walkAtoms(b, off, off + len, (dt, doff, dlen) -> {
                if (!"data".equals(dt) || dlen < 8) return;
                int dataType = be32(b, doff) & 0x00FFFFFF;
                int payloadOff = doff + 8;            // type(4) + locale(4)
                int payloadLen = dlen - 8;
                if (payloadLen <= 0) return;

                if ("covr".equals(type)) {
                    if (t.cover != null || payloadLen > MAX_COVER) return;
                    byte[] img = new byte[payloadLen];
                    System.arraycopy(b, payloadOff, img, 0, payloadLen);
                    t.cover = img;
                    t.coverMime = dataType == 14 ? "image/png" : "image/jpeg";
                    return;
                }
                if (dataType != 1 && dataType != 0) return;

                String val;
                if (dataType == 1) {
                    val = new String(b, payloadOff, payloadLen, UTF8).trim();
                } else {
                    if ("trkn".equals(type)) {
                        int trk = payloadLen >= 4 ? ((b[payloadOff + 2] & 0xFF) << 8) | (b[payloadOff + 3] & 0xFF) : 0;
                        val = trk > 0 ? String.valueOf(trk) : null;
                    } else if ("gnre".equals(type)) {
                        val = payloadLen >= 2 ? String.valueOf(((b[payloadOff] & 0xFF) << 8) | (b[payloadOff + 1] & 0xFF)) : null;
                    } else {
                        val = null;
                    }
                }
                if (val == null || val.isEmpty()) return;

                switch (type) {
                    case "\u00a9nam": if (t.title == null) t.title = val; break;
                    case "\u00a9ART": if (t.artist == null) t.artist = val; break;
                    case "\u00a9alb": if (t.album == null) t.album = val; break;
                    case "aART": t.albumArtist = val; break;
                    case "\u00a9day": if (t.year == null) t.year = val; break;
                    case "\u00a9gen": if (t.genre == null) t.genre = val; break;
                    case "\u00a9lyr": if (t.lyrics == null) t.lyrics = val; break;
                    case "trkn": t.track = val; break;
                    default: break;
                }
            });
        });
    }

    /* ==================== WAV ==================== */

    private static Tags readWav(Source src) throws Exception {
        Tags t = new Tags();
        t.format = "wav";
        long size = src.size();
        long p = 12;                                   // 跳过 RIFF....WAVE
        long dataBytes = 0;
        long byteRate = 0;

        while (p + 8 <= size) {
            byte[] h = src.read(p, 8);
            if (h.length < 8) break;
            String id = new String(h, 0, 4, LATIN1);
            long clen = le32(h, 4) & 0xFFFFFFFFL;
            p += 8;
            if (clen < 0 || p + clen > size + 1) break;

            if ("fmt ".equals(id)) {
                byte[] b = src.read(p, (int) Math.min(clen, 32));
                if (b.length >= 12) byteRate = le32(b, 8) & 0xFFFFFFFFL;
            } else if ("data".equals(id)) {
                dataBytes = clen;
            } else if ("LIST".equals(id) && clen < 1024 * 1024) {
                byte[] b = src.read(p, (int) clen);
                if (b.length >= 4 && "INFO".equals(new String(b, 0, 4, LATIN1))) {
                    int q = 4;
                    while (q + 8 <= b.length) {
                        String sid = new String(b, q, 4, LATIN1);
                        int slen = le32(b, q + 4);
                        q += 8;
                        if (slen <= 0 || q + slen > b.length) break;
                        String val = new String(b, q, slen, UTF8).replace("\0", "").trim();
                        switch (sid) {
                            case "INAM": if (t.title == null && !val.isEmpty()) t.title = val; break;
                            case "IART": if (t.artist == null && !val.isEmpty()) t.artist = val; break;
                            case "IPRD": if (t.album == null && !val.isEmpty()) t.album = val; break;
                            case "ICRD": if (t.year == null && !val.isEmpty()) t.year = val; break;
                            case "IGNR": if (t.genre == null && !val.isEmpty()) t.genre = val; break;
                            default: break;
                        }
                        q += slen + (slen & 1);
                    }
                }
            }
            p += clen + (clen & 1);
        }

        if (byteRate > 0 && dataBytes > 0) t.duration = (double) dataBytes / byteRate;
        return t;
    }

    /* ==================== 工具 ==================== */

    private static int syncsafe(byte[] b, int off) {
        if (b.length < off + 4) return 0;
        return ((b[off] & 0x7F) << 21) | ((b[off + 1] & 0x7F) << 14)
                | ((b[off + 2] & 0x7F) << 7) | (b[off + 3] & 0x7F);
    }

    private static int be32(byte[] b, int off) {
        if (b.length < off + 4) return 0;
        return ((b[off] & 0xFF) << 24) | ((b[off + 1] & 0xFF) << 16)
                | ((b[off + 2] & 0xFF) << 8) | (b[off + 3] & 0xFF);
    }

    private static long be64(byte[] b, int off) {
        if (b.length < off + 8) return 0;
        return ((long) be32(b, off) << 32) | (be32(b, off + 4) & 0xFFFFFFFFL);
    }

    private static int le32(byte[] b, int off) {
        if (b.length < off + 4) return 0;
        return (b[off] & 0xFF) | ((b[off + 1] & 0xFF) << 8)
                | ((b[off + 2] & 0xFF) << 16) | ((b[off + 3] & 0xFF) << 24);
    }

    private static String guessMime(byte[] img, String fallback) {
        if (img.length > 3 && (img[0] & 0xFF) == 0x89 && img[1] == 'P') return "image/png";
        if (img.length > 2 && img[0] == 'G' && img[1] == 'I') return "image/gif";
        if (img.length > 11 && img[8] == 'W' && img[9] == 'E') return "image/webp";
        if (img.length > 2 && img[0] == 'B' && img[1] == 'M') return "image/bmp";
        if (img.length > 2 && (img[0] & 0xFF) == 0xFF && (img[1] & 0xFF) == 0xD8) return "image/jpeg";
        return fallback == null || fallback.isEmpty() ? "image/jpeg" : fallback;
    }
}
