package cc.melody.muonify;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.os.SystemClock;
import android.util.TypedValue;
import android.view.MotionEvent;
import android.view.View;

import java.util.ArrayList;
import java.util.List;

/**
 * 桌面歌词 D2「经典 · 双行」—— 无底座的纯文字悬浮层。
 *
 * 只做绘制与手势，不碰 WindowManager：
 *  - 当前句 34sp 粗体，已唱到的字用暖金渐变亮起，未唱的部分暖白；
 *  - 下一句 19sp 半透预告；
 *  - 深色背景：白字 + 黑描边黑柔影；浅色背景：深字 + 白描边白柔影（自动）；
 *  - 未锁定时右侧有一枚会自己淡出的锁头，锁定后整层只剩文字（由 Service 设触摸穿透）。
 *
 * 设计稿见 design/round16-design-board.html 的 D2 区块。
 */
public class LyricOverlayView extends View {

    /** 一行歌词（由 JS 侧解析好推过来，逐词时间可为空） */
    public static class RawLine {
        public double t;
        public double end;
        public String text;
        public double[] wt;
        public double[] wd;
        public String[] wtext;

        public RawLine(double t, double end, String text, double[] wt, double[] wd, String[] wtext) {
            this.t = t;
            this.end = end;
            this.text = text == null ? "" : text;
            this.wt = wt;
            this.wd = wd;
            this.wtext = wtext;
        }
    }

    public interface Listener {
        void onLockTap();
        void onTap();
        void onLongPress();
        void onDragStart();
        void onDrag(float dx, float dy);
        void onDragEnd();
        void onOpacityStart();
        void onOpacityDrag(float dy);
        void onOpacityEnd();
        void onSizeChanged(int w, int h);
    }

    /** 字号档：小 / 标准 / 大（0.88 / 1.0 / 1.15 倍） */
    private static final float[] SIZE_SCALE = {0.88f, 1.0f, 1.15f};
    private static final float BASE_CUR_SP = 34f;
    private static final float BASE_NXT_SP = 19f;

    private static final long LOCK_HOLD_MS = 2600;
    private static final long LINE_ANIM_MS = 180;
    private static final long LONG_PRESS_MS = 560;

    private final float density;
    private final float scaledDensity;

    // 配置
    private int sizeStep = 1;
    private int toneMode = 0; // 0 自动 / 1 白字(深色) / 2 深字(浅色)
    private boolean locked = false;
    private boolean systemNight = false;

    // 文档与时钟
    private List<RawLine> lines = new ArrayList<RawLine>();
    private int docVersion = 0;
    private double clockPos = 0;
    private long clockAt = 0;
    private boolean playing = false;
    private int curIdx = -3;
    private int nextIdx = -3;

    // 排版结果
    private static class Glyph {
        String ch;
        float x;
        double t0, t1;
    }

    private static class Row {
        float left, right, width, top, baseline;
        final List<Glyph> glyphs = new ArrayList<Glyph>();
    }

    private static class Block {
        final List<Row> rows = new ArrayList<Row>();
        float height;
    }

    private Block curBlock;
    private Block nextBlock;
    private int laidCur = -99;
    private int laidNext = -99;
    private int laidVer = -1;
    private int laidSize = -1;
    private float contentW = -1;

    // 画笔（复用一个对象，绘制时切颜色/着色器）
    private final Paint curFill = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint curStroke = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint curGrad = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint nxtFill = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint nxtStroke = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint lockPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint lockDot = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path lockShackle = new Path();
    private final RectF lockBody = new RectF();

    private final float padL, padR, padT, padB;
    private float curSize, nxtSize, curLineH, nxtLineH, gap;

    // 动画与锁头
    private long lineAnimAt = 0;
    private long lockShownUntil = 0;
    private float lockAlpha = 0;
    private long lastFrameAt = 0;
    private long lastInvalidateAt = 0;
    private boolean ticking = false;
    private float lockCx = 0, lockCy = 0;

    // 手势
    private Listener listener;
    private float downRawX, downRawY, lastRawX, lastRawY;
    private boolean dragging = false;
    private boolean longFired = false;
    private boolean opMode = false;
    private boolean lockHit = false;
    private float lastOpY = 0;
    private int slop;
    private final Runnable longPressRun = new Runnable() {
        @Override
        public void run() {
            if (dragging || opMode || longFired) return;
            longFired = true;
            if (listener != null) listener.onLongPress();
        }
    };

    public LyricOverlayView(Context ctx) {
        super(ctx);
        density = ctx.getResources().getDisplayMetrics().density;
        scaledDensity = ctx.getResources().getDisplayMetrics().scaledDensity;
        padL = dp(14);
        // 右侧多留一点：锁头画在这条留白里，不压字
        padR = dp(36);
        padT = dp(12);
        padB = dp(12);
        slop = (int) (dp(8));
        systemNight = (ctx.getResources().getConfiguration().uiMode
                & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        curStroke.setStyle(Paint.Style.STROKE);
        curStroke.setStrokeJoin(Paint.Join.ROUND);
        curStroke.setStrokeCap(Paint.Cap.ROUND);
        nxtStroke.setStyle(Paint.Style.STROKE);
        nxtStroke.setStrokeJoin(Paint.Join.ROUND);
        nxtStroke.setStrokeCap(Paint.Cap.ROUND);
        curGrad.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
        curFill.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
        curStroke.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
        Typeface nextTf = Typeface.create("sans-serif-medium", Typeface.NORMAL);
        nxtFill.setTypeface(nextTf);
        nxtStroke.setTypeface(nextTf);
        lockPaint.setStyle(Paint.Style.STROKE);
        lockPaint.setStrokeJoin(Paint.Join.ROUND);
        lockPaint.setStrokeCap(Paint.Cap.ROUND);
        lockPaint.setStrokeWidth(1.8f);
        lockDot.setStyle(Paint.Style.FILL);
        // 未锁定锁头（开口）的矢量：viewBox 24×24，与设计稿 #i-unlock 同一条路径
        lockBody.set(5f, 10.4f, 19f, 20.4f);
        lockShackle.moveTo(8.2f, 10.4f);
        lockShackle.lineTo(8.2f, 7.8f);
        lockShackle.arcTo(new RectF(8.2f, 4.0f, 15.8f, 11.6f), 180f, 156f, false);
    }

    public void setListener(Listener l) {
        listener = l;
    }

    private float dp(float v) {
        return v * density;
    }

    private float sp(float v) {
        return v * scaledDensity;
    }

    /* ==================== 对外状态 ==================== */

    public void setLyrics(List<RawLine> list, int version) {
        lines = list == null ? new ArrayList<RawLine>() : list;
        docVersion = version;
        laidVer = -1;
        curIdx = -3;
        nextIdx = -3;
        curBlock = null;
        nextBlock = null;
        invalidateNow();
    }

    public void setClock(double posSec, boolean isPlaying) {
        clockPos = posSec;
        clockAt = SystemClock.uptimeMillis();
        playing = isPlaying;
        // 暂停时也要跑一轮：把行定位、尾帧逐字和淡出画对
        startTick();
        invalidateNow();
    }

    public void setStyle(int sizeStep, int toneMode, boolean lockedNow) {
        int sz = Math.max(0, Math.min(2, sizeStep));
        if (sz != sizeStep) {
            sizeStep = sz;
            laidSize = -1;
        }
        this.sizeStep = sizeStep;
        this.toneMode = toneMode;
        boolean wasLocked = locked;
        locked = lockedNow;
        if (locked && !wasLocked) {
            lockAlpha = 0f;
            lockHit = false;
            dragging = false;
            removeCallbacks(longPressRun);
        }
        startTick();
        invalidateNow();
    }

    public void onConfig(boolean night) {
        systemNight = night;
        laidCur = -99; // 配置变化（旋转/字体缩放）后重新排版
        invalidateNow();
    }

    private boolean isDark() {
        if (toneMode == 1) return true;
        if (toneMode == 2) return false;
        return systemNight;
    }

    private void invalidateNow() {
        invalidate();
        startTick();
    }

    private double nowPos() {
        long d = SystemClock.uptimeMillis() - clockAt;
        if (d < 0) d = 0;
        // 暂停时位置不动；播放时按本地时钟外推（JS 每 ~250ms 校准一次）
        return clockPos + (playing ? d / 1000.0 : 0.0);
    }

    /* ==================== 帧循环 ==================== */

    private final Runnable frame = new Runnable() {
        @Override
        public void run() {
            ticking = false;
            long now = SystemClock.uptimeMillis();
            boolean needDraw = false;
            boolean keep = false;

            if (lines != null && !lines.isEmpty()) {
                double t = nowPos();
                int idx = activeIndex(t);
                int wantCur = idx < 0 ? 0 : idx;
                if (wantCur != curIdx) {
                    curIdx = wantCur;
                    nextIdx = curIdx + 1 < lines.size() ? curIdx + 1 : -1;
                    lineAnimAt = idx < 0 ? 0 : now; // 开场前不播入场动画
                    // 换句后行数可能变（长句折两行），窗口高度要重新量
                    requestLayout();
                    needDraw = true;
                    keep = true;
                }
                if (playing) keep = true;
            }

            // 锁头：未锁定、触摸后 2.6 秒内可见，随后淡出
            long dt = lastFrameAt == 0 ? 0 : Math.min(80, now - lastFrameAt);
            lastFrameAt = now;
            float target = (!locked && now < lockShownUntil && !lines.isEmpty()) ? 1f : 0f;
            if (lockAlpha != target) {
                float step = dt / 200f;
                if (lockAlpha < target) lockAlpha = Math.min(target, lockAlpha + step);
                else lockAlpha = Math.max(target, lockAlpha - step);
                needDraw = true;
                if (lockAlpha != target) keep = true;
            }
            if (lineAnimAt > 0 && now - lineAnimAt < LINE_ANIM_MS) {
                needDraw = true;
                keep = true;
            }

            if (needDraw && now - lastInvalidateAt >= 28) {
                lastInvalidateAt = now;
                invalidate();
            } else if (needDraw) {
                keep = true;
            }
            if (keep) scheduleFrame();
        }
    };

    private void scheduleFrame() {
        if (ticking) return;
        ticking = true;
        postOnAnimation(frame);
    }

    private void startTick() {
        lastFrameAt = 0;
        scheduleFrame();
    }

    private int activeIndex(double t) {
        int lo = 0, hi = lines.size() - 1, ans = -1;
        while (lo <= hi) {
            int mid = (lo + hi) >>> 1;
            if (lines.get(mid).t <= t + 0.001) {
                ans = mid;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        return ans;
    }

    /* ==================== 排版 ==================== */

    private float contentWidth() {
        return contentW > 0 ? contentW : 0;
    }

    @Override
    protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
        int w = MeasureSpec.getSize(widthMeasureSpec);
        if (w <= 0) w = getResources().getDisplayMetrics().widthPixels;
        float cw = w - padL - padR;
        if (cw != contentW) {
            contentW = cw;
            laidCur = -99; // 宽度变了，折行要重算
        }
        ensureLayout();
        int h = (int) Math.ceil(totalHeight());
        setMeasuredDimension(w, Math.max(1, h));
    }

    @Override
    protected void onSizeChanged(int w, int h, int oldw, int oldh) {
        super.onSizeChanged(w, h, oldw, oldh);
        placeLock();
        if (listener != null && (w != oldw || h != oldh)) listener.onSizeChanged(w, h);
    }

    @Override
    protected void onLayout(boolean changed, int left, int top, int right, int bottom) {
        super.onLayout(changed, left, top, right, bottom);
        float cw = getWidth() - padL - padR;
        if (cw > 0 && cw != contentW) {
            contentW = cw;
            laidCur = -99;
            placeLock();
        }
    }

    private float totalHeight() {
        float h = padT + padB;
        if (curBlock != null && !curBlock.rows.isEmpty()) h += curBlock.height;
        if (nextBlock != null && !nextBlock.rows.isEmpty()) h += gap + nextBlock.height;
        return h;
    }

    private void configurePaints() {
        float sc = SIZE_SCALE[Math.max(0, Math.min(2, sizeStep))];
        curSize = sp(BASE_CUR_SP * sc);
        nxtSize = sp(BASE_NXT_SP * sc);
        curLineH = curSize * 1.3f;
        nxtLineH = nxtSize * 1.4f;
        gap = dp(6f);
        curFill.setTextSize(curSize);
        curStroke.setTextSize(curSize);
        curGrad.setTextSize(curSize);
        nxtFill.setTextSize(nxtSize);
        nxtStroke.setTextSize(nxtSize);
        curStroke.setStrokeWidth(curSize * 0.04f);
        nxtStroke.setStrokeWidth(nxtSize * 0.05f);
    }

    private void ensureLayout() {
        if (lines == null || lines.isEmpty() || getWidth() <= 0) {
            curBlock = null;
            nextBlock = null;
            return;
        }
        configurePaints();
        int ci = curIdx < 0 ? 0 : curIdx;
        int ni = nextIdx < 0 ? -1 : nextIdx;
        if (laidCur == ci && laidNext == ni && laidVer == docVersion
                && laidSize == sizeStep) {
            return;
        }
        laidCur = ci;
        laidNext = ni;
        laidVer = docVersion;
        laidSize = sizeStep;
        float maxW = Math.max(dp(40), contentWidth());
        curBlock = layoutBlock(lines.get(ci), curSize, curLineH, true, maxW, true);
        nextBlock = (ni >= 0 && ni < lines.size())
                ? layoutBlock(lines.get(ni), nxtSize, nxtLineH, false, maxW, false)
                : null;
        placeLock();
    }

    /** 锁头位置：右侧留白正中，垂直对齐当前句第一行 */
    private void placeLock() {
        float w = contentW > 0 ? contentW + padL + padR : getWidth();
        lockCx = w - padR * 0.5f;
        lockCy = padT + Math.min(curBlock == null ? curLineH : curBlock.height, curLineH) * 0.5f;
    }

    private static boolean isSpaceCp(int cp) {
        return cp == ' ' || cp == '\t' || cp == '\u3000' || cp == 0xA0;
    }

    private static boolean isWordCp(int cp) {
        return (cp >= '0' && cp <= '9') || (cp >= 'A' && cp <= 'Z') || (cp >= 'a' && cp <= 'z')
                || (cp >= 0xC0 && cp <= 0x24F) || cp == '\'' || cp == '\u2019' || cp == '-';
    }

    private static boolean isCjkCp(int cp) {
        return cp >= 0x4e00 && cp <= 0x9fff;
    }

    private static boolean isClosingPunct(int cp) {
        switch (cp) {
            case ',': case '.': case '!': case '?': case ';': case ':': case '%': case ')':
            case ']': case '}': case '\u3001': case '\u3002': case '\uff0c': case '\uff01':
            case '\uff1f': case '\uff1b': case '\uff1a': case '\uff09': case '\u300b':
            case '\u300d': case '\u300f': case '\u201d': case '\u2019':
                return true;
            default:
                return false;
        }
    }

    /** 第 i 个字前面能不能换行（i ∈ [1, n)） */
    private static boolean canBreakBefore(int[] cps, int i) {
        int c = cps[i];
        if (isSpaceCp(c)) return false;              // 空格跟着上一行
        if (isClosingPunct(c)) return false;         // 标点跟着前一个词
        if (isCjkCp(c)) return true;                 // 中文按字断
        if (isWordCp(c)) {                           // 英文/数字：只在词首断
            int p = cps[i - 1];
            return isSpaceCp(p) || isCjkCp(p) || !isWordCp(p);
        }
        // 其他符号（开引号、括号等，或单个符号）：前一个是词就跟着词，否则可断
        int p = cps[i - 1];
        return !isWordCp(p) || isCjkCp(p) || isSpaceCp(p);
    }

    /** 行尾空格不占宽度，也不画 */
    private static int[] trimRange(int[] cps, int a, int b) {
        while (b > a && isSpaceCp(cps[b - 1])) b--;
        return new int[]{a, b};
    }

    /** 按「英文词 / 中文单字 / 标点」切块，再逐字展开时间轴（与前端歌词页同一套规则） */
    private Block layoutBlock(RawLine line, float size, float lineH, boolean bold, float maxW, boolean withTimes) {
        Block b = new Block();
        String text = line.text == null ? "" : line.text;
        int[] cps = text.codePoints().toArray();
        int n = cps.length;
        if (n == 0) return b;

        // 每字起止时间
        double[] t0 = new double[n];
        double[] t1 = new double[n];
        boolean filled = false;
        if (withTimes && line.wt != null && line.wtext != null && line.wt.length > 0) {
            // 逐词时间展开到字：先核对拼起来是否等于原句
            StringBuilder sb = new StringBuilder();
            for (String s : line.wtext) if (s != null) sb.append(s);
            String joined = sb.toString();
            if (joined.equals(text)) {
                int ci = 0;
                for (int wi = 0; wi < line.wt.length && ci < n; wi++) {
                    String ws = line.wtext[wi] == null ? "" : line.wtext[wi];
                    int[] wc = ws.codePoints().toArray();
                    int len = wc.length;
                    if (len == 0) continue;
                    double dur = wi < line.wd.length ? line.wd[wi] : 0.3;
                    if (dur <= 0) dur = 0.3;
                    double per = dur / len;
                    for (int k = 0; k < len && ci < n; k++, ci++) {
                        t0[ci] = line.wt[wi] + k * per;
                        t1[ci] = t0[ci] + per;
                    }
                }
                filled = ci >= n;
            }
        }
        if (!filled) {
            double per = Math.max(0.03, (line.end - line.t) / Math.max(1, n));
            for (int i = 0; i < n; i++) {
                t0[i] = line.t + i * per;
                t1[i] = t0[i] + per;
            }
        }

        Paint measurePaint = bold ? curFill : nxtFill;
        measurePaint.setTextSize(size);
        float letterSp = bold ? size * 0.03f : size * 0.04f;

        // 每字宽度前缀和（含字距）：range 宽度 = pref[b] - pref[a] - letterSp
        float[] pref = new float[n + 1];
        for (int i = 0; i < n; i++) {
            String ch = new String(cps, i, 1);
            pref[i + 1] = pref[i] + measurePaint.measureText(ch) + letterSp;
        }

        /* 折行：中文按字可断，英文/数字整词不拆（"suddenly" 不会被劈成 "Sud/denly"），
           标点跟着前一个词；单个词本身超过最大宽才硬拆。 */
        List<int[]> rowsIdx = new ArrayList<int[]>();
        int rowStart = 0;
        int cur = 0;
        while (cur < n) {
            float w = pref[cur + 1] - pref[rowStart] - letterSp;
            if (w > maxW && cur > rowStart) {
                int brk = -1;
                for (int k = cur; k > rowStart; k--) {
                    if (canBreakBefore(cps, k) && (pref[k] - pref[rowStart] - letterSp) <= maxW) {
                        brk = k;
                        break;
                    }
                }
                if (brk <= rowStart) brk = cur; // 一个超长词：只能硬拆
                rowsIdx.add(trimRange(cps, rowStart, brk));
                rowStart = brk;
                continue; // 从 brk 重新量（可能还是超宽 → 上面会继续拆）
            }
            cur++;
        }
        if (rowStart < n) rowsIdx.add(trimRange(cps, rowStart, n));

        Paint.FontMetricsInt fm = measurePaint.getFontMetricsInt();
        float textH = fm.descent - fm.ascent;
        float lead = (lineH - textH) / 2f;
        float top = 0;
        float baseOffset = lead - fm.ascent;

        for (int r = 0; r < rowsIdx.size(); r++) {
            int[] rg = rowsIdx.get(r);
            float roww = pref[rg[1]] - pref[rg[0]] - (rg[1] > rg[0] ? letterSp : 0);
            if (roww < 0) roww = 0;
            Row row = new Row();
            row.width = roww;
            row.left = padL + Math.max(0, (contentWidth() - roww) / 2f);
            row.right = row.left + roww;
            row.top = top;
            row.baseline = top + baseOffset;
            float x = row.left;
            for (int i = rg[0]; i < rg[1]; i++) {
                String ch = new String(cps, i, 1);
                Glyph g = new Glyph();
                g.ch = ch;
                g.x = x;
                g.t0 = t0[i];
                g.t1 = t1[i];
                row.glyphs.add(g);
                x += measurePaint.measureText(ch) + letterSp;
            }
            b.rows.add(row);
            top += lineH;
        }
        b.height = top;
        return b;
    }

    /* ==================== 绘制 ==================== */

    @Override
    protected void onDraw(Canvas canvas) {
        if (curBlock == null || curBlock.rows.isEmpty()) return;
        long now = SystemClock.uptimeMillis();
        double t = nowPos();
        boolean dark = isDark();

        // 下一句（不动，先画）
        if (nextBlock != null && !nextBlock.rows.isEmpty()) {
            drawNext(canvas, dark, padT + curBlock.height + gap);
        }

        // 当前句：切句时 180ms 淡入 + 上移 7dp
        float anim = 1f;
        float dy = 0f;
        if (lineAnimAt > 0) {
            float p = Math.min(1f, (now - lineAnimAt) / (float) LINE_ANIM_MS);
            anim = 1f - (1f - p) * (1f - p);
            dy = (1f - anim) * dp(7);
        }
        int layer = -1;
        if (anim < 0.999f) {
            layer = canvas.saveLayerAlpha(null, (int) (255 * anim));
        }
        if (dy > 0) canvas.translate(0, dy);
        drawCurrent(canvas, dark, t);
        if (dy > 0) canvas.translate(0, -dy);
        if (layer >= 0) canvas.restoreToCount(layer);

        // 锁头（未锁定时短暂出现）
        if (!locked && lockAlpha > 0.01f) drawLock(canvas, dark, lockAlpha);
    }

    private void drawCurrent(Canvas canvas, boolean dark, double t) {
        final int fillCol = dark ? 0xFFFFFAF0 : 0xFF1A1510;
        final int shadowCol = dark ? 0xE6000000 : 0xF2FFFFFF;

        // 渐变字的着色器按行建（换行时每行从头起渐变）
        int gradStart = 0xFFFFD28A, gradMid = 0xFFFF9F6E, gradEnd = 0xFFF27DB1;
        int litSolid = 0xFFB4522D;

        // 1) 未唱字：描边 → 填充
        curStroke.setColor(dark ? 0x99000000 : 0xEBFFFFFF);
        curStroke.setStrokeWidth(curSize * (dark ? 0.032f : 0.05f));
        curStroke.clearShadowLayer();
        curFill.setColor(fillCol);
        curFill.setShadowLayer(curSize * 0.3f, 0, curSize * 0.045f, shadowCol);

        for (Row row : curBlock.rows) {
            boolean any = false;
            for (Glyph g : row.glyphs) {
                if (t <= g.t0) {
                    canvas.drawText(g.ch, g.x, row.baseline, curStroke);
                    any = true;
                }
            }
            if (any) {
                for (Glyph g : row.glyphs) {
                    if (t <= g.t0) canvas.drawText(g.ch, g.x, row.baseline, curFill);
                }
            }
        }

        // 2) 已唱字：暖金渐变（整行连续），带柔影不带描边
        curGrad.clearShadowLayer();
        curGrad.setShadowLayer(curSize * 0.2f, 0, curSize * 0.045f, dark ? 0xD9000000 : 0xE6FFFFFF);
        for (Row row : curBlock.rows) {
            boolean any = false;
            for (Glyph g : row.glyphs) {
                if (t > g.t0) {
                    any = true;
                    break;
                }
            }
            if (!any) continue;
            if (dark) {
                if (row.right - row.left < 1f) {
                    curGrad.setShader(null);
                    curGrad.setColor(gradMid);
                } else {
                    curGrad.setShader(new LinearGradient(row.left, 0, row.right, 0,
                            new int[]{gradStart, gradMid, gradEnd}, new float[]{0f, 0.46f, 1f},
                            Shader.TileMode.CLAMP));
                }
            } else {
                curGrad.setShader(null);
                curGrad.setColor(litSolid);
            }
            for (Glyph g : row.glyphs) {
                if (t > g.t0) canvas.drawText(g.ch, g.x, row.baseline, curGrad);
            }
        }
    }

    private void drawNext(Canvas canvas, boolean dark, float top) {
        final int fillCol = dark ? 0x94FFF8EC : 0x941A1510;
        nxtStroke.setColor(dark ? 0x80000000 : 0xE6FFFFFF);
        nxtStroke.setStrokeWidth(nxtSize * (dark ? 0.035f : 0.055f));
        nxtStroke.clearShadowLayer();
        nxtFill.setColor(fillCol);
        nxtFill.setShader(null);
        nxtFill.setShadowLayer(nxtSize * 0.28f, 0, nxtSize * 0.045f, dark ? 0xE6000000 : 0xF2FFFFFF);
        for (Row row : nextBlock.rows) {
            float base = row.baseline + top;
            for (Glyph g : row.glyphs) canvas.drawText(g.ch, g.x, base, nxtStroke);
            for (Glyph g : row.glyphs) canvas.drawText(g.ch, g.x, base, nxtFill);
        }
    }

    private void drawLock(Canvas canvas, boolean dark, float alpha) {
        float iconDp = 15f;
        float k = dp(iconDp) / 24f;
        int col = dark ? 0xD9FFFAF0 : 0xB31A1510;
        int a = (int) (Color.alpha(col) * alpha);
        lockPaint.setColor(Color.argb(a, Color.red(col), Color.green(col), Color.blue(col)));
        lockPaint.setStrokeWidth(1.8f);
        lockPaint.setShadowLayer(3.2f, 0, 1.2f, dark ? 0xE6000000 : 0xCCFFFFFF);
        lockDot.setColor(lockPaint.getColor());
        lockDot.clearShadowLayer();
        int save = canvas.save();
        canvas.translate(lockCx, lockCy);
        canvas.scale(k, k);
        canvas.translate(-12f, -12f);
        canvas.drawRoundRect(lockBody, 2.6f, 2.6f, lockPaint);
        canvas.drawPath(lockShackle, lockPaint);
        canvas.drawCircle(12f, 15.4f, 1.3f, lockDot);
        canvas.restoreToCount(save);
    }

    /* ==================== 手势 ==================== */

    @Override
    public boolean onTouchEvent(MotionEvent e) {
        if (locked) return false;
        if (listener == null) return false;
        long now = SystemClock.uptimeMillis();
        int action = e.getActionMasked();
        switch (action) {
            case MotionEvent.ACTION_DOWN: {
                downRawX = lastRawX = e.getRawX();
                downRawY = lastRawY = e.getRawY();
                dragging = false;
                longFired = false;
                opMode = false;
                lockHit = lockAlpha > 0.3f && hitLock(e.getX(), e.getY());
                lockShownUntil = now + LOCK_HOLD_MS;
                removeCallbacks(longPressRun);
                if (!lockHit) postDelayed(longPressRun, LONG_PRESS_MS);
                startTick();
                invalidateNow();
                return true;
            }
            case MotionEvent.ACTION_POINTER_DOWN: {
                removeCallbacks(longPressRun);
                if (dragging) {
                    dragging = false;
                    listener.onDragEnd();
                }
                opMode = true;
                lockHit = false;
                lastOpY = avgY(e);
                listener.onOpacityStart();
                return true;
            }
            case MotionEvent.ACTION_MOVE: {
                if (opMode && e.getPointerCount() >= 2) {
                    float y = avgY(e);
                    float d = y - lastOpY;
                    lastOpY = y;
                    if (d != 0) listener.onOpacityDrag(d);
                    return true;
                }
                float dx = e.getRawX() - downRawX;
                float dy = e.getRawY() - downRawY;
                if (!dragging && !longFired && Math.hypot(dx, dy) > slop) {
                    removeCallbacks(longPressRun);
                    if (lockHit) {
                        lockHit = false; // 从锁头上滑走：取消点击，也不拖窗
                    } else {
                        dragging = true;
                        listener.onDragStart();
                    }
                }
                if (dragging) listener.onDrag(dx, dy);
                return true;
            }
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL: {
                removeCallbacks(longPressRun);
                boolean up = action == MotionEvent.ACTION_UP;
                if (opMode) {
                    opMode = false;
                    listener.onOpacityEnd();
                    return true;
                }
                if (dragging) {
                    dragging = false;
                    listener.onDragEnd();
                    return true;
                }
                if (up && !longFired) {
                    if (lockHit) listener.onLockTap();
                    else listener.onTap();
                }
                lockHit = false;
                lockShownUntil = now + LOCK_HOLD_MS;
                startTick();
                return true;
            }
            default:
                return super.onTouchEvent(e);
        }
    }

    private float avgY(MotionEvent e) {
        int n = e.getPointerCount();
        float s = 0;
        for (int i = 0; i < n; i++) s += e.getY(i);
        return n > 0 ? s / n : e.getY();
    }

    private boolean hitLock(float x, float y) {
        float r = dp(20);
        return Math.abs(x - lockCx) <= r && Math.abs(y - lockCy) <= r;
    }

    /** 供 Service 主动让锁头再露一下（例如刚显示悬浮窗时） */
    public void wakeLock() {
        lockShownUntil = SystemClock.uptimeMillis() + LOCK_HOLD_MS;
        startTick();
    }
}
