package cc.melody.muonify;

import android.app.Activity;
import android.content.pm.ActivityInfo;
import android.view.View;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * 屏幕方向 + 沉浸式 的桥。给歌词页用：横过来、把状态栏和导航栏收起来。
 *
 * 只做两件事：setRequestedOrientation 和隐藏 systemBars。
 * WebView 里的 screen.orientation.lock() 在安卓 WebView 上并不可靠
 * （多数机型直接忽略），所以这件事必须由原生做。
 *
 * 清单里没写死 screenOrientation，默认就是跟随传感器；
 * 这里只是临时改一下，退出歌词页必须回到 UNSPECIFIED，
 * 否则用户回首页还是横的。
 */
@CapacitorPlugin(name = "Orientation")
public class OrientationPlugin extends Plugin {

    /** 换方向必须在主线程调，Capacitor 的插件方法不保证在 UI 线程 */
    @PluginMethod
    public void lock(PluginCall call) {
        final String mode = call.getString("mode", "auto");
        final int want;
        if ("landscape".equals(mode)) {
            // SENSOR_LANDSCAPE：允许左右两个方向，用户倒手拿不会翻回去
            want = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
        } else if ("portrait".equals(mode)) {
            want = ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT;
        } else if ("sensor".equals(mode)) {
            // 完全跟着重力走，不看系统的旋转锁
            want = ActivityInfo.SCREEN_ORIENTATION_SENSOR;
        } else if ("auto".equals(mode)) {
            /* 还原用。真机上试过 UNSPECIFIED：从横屏锁回来它不会转回去
               （系统认为「没偏好」，就保持当前这个），USER 才会按用户的
               旋转设置重新算一次方向。 */
            want = ActivityInfo.SCREEN_ORIENTATION_USER;
        } else {
            want = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;
        }

        final Activity activity = getActivity();
        if (activity == null) {
            call.reject("activity 不在了");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                activity.setRequestedOrientation(want);
            } catch (Exception ignored) {
                // 个别机型在分屏/画中画下会抛，忽略即可，页面本身照常可用
            }
        });

        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("mode", mode);
        call.resolve(ret);
    }

    /**
     * 沉浸式：藏掉状态栏和导航栏，边缘滑动可以临时唤回。
     *
     * targetSdk 35 在 Android 15+ 已经强制 edge-to-edge，所以这里不再动
     * setDecorFitsSystemWindows —— 把它改回 true 会把现有的安全区布局搞乱。
     * 只做「藏 / 显示 + 滑动临时唤出」。
     */
    @PluginMethod
    public void immersive(PluginCall call) {
        final boolean on = Boolean.TRUE.equals(call.getBoolean("on", Boolean.FALSE));
        final Activity activity = getActivity();
        if (activity == null) {
            call.reject("activity 不在了");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                View decor = activity.getWindow().getDecorView();
                WindowInsetsControllerCompat c =
                        WindowCompat.getInsetsController(activity.getWindow(), decor);
                if (c == null) return;
                if (on) {
                    c.setSystemBarsBehavior(
                            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                    c.hide(WindowInsetsCompat.Type.systemBars());
                } else {
                    c.show(WindowInsetsCompat.Type.systemBars());
                    c.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_DEFAULT);
                }
            } catch (Exception ignored) {
            }
        });

        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("on", on);
        call.resolve(ret);
    }

    /**
     * 系统栏实际占掉的内边距，单位用 CSS px（dp），跟页面布局同一套坐标。
     *
     * 为什么需要它：targetSdk 35 强制 edge-to-edge，页面是从物理屏幕 0 点开始的，
     * 状态栏是「盖」在页面上的。安卓 WebView 的 env(safe-area-inset-*) 只报
     * 刘海（displayCutout），不报状态栏/导航栏 —— 真机实测竖屏四项全是 0，
     * 于是标题栏会被状态栏压住。这里把 systemBars + cutout 的合取值报给页面，
     * 页面用 max(var(--ins-top), env(...)) 兜底，两种来源哪个有值用哪个。
     */
    @PluginMethod
    public void insets(PluginCall call) {
        final Activity activity = getActivity();
        if (activity == null) {
            call.reject("activity 不在了");
            return;
        }
        activity.runOnUiThread(() -> {
            int top = 0, bottom = 0, left = 0, right = 0;
            try {
                View decor = activity.getWindow().getDecorView();
                WindowInsetsCompat wi = ViewCompat.getRootWindowInsets(decor);
                if (wi != null) {
                    Insets bars = wi.getInsets(
                            WindowInsetsCompat.Type.systemBars()
                                    | WindowInsetsCompat.Type.displayCutout());
                    top = bars.top;
                    bottom = bars.bottom;
                    left = bars.left;
                    right = bars.right;
                }
            } catch (Exception ignored) {
            }
            float d = activity.getResources().getDisplayMetrics().density;
            if (d <= 0) d = 1f;
            JSObject ret = new JSObject();
            ret.put("top", top / (double) d);
            ret.put("bottom", bottom / (double) d);
            ret.put("left", left / (double) d);
            ret.put("right", right / (double) d);
            call.resolve(ret);
        });
    }
}
