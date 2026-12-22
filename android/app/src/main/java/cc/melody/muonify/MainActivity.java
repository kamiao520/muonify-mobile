package cc.melody.muonify;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebSettings;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 设备 IPv6 不通时，Java HttpURLConnection 会先等满 connectTimeout 才回落 IPv4，
        // 冷启动首批请求要 6~12 秒。App 的网络出口只走 IPv4，直接关掉 AAAA 尝试。
        try {
            System.setProperty("java.net.preferIPv4Stack", "true");
        } catch (Exception ignored) {
        }
        // 必须在 super.onCreate 之前注册：Bridge 初始化时会遍历已注册插件
        registerPlugin(SafPlugin.class);
        registerPlugin(PlaybackPlugin.class);
        // 音源沙箱的请求出口：绕 CORS、带自定义 UA/Cookie、跟重定向
        registerPlugin(HttpPlugin.class);
        // Spotify 浏览器授权 + token 刷新（P9 第一步）
        registerPlugin(SpotifyAuthPlugin.class);
        // Spotify 音频解密 → 本地 /sp 流（P9 第二步，librespot-java）
        registerPlugin(SpotifyStreamPlugin.class);
        // 歌词页的横屏 + 沉浸式
        registerPlugin(OrientationPlugin.class);
        // 自定义背景：相册选图/视频导入到应用私有目录
        registerPlugin(BgPlugin.class);
        // 桌面歌词：系统悬浮窗（D2 经典双行）
        registerPlugin(DesktopLyricPlugin.class);
        super.onCreate(savedInstanceState);

        /* 页面源是 https://localhost，音频走 http://127.0.0.1:<port>。
           这属于混合内容，默认会被 WebView 拦掉，<audio> 直接静默失败。
           本地端点是自己的进程，放开是安全的。 */
        try {
            WebSettings s = getBridge().getWebView().getSettings();
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
            s.setMediaPlaybackRequiresUserGesture(false);
        } catch (Exception ignored) {
        }

        /* 13+ 通知要单独授权，不申请的话媒体通知卡片根本不会出现。
           等页面画完再问，别一进应用就弹窗压住首屏。 */
        askNotificationPermission();
    }

    private void askNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            try {
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1001);
            } catch (Exception ignored) {
            }
        }, 1500);
    }

    /**
     * 返回键先问页面：歌词页开着就先收歌词页，队列/弹窗开着就先收那一层，
     * 页面说「我不管」才真的退出应用。
     *
     * 为什么需要这条：歌词页的工具条平时是收起的（轻点才唤出），
     * 如果返回键直接退出应用，用户会觉得「退不出去 / 一按就杀进程」。
     */
    @Override
    public void onBackPressed() {
        WebView wv = (getBridge() != null) ? getBridge().getWebView() : null;
        if (wv == null) {
            defaultBack();
            return;
        }
        try {
            wv.evaluateJavascript("(window.__muBack && window.__muBack()) ? '1' : '0'", value -> {
                if (!"\"1\"".equals(value)) defaultBack();
            });
        } catch (Exception e) {
            defaultBack();
        }
    }

    /** super.onBackPressed() 在 lambda 里不能用限定调用，单独包一层 */
    private void defaultBack() {
        super.onBackPressed();
    }
}
