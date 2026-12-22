package cc.melody.muonify;

import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.SeekBar;
import android.widget.TextView;

/**
 * 桌面歌词的长按菜单（独立悬浮窗，不是歌词的一部分）。
 * 深色圆角卡片：字号三档 / 配色（自动·白字·深字）/ 透明度 / 锁定 / 关闭桌面歌词。
 * 点卡片外的空白处收起。
 */
public class LyricOverlayMenu {

    public interface Host {
        void onMenuSize(int step);
        void onMenuTone(int mode);
        void onMenuOpacity(int pct);
        void onMenuLock();
        void onMenuClose();
        void onMenuDismiss();
    }

    private final Context ctx;
    private final float d;
    private final Host host;
    private final FrameLayout root;
    private final LinearLayout card;

    public LyricOverlayMenu(Context ctx, Host host, int sizeStep, int toneMode, int opacityPct) {
        this.ctx = ctx;
        this.d = ctx.getResources().getDisplayMetrics().density;
        this.host = host;

        root = new FrameLayout(ctx);
        root.setBackgroundColor(0x66000000);
        root.setClickable(true);
        root.setOnClickListener(v -> host.onMenuDismiss());

        card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(p(20), p(18), p(20), p(18));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(0xF21B1A20);
        bg.setCornerRadius(p(24));
        bg.setStroke(p(1), 0x2EFFFFFF);
        card.setBackground(bg);
        card.setClickable(true); // 吃掉点击，不传给 scrim
        card.setElevation(p(12));

        // 标题
        TextView title = new TextView(ctx);
        title.setText("桌面歌词");
        title.setTextColor(0xFFFFFAF0);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        title.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        card.addView(title);

        TextView sub = new TextView(ctx);
        sub.setText("拖动移动 · 点按回应用 · 双指上下滑调透明度");
        sub.setTextColor(0x99FFFAF0);
        sub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        slp.topMargin = p(3);
        slp.bottomMargin = p(14);
        card.addView(sub, slp);

        // 字号
        LinearLayout sizeRow = makeSegRow("字号", new String[]{"小", "标准", "大"}, new int[]{0, 1, 2},
                sizeStep, v -> host.onMenuSize(v));
        card.addView(sizeRow);

        // 配色
        LinearLayout toneRow = makeSegRow("配色", new String[]{"自动", "白字", "深字"}, new int[]{0, 1, 2},
                toneMode, v -> host.onMenuTone(v));

        LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        tlp.topMargin = p(10);
        card.addView(toneRow, tlp);

        // 透明度
        LinearLayout opWrap = new LinearLayout(ctx);
        opWrap.setOrientation(LinearLayout.HORIZONTAL);
        opWrap.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams owl = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        owl.topMargin = p(12);
        TextView opLab = new TextView(ctx);
        opLab.setText("透明度");
        opLab.setTextColor(0xCCFFFAF0);
        opLab.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        opWrap.addView(opLab, new LinearLayout.LayoutParams(p(52), LinearLayout.LayoutParams.WRAP_CONTENT));
        TextView opVal = new TextView(ctx);
        opVal.setText(opacityPct + "%");
        opVal.setTextColor(0x99FFFAF0);
        opVal.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        opVal.setGravity(Gravity.END);
        SeekBar sb = new SeekBar(ctx);
        sb.setMax(80);
        sb.setProgress(Math.max(0, Math.min(80, opacityPct - 20)));
        sb.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                int pct = progress + 20;
                opVal.setText(pct + "%");
                if (fromUser) host.onMenuOpacity(pct);
            }
            @Override public void onStartTrackingTouch(SeekBar seekBar) {}
            @Override public void onStopTrackingTouch(SeekBar seekBar) {}
        });
        opWrap.addView(sb, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        opWrap.addView(opVal, new LinearLayout.LayoutParams(p(42), LinearLayout.LayoutParams.WRAP_CONTENT));
        card.addView(opWrap, owl);

        // 操作行：锁定 / 关闭
        LinearLayout act = new LinearLayout(ctx);
        act.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams alp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        alp.topMargin = p(16);
        TextView lockBtn = makeBtn("锁定（触摸穿透）", 0x26FFFFFF, 0xFFFFFAF0);
        lockBtn.setOnClickListener(v -> host.onMenuLock());
        TextView closeBtn = makeBtn("关闭桌面歌词", 0x33FF6B6B, 0xFFFFB4A8);
        closeBtn.setOnClickListener(v -> host.onMenuClose());
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(0, p(42), 1f);
        act.addView(lockBtn, blp);
        LinearLayout.LayoutParams blp2 = new LinearLayout.LayoutParams(0, p(42), 1f);
        blp2.leftMargin = p(10);
        act.addView(closeBtn, blp2);
        card.addView(act, alp);

        FrameLayout.LayoutParams clp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        clp.gravity = Gravity.CENTER;
        clp.leftMargin = p(26);
        clp.rightMargin = p(26);
        root.addView(card, clp);
    }

    public View view() {
        return root;
    }

    private int p(float dp) {
        return Math.round(dp * d);
    }

    private interface OnPick {
        void on(int v);
    }

    private LinearLayout makeSegRow(String label, String[] names, int[] vals, int cur, OnPick cb) {
        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        TextView lab = new TextView(ctx);
        lab.setText(label);
        lab.setTextColor(0xCCFFFAF0);
        lab.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        row.addView(lab, new LinearLayout.LayoutParams(p(52), LinearLayout.LayoutParams.WRAP_CONTENT));

        LinearLayout seg = new LinearLayout(ctx);
        seg.setOrientation(LinearLayout.HORIZONTAL);
        GradientDrawable track = new GradientDrawable();
        track.setColor(0x14FFFFFF);
        track.setCornerRadius(p(12));
        seg.setBackground(track);
        seg.setPadding(p(3), p(3), p(3), p(3));
        final TextView[] btns = new TextView[names.length];
        for (int i = 0; i < names.length; i++) {
            final int val = vals[i];
            final int idx = i;
            TextView b = new TextView(ctx);
            b.setText(names[i]);
            b.setGravity(Gravity.CENTER);
            b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
            b.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
            b.setOnClickListener(v -> {
                paintSeg(btns, idx);
                cb.on(val);
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, p(32), 1f);
            if (i > 0) lp.leftMargin = p(2);
            seg.addView(b, lp);
            btns[i] = b;
        }
        int sel = 0;
        for (int i = 0; i < vals.length; i++) if (vals[i] == cur) sel = i;
        paintSeg(btns, sel);
        row.addView(seg, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        return row;
    }

    private void paintSeg(TextView[] btns, int sel) {
        for (int i = 0; i < btns.length; i++) {
            boolean on = i == sel;
            GradientDrawable g = new GradientDrawable();
            g.setCornerRadius(p(9));
            if (on) {
                g.setColor(0xFFFFFAF0);
                btns[i].setTextColor(0xFF1B1A20);
            } else {
                g.setColor(Color.TRANSPARENT);
                btns[i].setTextColor(0xB3FFFAF0);
            }
            btns[i].setBackground(g);
        }
    }

    private TextView makeBtn(String text, int bgColor, int textColor) {
        TextView b = new TextView(ctx);
        b.setText(text);
        b.setGravity(Gravity.CENTER);
        b.setTextColor(textColor);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        b.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        GradientDrawable g = new GradientDrawable();
        g.setColor(bgColor);
        g.setCornerRadius(p(13));
        b.setBackground(g);
        return b;
    }
}
