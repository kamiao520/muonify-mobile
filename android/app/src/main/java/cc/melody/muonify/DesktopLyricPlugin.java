package cc.melody.muonify;

import android.app.Activity;
import android.app.Application;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * JS ↔ 桌面歌词悬浮窗 的桥。
 *
 * 状态只有一份：存在 SharedPreferences（muonify_desk_lyric），服务与设置面板都读它；
 * 歌词文档与播放进度由前端节流推送（文档只在变化时推，进度 ~250ms 一次）。
 * 悬浮窗里的长按菜单改了字号/锁定/关闭，通过 "state" / "permission" 事件回传给页面。
 */
@CapacitorPlugin(name = "DesktopLyric")
public class DesktopLyricPlugin extends Plugin {

    private boolean pendingEnable = false;

    @Override
    public void load() {
        DesktopLyricService.setSink(() -> {
            try {
                notifyListeners("state", DesktopLyricService.readState(getContext()));
            } catch (Exception ignored) {
            }
        });
        try {
            Application app = getActivity().getApplication();
            app.registerActivityLifecycleCallbacks(new Application.ActivityLifecycleCallbacks() {
                @Override public void onActivityCreated(Activity a, Bundle b) {}
                @Override public void onActivityStarted(Activity a) {
                    if (a instanceof MainActivity) DesktopLyricService.setAppForeground(true);
                }
                @Override public void onActivityResumed(Activity a) {}
                @Override public void onActivityPaused(Activity a) {}
                @Override public void onActivityStopped(Activity a) {
                    if (a instanceof MainActivity) DesktopLyricService.setAppForeground(false);
                }
                @Override public void onActivitySaveInstanceState(Activity a, Bundle b) {}
                @Override public void onActivityDestroyed(Activity a) {}
            });
            // load() 发生在 MainActivity.onCreate 里：此刻应用就在前台
            DesktopLyricService.setAppForeground(true);
        } catch (Exception ignored) {
        }
    }

    @Override
    protected void handleOnResume() {
        if (!pendingEnable) return;
        final Context ctx = getContext();
        if (ctx == null) return;
        if (DesktopLyricService.canDraw(ctx)) {
            pendingEnable = false;
            ctx.getSharedPreferences(DesktopLyricService.PREFS, Context.MODE_PRIVATE)
                    .edit().putBoolean(DesktopLyricService.K_ON, true).apply();
            DesktopLyricService.ensureStarted(ctx);
            DesktopLyricService.refresh(ctx);
            JSObject perm = DesktopLyricService.readState(ctx);
            try {
                perm.put("granted", true);
                perm.put("autoEnabled", true);
            } catch (Exception ignored) {
            }
            notifyListeners("permission", perm);
            notifyListeners("state", DesktopLyricService.readState(ctx));
        }
    }

    @PluginMethod
    public void getState(PluginCall call) {
        call.resolve(DesktopLyricService.readState(getContext()));
    }

    @PluginMethod
    public void checkPermission(PluginCall call) {
        JSObject r = new JSObject();
        r.put("granted", DesktopLyricService.canDraw(getContext()));
        call.resolve(r);
    }

    /**
     * 改配置：{ on, locked, size(0..2), tone(0 自动/1 白字/2 深字), opacity(20..100) }
     * 打开时若没有悬浮窗权限：返回 { ok:false, needPermission:true }，由页面引导去授权。
     */
    @PluginMethod
    public void set(PluginCall call) {
        Context ctx = getContext();
        Boolean on = call.getBoolean("on");
        Boolean locked = call.getBoolean("locked");
        Integer size = call.getInt("size");
        Integer tone = call.getInt("tone");
        Integer opacity = call.getInt("opacity");

        if (on != null && on && !DesktopLyricService.canDraw(ctx)) {
            pendingEnable = true;
            JSObject r = DesktopLyricService.readState(ctx);
            try {
                r.put("ok", false);
                r.put("needPermission", true);
            } catch (Exception ignored) {
            }
            call.resolve(r);
            return;
        }

        SharedPreferences.Editor e = ctx.getSharedPreferences(DesktopLyricService.PREFS, Context.MODE_PRIVATE).edit();
        if (on != null) e.putBoolean(DesktopLyricService.K_ON, on);
        if (locked != null) e.putBoolean(DesktopLyricService.K_LOCKED, locked);
        if (size != null) e.putInt(DesktopLyricService.K_SIZE, Math.max(0, Math.min(2, size)));
        if (tone != null) e.putInt(DesktopLyricService.K_TONE, Math.max(0, Math.min(2, tone)));
        if (opacity != null) e.putInt(DesktopLyricService.K_OPACITY, Math.max(DesktopLyricService.MIN_OPACITY, Math.min(100, opacity)));
        e.apply();
        if (on != null && !on) pendingEnable = false;

        boolean nowOn = DesktopLyricService.isOnInPrefs(ctx);
        if (nowOn) DesktopLyricService.ensureStarted(ctx);
        DesktopLyricService.refresh(ctx);

        JSObject r = DesktopLyricService.readState(ctx);
        try {
            r.put("ok", true);
        } catch (Exception ignored) {
        }
        call.resolve(r);
        notifyListeners("state", DesktopLyricService.readState(ctx));
    }

    /** 跳系统「显示在其他应用上层」页；授权返回后自动把桌面歌词打开 */
    @PluginMethod
    public void openPermissionSettings(PluginCall call) {
        pendingEnable = !Boolean.FALSE.equals(call.getBoolean("enable", Boolean.TRUE));
        Activity a = getActivity();
        boolean ok = false;
        if (a != null) {
            String pkg = getContext().getPackageName();
            try {
                Intent i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + pkg));
                a.startActivity(i);
                ok = true;
            } catch (Exception e) {
                try {
                    Intent i2 = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + pkg));
                    a.startActivity(i2);
                    ok = true;
                } catch (Exception ignored) {
                }
            }
        }
        JSObject r = new JSObject();
        r.put("ok", ok);
        call.resolve(r);
    }

    /** 歌词文档：[[t, end, text, [[t, d, text], ...]], ...]；空串表示没有同步歌词 */
    @PluginMethod
    public void doc(PluginCall call) {
        String json = call.getString("json", "");
        DesktopLyricService.pushDoc(getContext(), json);
        call.resolve();
    }

    /** 播放进度（秒，已含输出延迟与歌词偏移）与播放态 */
    @PluginMethod
    public void clock(PluginCall call) {
        Double pos = call.getDouble("pos", 0.0);
        boolean playing = Boolean.TRUE.equals(call.getBoolean("playing", false));
        DesktopLyricService.pushClock(getContext(), pos == null ? 0 : pos, playing);
        call.resolve();
    }
}
