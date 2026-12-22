package cc.melody.muonify;

import android.animation.ValueAnimator;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.Gravity;
import android.view.WindowManager;

import com.getcapacitor.JSObject;

import org.json.JSONArray;

import java.util.ArrayList;
import java.util.List;

/**
 * 桌面歌词（D2 经典双行）的系统悬浮窗服务。
 *
 * 生命周期与显示规则：
 *  - 用户开启「桌面歌词」且有「显示在其他应用上层」权限后才挂窗口；
 *  - Muonify 自己在前台（主界面/播放页/歌词页）时不显示，退到桌面或别的应用才浮出来；
 *  - 没有同步歌词（或纯音乐）时不显示；切歌期间旧歌词撤下，等新歌词到位再显示；
 *  - 状态（开关/字号/配色/透明度/锁定/位置）全部落在 SharedPreferences，服务重建可恢复。
 *
 * 窗口本体是一个透明的纯文字层：不画胶囊、不画卡片、不画进度，只有当前句与下一句。
 */
public class DesktopLyricService extends Service
        implements LyricOverlayView.Listener, LyricOverlayMenu.Host {

    private static final String TAG = "MuonifyDeskLyric";
    static final String PREFS = "muonify_desk_lyric";
    static final String K_ON = "on";
    static final String K_LOCKED = "locked";
    static final String K_SIZE = "size";
    static final String K_TONE = "tone";
    static final String K_OPACITY = "opacity";
    static final String K_X = "x";
    static final String K_Y = "y";

    static final int MIN_OPACITY = 20;

    /** 状态变化回传给 JS（插件注册） */
    interface StateSink {
        void onStateChanged();
    }

    private static volatile DesktopLyricService sInst;
    private static volatile StateSink sSink;
    private static volatile boolean sAppForeground = false;

    // 服务还没起来时先把数据寄存在静态里，onCreate 再消费
    private static volatile String sDocJson = "";
    private static volatile double sPos = 0;
    private static volatile boolean sPlaying = false;

    // 配置
    private boolean cfgOn = false;
    private boolean cfgLocked = false;
    private int cfgSize = 1;
    private int cfgTone = 0; // 0 自动 / 1 白字 / 2 深字
    private float cfgOpacity = 1f;
    private int savedX = Integer.MIN_VALUE;
    private int savedY = Integer.MIN_VALUE;

    // 窗口
    private WindowManager wm;
    private LyricOverlayView view;
    private WindowManager.LayoutParams lp;
    private boolean attached = false;
    private int screenW = 0, screenH = 0, winW = 0, topInset = 0;

    // 手势中间态
    private boolean dragging = false;
    private int dragBaseX = 0, dragBaseY = 0;
    private float opStartPct = 100;
    private ValueAnimator snapAnim;

    // 文档
    private List<LyricOverlayView.RawLine> lines = new ArrayList<LyricOverlayView.RawLine>();
    private int docVersion = 0;

    // 菜单
    private LyricOverlayMenu menu;
    private WindowManager.LayoutParams menuLp;

    private final Handler main = new Handler(Looper.getMainLooper());

    /* ==================== 静态入口（给插件用） ==================== */

    static DesktopLyricService get() {
        return sInst;
    }

    static void setSink(StateSink s) {
        sSink = s;
    }

    static void notifyState() {
        StateSink s = sSink;
        if (s != null) s.onStateChanged();
    }

    static boolean canDraw(Context c) {
        try {
            return Settings.canDrawOverlays(c);
        } catch (Exception e) {
            return false;
        }
    }

    static void ensureStarted(Context c) {
        if (sInst != null) return;
        try {
            c.startService(new Intent(c, DesktopLyricService.class));
        } catch (Exception e) {
            Log.w(TAG, "startService failed: " + e.getMessage());
        }
    }

    static void stopService(Context c) {
        try {
            c.stopService(new Intent(c, DesktopLyricService.class));
        } catch (Exception ignored) {
        }
    }

    /** 应用在前台/后台：主界面与歌词页不显示悬浮层，退到后台才浮出 */
    static void setAppForeground(boolean fg) {
        if (sAppForeground == fg) return;
        sAppForeground = fg;
        final DesktopLyricService inst = sInst;
        if (inst != null) inst.main.post(inst::syncVisibility);
    }

    /** 整份歌词文档（JSON 数组），空串代表当前没有同步歌词 */
    static void pushDoc(Context c, String json) {
        sDocJson = json == null ? "" : json;
        DesktopLyricService inst = sInst;
        if (inst != null) {
            inst.main.post(() -> inst.applyDoc(sDocJson));
        } else if (!sDocJson.isEmpty()) {
            ensureStarted(c);
        }
    }

    /** 播放进度（秒）与播放态；JS 每 ~250ms 推一次，本地按帧外推 */
    static void pushClock(Context c, double posSec, boolean playing) {
        sPos = posSec;
        sPlaying = playing;
        DesktopLyricService inst = sInst;
        if (inst != null) {
            inst.main.post(() -> inst.applyClock(sPos, sPlaying));
        }
    }

    /** 配置改了（插件写完 prefs 后调用），让运行中的服务立刻生效 */
    static void refresh(Context c) {
        DesktopLyricService inst = sInst;
        if (inst != null) inst.main.post(inst::onPrefsChanged);
        else if (isOnInPrefs(c)) ensureStarted(c);
    }

    static boolean isOnInPrefs(Context c) {
        return c.getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean(K_ON, false);
    }

    /** 读一份完整状态给 JS / 设置面板 */
    static JSObject readState(Context c) {
        SharedPreferences sp = c.getSharedPreferences(PREFS, MODE_PRIVATE);
        JSObject o = new JSObject();
        try {
            o.put("on", sp.getBoolean(K_ON, false));
            o.put("locked", sp.getBoolean(K_LOCKED, false));
            o.put("size", Math.max(0, Math.min(2, sp.getInt(K_SIZE, 1))));
            o.put("tone", Math.max(0, Math.min(2, sp.getInt(K_TONE, 0))));
            int pct = sp.getInt(K_OPACITY, 100);
            o.put("opacity", Math.max(MIN_OPACITY, Math.min(100, pct)));
            o.put("canDraw", canDraw(c));
            o.put("visible", sInst != null && sInst.attached);
        } catch (Exception ignored) {
        }
        return o;
    }

    static void writePrefBools(Context c, Boolean on, Boolean locked) {
        SharedPreferences.Editor e = c.getSharedPreferences(PREFS, MODE_PRIVATE).edit();
        if (on != null) e.putBoolean(K_ON, on);
        if (locked != null) e.putBoolean(K_LOCKED, locked);
        e.apply();
    }

    static void writePrefInt(Context c, String key, int v) {
        c.getSharedPreferences(PREFS, MODE_PRIVATE).edit().putInt(key, v).apply();
    }

    /* ==================== 生命周期 ==================== */

    @Override
    public void onCreate() {
        super.onCreate();
        sInst = this;
        wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        readPrefs();
        view = new LyricOverlayView(this);
        view.setListener(this);
        view.setStyle(cfgSize, cfgTone, cfgLocked);
        view.setAlpha(cfgOpacity);
        if (sDocJson != null && !sDocJson.isEmpty()) applyDoc(sDocJson);
        applyClock(sPos, sPlaying);
        syncVisibility();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        readPrefs();
        syncVisibility();
        // 系统重建出来的空服务没有歌词也没有时钟，直接让它退出
        return START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        dismissMenu();
        detachOverlay();
        if (snapAnim != null) snapAnim.cancel();
        if (sInst == this) sInst = null;
        super.onDestroy();
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        if (view != null) {
            boolean night = (newConfig.uiMode & Configuration.UI_MODE_NIGHT_MASK)
                    == Configuration.UI_MODE_NIGHT_YES;
            view.onConfig(night);
        }
        if (attached) {
            // 旋转/分屏：窗口宽度按新屏幕重算，位置夹回可见范围
            measureScreen();
            lp.width = calcWinW();
            lp.x = clampInt(lp.x, dp(4), Math.max(dp(4), screenW - lp.width - dp(4)));
            lp.y = clampInt(lp.y, topInset + dp(4), Math.max(topInset + dp(4), screenH - Math.max(dp(80), view.getHeight()) - dp(8)));
            try {
                wm.updateViewLayout(view, lp);
            } catch (Exception ignored) {
            }
        }
    }

    private void readPrefs() {
        SharedPreferences sp = getSharedPreferences(PREFS, MODE_PRIVATE);
        cfgOn = sp.getBoolean(K_ON, false);
        cfgLocked = sp.getBoolean(K_LOCKED, false);
        cfgSize = Math.max(0, Math.min(2, sp.getInt(K_SIZE, 1)));
        cfgTone = Math.max(0, Math.min(2, sp.getInt(K_TONE, 0)));
        int pct = Math.max(MIN_OPACITY, Math.min(100, sp.getInt(K_OPACITY, 100)));
        cfgOpacity = pct / 100f;
        savedX = sp.getInt(K_X, Integer.MIN_VALUE);
        savedY = sp.getInt(K_Y, Integer.MIN_VALUE);
    }

    private void onPrefsChanged() {
        boolean wasOn = cfgOn;
        readPrefs();
        if (!cfgOn || view == null) {
            syncVisibility();
            return;
        }
        view.setStyle(cfgSize, cfgTone, cfgLocked);
        view.setAlpha(cfgOpacity);
        if (attached) {
            applyWindowFlags();
            try {
                wm.updateViewLayout(view, lp);
            } catch (Exception ignored) {
            }
        }
        if (!wasOn) view.wakeLock();
        syncVisibility();
    }

    /* ==================== 文档 / 时钟 ==================== */

    private void applyDoc(String json) {
        List<LyricOverlayView.RawLine> list = new ArrayList<LyricOverlayView.RawLine>();
        try {
            JSONArray arr = new JSONArray(json == null ? "" : json);
            for (int i = 0; i < arr.length(); i++) {
                JSONArray a = arr.optJSONArray(i);
                if (a == null) continue;
                double t = a.optDouble(0, 0);
                double end = a.optDouble(1, t + 4);
                String text = a.optString(2, "");
                double[] wt = null;
                double[] wd = null;
                String[] wtext = null;
                JSONArray w = a.optJSONArray(3);
                if (w != null && w.length() > 0) {
                    int n = w.length();
                    wt = new double[n];
                    wd = new double[n];
                    wtext = new String[n];
                    for (int k = 0; k < n; k++) {
                        JSONArray wa = w.optJSONArray(k);
                        if (wa == null) {
                            wt[k] = t;
                            wd[k] = 0.3;
                            wtext[k] = "";
                        } else {
                            wt[k] = wa.optDouble(0, t);
                            wd[k] = wa.optDouble(1, 0.3);
                            wtext[k] = wa.optString(2, "");
                        }
                    }
                }
                list.add(new LyricOverlayView.RawLine(t, end, text, wt, wd, wtext));
            }
        } catch (Exception e) {
            Log.w(TAG, "bad lyric doc: " + e.getMessage());
            list.clear();
        }
        lines = list;
        docVersion++;
        if (view != null) view.setLyrics(lines, docVersion);
        syncVisibility();
    }

    private void applyClock(double posSec, boolean playing) {
        if (view != null) view.setClock(posSec, playing);
    }

    private boolean hasLyrics() {
        return lines != null && !lines.isEmpty();
    }

    /* ==================== 窗口显隐 ==================== */

    private void syncVisibility() {
        boolean want = cfgOn && !sAppForeground && canDraw(this) && hasLyrics() && view != null;
        if (want) attachOverlay();
        else detachOverlay();
    }

    private int overlayType() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY;
        }
        return WindowManager.LayoutParams.TYPE_PHONE;
    }

    private int baseFlags() {
        return WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED;
    }

    private void applyWindowFlags() {
        if (lp == null) return;
        lp.flags = baseFlags() | (cfgLocked ? WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE : 0);
    }

    private void measureScreen() {
        DisplayMetrics dm = new DisplayMetrics();
        try {
            wm.getDefaultDisplay().getRealMetrics(dm);
        } catch (Exception e) {
            dm = getResources().getDisplayMetrics();
        }
        screenW = dm.widthPixels;
        screenH = dm.heightPixels;
        int resId = getResources().getIdentifier("status_bar_height", "dimen", "android");
        topInset = resId > 0 ? getResources().getDimensionPixelSize(resId) : dp(28);
    }

    private int calcWinW() {
        int max = (int) (screenW * 0.84f);
        max = Math.min(max, screenW - dp(16));
        return Math.max(dp(200), max);
    }

    private void attachOverlay() {
        if (attached || view == null || wm == null) return;
        measureScreen();
        winW = calcWinW();
        lp = new WindowManager.LayoutParams(
                winW, WindowManager.LayoutParams.WRAP_CONTENT,
                overlayType(), baseFlags(), PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.START;
        if (savedX != Integer.MIN_VALUE && savedY != Integer.MIN_VALUE) {
            lp.x = clampInt(savedX, dp(4), Math.max(dp(4), screenW - winW - dp(4)));
            lp.y = clampInt(savedY, topInset + dp(4), Math.max(topInset + dp(4), screenH - dp(120)));
        } else {
            // 默认贴在屏幕下方 1/4 处，水平居中
            lp.x = Math.max(dp(4), (screenW - winW) / 2);
            lp.y = (int) (screenH * 0.68f);
        }
        applyWindowFlags();
        view.setStyle(cfgSize, cfgTone, cfgLocked);
        view.setAlpha(cfgOpacity);
        view.setClock(sPos, sPlaying);
        try {
            wm.addView(view, lp);
            attached = true;
            view.wakeLock();
        } catch (Exception e) {
            Log.w(TAG, "addView failed: " + e.getMessage());
            attached = false;
        }
    }

    private void detachOverlay() {
        dismissMenu();
        if (snapAnim != null) {
            snapAnim.cancel();
            snapAnim = null;
        }
        if (!attached || view == null || wm == null) {
            attached = false;
            return;
        }
        try {
            wm.removeView(view);
        } catch (Exception ignored) {
        }
        attached = false;
    }

    private void applyWindowFlagsAndUpdate() {
        if (!attached || lp == null || view == null) return;
        applyWindowFlags();
        try {
            wm.updateViewLayout(view, lp);
        } catch (Exception ignored) {
        }
    }

    private void persistPos() {
        if (lp == null) return;
        SharedPreferences.Editor e = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
        e.putInt(K_X, lp.x);
        e.putInt(K_Y, lp.y);
        e.apply();
        savedX = lp.x;
        savedY = lp.y;
    }

    /* ==================== 视图回调 ==================== */

    @Override
    public void onSizeChanged(int w, int h) {
        if (!attached || lp == null) return;
        int minY = topInset + dp(4);
        int maxY = Math.max(minY, screenH - h - dp(8));
        int ny = clampInt(lp.y, minY, maxY);
        int nx = clampInt(lp.x, dp(4), Math.max(dp(4), screenW - w - dp(4)));
        if (nx != lp.x || ny != lp.y) {
            lp.x = nx;
            lp.y = ny;
            try {
                wm.updateViewLayout(view, lp);
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    public void onLockTap() {
        SharedPreferences.Editor e = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
        e.putBoolean(K_LOCKED, true);
        e.apply();
        cfgLocked = true;
        if (view != null) view.setStyle(cfgSize, cfgTone, true);
        applyWindowFlagsAndUpdate();
        notifyState();
    }

    @Override
    public void onTap() {
        // 点按回应用（持有悬浮窗权限的应用可以直接从后台拉起 Activity）
        try {
            Intent i = new Intent(this, MainActivity.class);
            i.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP
                    | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            startActivity(i);
        } catch (Exception e) {
            Log.w(TAG, "launch app failed: " + e.getMessage());
        }
    }

    @Override
    public void onLongPress() {
        showMenu();
    }

    @Override
    public void onDragStart() {
        if (snapAnim != null) {
            snapAnim.cancel();
            snapAnim = null;
        }
        dragging = true;
        if (lp != null) {
            dragBaseX = lp.x;
            dragBaseY = lp.y;
        }
    }

    @Override
    public void onDrag(float dx, float dy) {
        if (!attached || lp == null || view == null) return;
        int nx = clampInt(dragBaseX + Math.round(dx), dp(4), Math.max(dp(4), screenW - winW - dp(4)));
        int h = Math.max(dp(60), view.getHeight());
        int minY = topInset + dp(4);
        int maxY = Math.max(minY, screenH - h - dp(8));
        int ny = clampInt(dragBaseY + Math.round(dy), minY, maxY);
        if (nx == lp.x && ny == lp.y) return;
        lp.x = nx;
        lp.y = ny;
        try {
            wm.updateViewLayout(view, lp);
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onDragEnd() {
        if (!dragging) return;
        dragging = false;
        if (!attached || lp == null || view == null) return;
        // 靠边吸附 12dp
        int targetX = lp.x;
        int snap = dp(12);
        if (targetX < snap) targetX = snap;
        else if (targetX > screenW - winW - snap) targetX = Math.max(snap, screenW - winW - snap);
        animateTo(targetX, lp.y);
    }

    private void animateTo(final int tx, final int ty) {
        if (lp == null) return;
        final int sx = lp.x, sy = lp.y;
        if (sx == tx && sy == ty) {
            persistPos();
            return;
        }
        if (snapAnim != null) snapAnim.cancel();
        snapAnim = ValueAnimator.ofFloat(0f, 1f);
        snapAnim.setDuration(150);
        snapAnim.addUpdateListener(anim -> {
            if (!attached || lp == null || view == null) return;
            float p = (Float) anim.getAnimatedValue();
            float e = 1f - (1f - p) * (1f - p);
            lp.x = Math.round(sx + (tx - sx) * e);
            lp.y = Math.round(sy + (ty - sy) * e);
            try {
                wm.updateViewLayout(view, lp);
            } catch (Exception ignored) {
            }
        });
        snapAnim.addListener(new android.animation.AnimatorListenerAdapter() {
            @Override
            public void onAnimationEnd(android.animation.Animator animation) {
                snapAnim = null;
                persistPos();
            }

            @Override
            public void onAnimationCancel(android.animation.Animator animation) {
                snapAnim = null;
                persistPos();
            }
        });
        snapAnim.start();
    }

    @Override
    public void onOpacityStart() {
        opStartPct = cfgOpacity * 100f;
    }

    @Override
    public void onOpacityDrag(float dy) {
        // 双指上滑更清晰，下滑更淡：300dp 行程走完整个量程
        float pct = opStartPct - (dy / dp(300f)) * 100f;
        setOpacityLive(pct);
    }

    @Override
    public void onOpacityEnd() {
        SharedPreferences.Editor e = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
        e.putInt(K_OPACITY, Math.round(cfgOpacity * 100f));
        e.apply();
        notifyState();
    }

    private void setOpacityLive(float pct) {
        pct = Math.max(MIN_OPACITY, Math.min(100, pct));
        cfgOpacity = pct / 100f;
        if (view != null) view.setAlpha(cfgOpacity);
    }

    /* ==================== 长按菜单 ==================== */

    private void showMenu() {
        if (menu != null || !attached || wm == null) return;
        // 菜单弹出时别让悬浮窗继续透传点击：它会盖在菜单上方之外，但不影响菜单的 scrim
        menu = new LyricOverlayMenu(this, this, cfgSize, cfgTone, Math.round(cfgOpacity * 100));
        menuLp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.MATCH_PARENT,
                overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                        | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
                PixelFormat.TRANSLUCENT);
        menuLp.gravity = Gravity.TOP | Gravity.START;
        try {
            wm.addView(menu.view(), menuLp);
        } catch (Exception e) {
            Log.w(TAG, "menu addView failed: " + e.getMessage());
            menu = null;
            menuLp = null;
        }
    }

    private void dismissMenu() {
        if (menu == null || wm == null) {
            menu = null;
            menuLp = null;
            return;
        }
        try {
            wm.removeView(menu.view());
        } catch (Exception ignored) {
        }
        menu = null;
        menuLp = null;
    }

    @Override
    public void onMenuSize(int step) {
        cfgSize = Math.max(0, Math.min(2, step));
        writePrefInt(this, K_SIZE, cfgSize);
        if (view != null) view.setStyle(cfgSize, cfgTone, cfgLocked);
        notifyState();
    }

    @Override
    public void onMenuTone(int mode) {
        cfgTone = Math.max(0, Math.min(2, mode));
        writePrefInt(this, K_TONE, cfgTone);
        if (view != null) view.setStyle(cfgSize, cfgTone, cfgLocked);
        notifyState();
    }

    @Override
    public void onMenuOpacity(int pct) {
        setOpacityLive(pct);
        writePrefInt(this, K_OPACITY, Math.round(cfgOpacity * 100f));
        notifyState();
    }

    @Override
    public void onMenuLock() {
        dismissMenu();
        onLockTap();
    }

    @Override
    public void onMenuClose() {
        dismissMenu();
        SharedPreferences.Editor e = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
        e.putBoolean(K_ON, false);
        e.apply();
        cfgOn = false;
        syncVisibility();
        notifyState();
    }

    @Override
    public void onMenuDismiss() {
        dismissMenu();
    }

    /* ==================== 小工具 ==================== */

    private int dp(float v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private static int clampInt(int v, int lo, int hi) {
        if (hi < lo) return lo;
        return v < lo ? lo : (v > hi ? hi : v);
    }
}
