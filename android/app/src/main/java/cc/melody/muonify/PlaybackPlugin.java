package cc.melody.muonify;

import android.content.Intent;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Web 播放器 ↔ 系统媒体会话 的桥。
 *
 * JS 侧每换一首、每次播放/暂停、每几秒的进度都会调 update()，这里再转发给
 * PlayerService（由它持有 MediaSession 和通知）。锁屏/耳机/通知栏的操作则以
 * "control" 事件回到 JS，最终仍由 MU.player 执行 —— 状态只有一份，不两边各记。
 */
@CapacitorPlugin(name = "Playback")
public class PlaybackPlugin extends Plugin {

    @Override
    public void load() {
        PlayerService.setControlSink((action, seekMs) -> {
            JSObject d = new JSObject();
            d.put("action", action);
            if (seekMs > 0) d.put("seekMs", seekMs);
            notifyListeners("control", d);
        });
    }

    @PluginMethod
    public void prepare(PluginCall call) {
        PlayerService.prepare(getContext());
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void update(PluginCall call) {
        PlayerService.ensure(getContext());
        PlayerService svc = PlayerService.get();
        if (svc == null) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("reason", "service-not-ready");
            call.resolve(ret);
            return;
        }
        // JS 传来的毫秒是数字：用 Double 读再转 long，避免 getLong 对 Integer/Double 的兼容坑
        Double pos = call.getDouble("positionMs", 0.0);
        Double dur = call.getDouble("durationMs", 0.0);
        svc.update(
                call.getString("title", ""),
                call.getString("artist", ""),
                call.getString("album", ""),
                call.getString("coverPath", ""),
                call.getString("coverUrl", ""),
                Boolean.TRUE.equals(call.getBoolean("playing", false)),
                pos == null ? 0L : pos.longValue(),
                dur == null ? 0L : dur.longValue(),
                call.getString("lyric", "")
        );
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        try {
            Intent i = new Intent(getContext(), PlayerService.class)
                    .setAction(PlayerService.ACTION_STOP);
            getContext().startService(i);
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    /** 包信息：设置页显示的版本号以实际安装的包为准，别让「界面写的」和「装的」对不上 */
    @PluginMethod
    public void appInfo(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            android.content.pm.PackageInfo pi = getContext().getPackageManager()
                    .getPackageInfo(getContext().getPackageName(), 0);
            ret.put("versionName", pi.versionName == null ? "" : pi.versionName);
            ret.put("versionCode", Build.VERSION.SDK_INT >= 28
                    ? pi.getLongVersionCode() : pi.versionCode);
            ret.put("packageName", getContext().getPackageName());
        } catch (Exception e) {
            ret.put("versionName", "");
            ret.put("versionCode", 0);
        }
        call.resolve(ret);
    }

    /** 13+ 通知栏控制需要 POST_NOTIFICATIONS，被拒时锁屏仍可用但看不到通知 */
    @PluginMethod
    public void hasNotificationPermission(PluginCall call) {
        JSObject ret = new JSObject();
        boolean granted = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            granted = getContext().checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                    == android.content.pm.PackageManager.PERMISSION_GRANTED;
        }
        ret.put("granted", granted);
        call.resolve(ret);
    }
}
