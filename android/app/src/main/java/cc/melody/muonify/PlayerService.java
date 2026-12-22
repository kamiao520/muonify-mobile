package cc.melody.muonify;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.IBinder;
import android.os.SystemClock;
import android.util.Log;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 后台播放的前台服务。
 *
 * 播放本身仍在 WebView 的 <audio> 里 —— 节奏模式的频谱与节拍依赖 AnalyserNode，
 * 换成 ExoPlayer 等于重写那套可视化。这个服务只负责三件 Web 做不到的事：
 *  1. 以前台服务身份保活，避免锁屏后被系统当普通后台进程回收；
 *  2. 持有 MediaSession，让锁屏、通知栏、耳机键、车机都能看到并控制；
 *  3. 把控制命令转成 JS 调用，交回给真正的播放器。
 */
public class PlayerService extends Service {

    private static final String TAG = "MuonifyPlayer";
    private static final String CHANNEL_ID = "playback";
    private static final int NOTI_ID = 1001;

    static final String ACTION_PLAY = "cc.melody.muonify.PLAY";
    static final String ACTION_PAUSE = "cc.melody.muonify.PAUSE";
    static final String ACTION_NEXT = "cc.melody.muonify.NEXT";
    static final String ACTION_PREV = "cc.melody.muonify.PREV";
    static final String ACTION_STOP = "cc.melody.muonify.STOP";
    /** 只建服务实例，不进前台、不出通知 */
    static final String ACTION_PREPARE = "cc.melody.muonify.PREPARE";

    /** 控制事件回传给 JS 的口子，由插件在 load() 时注册 */
    interface ControlSink {
        void onControl(String action, long seekMs);
    }

    static volatile PlayerService instance;
    private static volatile ControlSink sink;

    private MediaSession session;
    private final ExecutorService io = Executors.newSingleThreadExecutor();

    private String title = "";
    private String artist = "";
    private String album = "";
    private String coverPath = "";
    private String coverUrl = "";
    private String lyricInfo = "";
    private Bitmap cover;
    private AudioManager audioManager;
    private boolean focusHeld = false;
    private AudioManager.OnAudioFocusChangeListener focusListener;
    private boolean playing = false;
    private long positionMs = 0;
    private long durationMs = 0;
    private long lastReportAt = 0;

    static void setControlSink(ControlSink s) {
        sink = s;
    }

    static PlayerService get() {
        return instance;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        createChannel();
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        focusListener = focus -> {
            if (focus == AudioManager.AUDIOFOCUS_LOSS
                    || focus == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                if (playing) fire("pause", 0);
            }
        };
        session = new MediaSession(this, "Muonify");
        session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS
                | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { fire("play", 0); }
            @Override public void onPause() { fire("pause", 0); }
            @Override public void onStop() { fire("stop", 0); }
            @Override public void onSkipToNext() { fire("next", 0); }
            @Override public void onSkipToPrevious() { fire("prev", 0); }
            @Override public void onSeekTo(long pos) { fire("seek", pos); }
        });
        // 点锁屏/通知里的会话卡片标题回到应用
        try {
            Intent open = new Intent(this, MainActivity.class)
                    .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            int fl = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) fl |= PendingIntent.FLAG_IMMUTABLE;
            session.setSessionActivity(PendingIntent.getActivity(this, 0, open, fl));
        } catch (Exception ignored) {
        }
        session.setActive(true);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();

        // 只建实例：不进前台、不出通知、不改状态
        if (ACTION_PREPARE.equals(action)) return START_STICKY;

        // 收到 STOP 就不该先进前台再退，否则通知会闪一下
        if (ACTION_STOP.equals(action)) {
            playing = false;
            abandonFocus();
            pushState();
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }

        // startForegroundService 之后必须尽快 startForeground，否则系统按 ANR 处理
        // （5 秒窗口）。这里先无条件进前台，元数据随后由 update() 补上。
        startForegroundCompat();

        if (ACTION_PLAY.equals(action)) fire("play", 0);
        else if (ACTION_PAUSE.equals(action)) fire("pause", 0);
        else if (ACTION_NEXT.equals(action)) fire("next", 0);
        else if (ACTION_PREV.equals(action)) fire("prev", 0);
        // START_STICKY：被系统杀掉后能被重建（锁屏久了常见）
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        if (session != null) {
            session.setActive(false);
            session.release();
            session = null;
        }
        if (instance == this) instance = null;
        abandonFocus();
        io.shutdownNow();
        super.onDestroy();
    }

    /** 系统杀掉进程后再拉起时，session 要重新建立。
     *
     * Android 12+ 不允许后台应用 startForegroundService（锁屏时 App 不算前台，
     * 会被 `mAllowStartForeground false` 拒掉）。所以这里先试前台启动，
     * 失败就退回普通 startService —— 服务实例建起来后，update() 里再升级成前台。 */
    static void ensure(Context ctx) {
        if (instance != null) return;
        Intent i = new Intent(ctx, PlayerService.class);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
            else ctx.startService(i);
            return;
        } catch (Exception e) {
            Log.w(TAG, "startForegroundService refused: " + e.getMessage());
        }
        try {
            ctx.startService(i);
        } catch (Exception e) {
            Log.w(TAG, "startService refused: " + e.getMessage());
        }
    }

    /** 趁 Activity 可见时先把服务实例建好，避免锁屏后第一次播放起不来 */
    static void prepare(Context ctx) {
        if (instance != null) return;
        try {
            ctx.startService(new Intent(ctx, PlayerService.class).setAction(ACTION_PREPARE));
        } catch (Exception e) {
            Log.w(TAG, "prepare failed: " + e.getMessage());
        }
    }

    /* ==================== 状态同步 ==================== */

    /**
     * @param seekable 0 表示不支持拖动进度
     */
    void update(String title, String artist, String album, String coverPath, String coverUrl,
                boolean playing, long positionMs, long durationMs) {
        update(title, artist, album, coverPath, coverUrl, playing, positionMs, durationMs, null);
    }

    void update(String title, String artist, String album, String coverPath, String coverUrl,
                boolean playing, long positionMs, long durationMs, String lyric) {
        boolean trackChanged = !eq(this.title, title) || !eq(this.artist, artist);
        boolean coverChanged = !eq(this.coverPath, coverPath) || !eq(this.coverUrl, coverUrl);
        boolean lyricChanged = lyric != null && !eq(this.lyricInfo, lyric);
        if (lyric != null) this.lyricInfo = lyric;
        boolean wasPlaying = this.playing;

        this.title = title == null ? "" : title;
        this.artist = artist == null ? "" : artist;
        this.album = album == null ? "" : album;
        this.playing = playing;
        this.positionMs = positionMs;
        this.durationMs = durationMs;
        if (coverChanged) {
            this.coverPath = coverPath == null ? "" : coverPath;
            this.coverUrl = coverUrl == null ? "" : coverUrl;
            this.cover = null;
            loadCover(this.coverPath, this.coverUrl);
        }

        if (trackChanged || lyricChanged || (playing && !wasPlaying)) {
            // 每次开播也补一次元数据：锁屏歌词字段要在播放时才被系统读取
            if (session != null) session.setMetadata(buildMetadata(cover));
        }
        if (playing && !wasPlaying) ensureFocus();
        else if (!playing && wasPlaying) abandonFocus();

        pushState();
        // 播放中必须持续前台，暂停后保留通知（用户要能从通知栏恢复）
        startForegroundCompat();
        pushNotification();
    }

    /** 元数据统一从这里出：标题/歌手/专辑/时长 + 封面位图 + 封面 URI + 锁屏歌词 */
    private MediaMetadata buildMetadata(Bitmap bmp) {
        MediaMetadata.Builder md = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                .putString(MediaMetadata.METADATA_KEY_ALBUM, album)
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE, title)
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE, artist)
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_DESCRIPTION, album)
                .putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs);
        if (bmp != null) {
            md.putBitmap(MediaMetadata.METADATA_KEY_ART, bmp);
            md.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, bmp);
        }
        if (coverUrl != null && (coverUrl.startsWith("http://") || coverUrl.startsWith("https://"))) {
            try {
                md.putString(MediaMetadata.METADATA_KEY_ALBUM_ART_URI, coverUrl);
                md.putString(MediaMetadata.METADATA_KEY_ART_URI, coverUrl);
            } catch (Exception ignored) {
            }
        }
        // 锁屏歌词（ColorOS 等系统读的 lyricInfo，JSON 字符串）；不认识它的系统会忽略
        if (lyricInfo != null && !lyricInfo.isEmpty()) {
            try {
                md.putText("lyricInfo", lyricInfo);
            } catch (Exception ignored) {
            }
        }
        return md.build();
    }

    private void ensureFocus() {
        // 音频焦点交给 WebView 的 <audio>（Chromium 的 AudioFocusDelegate）自己管。
        // 如果这里再向 AudioManager 抢一次焦点，系统会把 AUDIOFOCUS_LOSS(-1) 派回本服务的
        // focusListener，触发 fire("pause")，刚点下的播放 100ms 后又自己暂停（真机 logcat 铁证）。
        focusHeld = false;
    }

    private void abandonFocus() {
        focusHeld = false;
    }

    private void pushState() {
        if (session == null) return;
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE
                | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_STOP
                | PlaybackState.ACTION_SKIP_TO_NEXT | PlaybackState.ACTION_SKIP_TO_PREVIOUS
                | PlaybackState.ACTION_SEEK_TO;
        int state = playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED;
        lastReportAt = SystemClock.elapsedRealtime();
        Log.d(TAG, "pushState state=" + state + " pos=" + positionMs + " dur=" + durationMs);
        session.setPlaybackState(new PlaybackState.Builder()
                .setActions(actions)
                .setState(state, positionMs, playing ? 1f : 0f, lastReportAt)
                .build());
    }

    private void fire(String action, long seekMs) {
        ControlSink s = sink;
        if (s != null) s.onControl(action, seekMs);
    }

    /* ==================== 通知 ==================== */

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null) return;
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID, "播放控制", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("锁屏与通知栏的播放控制");
        ch.setShowBadge(false);
        ch.setSound(null, null);
        nm.createNotificationChannel(ch);
    }

    private PendingIntent serviceIntent(String action) {
        Intent i = new Intent(this, PlayerService.class).setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getService(this, action.hashCode(), i, flags);
    }

    private Notification buildNotification() {
        Intent open = new Intent(this, MainActivity.class)
                .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int oflags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) oflags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent content = PendingIntent.getActivity(this, 0, open, oflags);

        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            b = new Notification.Builder(this, CHANNEL_ID);
        } else {
            b = new Notification.Builder(this);
        }

        b.setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle(title.isEmpty() ? "Muonify" : title)
                .setContentText(artist)
                .setContentIntent(content)
                .setOngoing(playing)
                .setShowWhen(false)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .addAction(android.R.drawable.ic_media_previous, "上一首", serviceIntent(ACTION_PREV))
                .addAction(playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                        playing ? "暂停" : "播放",
                        serviceIntent(playing ? ACTION_PAUSE : ACTION_PLAY))
                .addAction(android.R.drawable.ic_media_next, "下一首", serviceIntent(ACTION_NEXT));

        if (cover != null) b.setLargeIcon(cover);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
            } catch (Exception ignored) {
            }
        }
        if (album != null && !album.isEmpty()) b.setSubText(album);

        Notification.MediaStyle style = new Notification.MediaStyle()
                .setShowActionsInCompactView(0, 1, 2);
        if (session != null) style.setMediaSession(session.getSessionToken());
        b.setStyle(style);
        return b.build();
    }

    private void pushNotification() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        try {
            Notification n = buildNotification();
            nm.notify(NOTI_ID, n);
            // Android 16（API 36）实时更新：ColorOS 16 / 原生流体云会读 promoted ongoing。
            // compileSdk 35 没有这个方法，反射调用并整套 catch —— 系统不支持就当没发生。
            if (Build.VERSION.SDK_INT >= 36) {
                try {
                    java.lang.reflect.Method m = NotificationManager.class.getMethod(
                            "requestPromotedOngoing", Notification.class, boolean.class);
                    m.invoke(nm, n, true);
                } catch (Throwable ignored) {
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "notify failed: " + e.getMessage());
        }
    }

    private void startForegroundCompat() {
        try {
            Notification n = buildNotification();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTI_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTI_ID, n);
            }
        } catch (Exception e) {
            Log.w(TAG, "startForeground failed: " + e.getMessage());
        }
    }

    /* ==================== 封面 ==================== */

    private void loadCover(String path, String url) {
        if ((path == null || path.isEmpty()) && (url == null || url.isEmpty())) return;
        io.execute(() -> {
            Bitmap bmp = null;
            // 私有目录的封面文件最可靠，先试它
            try {
                if (path != null && !path.isEmpty()) bmp = BitmapFactory.decodeFile(path);
            } catch (Exception ignored) {
            }
            if (bmp == null && url != null && !url.isEmpty()) {
                try {
                    if (url.startsWith("http://") || url.startsWith("https://")) {
                        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                        c.setConnectTimeout(3500);
                        c.setReadTimeout(3500);
                        // 封面 CDN 会看 Referer/UA，缺了可能 403 或给占位图
                        c.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36");
                        c.setRequestProperty("Referer", "https://www.kugou.com/");
                        c.setInstanceFollowRedirects(true);
                        try (InputStream in = c.getInputStream()) {
                            bmp = BitmapFactory.decodeStream(in);
                        }
                    } else if (url.startsWith("file://")) {
                        bmp = BitmapFactory.decodeFile(url.substring(7));
                    } else if (url.startsWith("/")) {
                        bmp = BitmapFactory.decodeFile(url);
                    }
                } catch (Exception ignored) {
                }
            }
            if (bmp == null) return;
            cover = bmp;
            // 封面晚到：元数据里补一张，通知也跟着刷新
            if (session != null) {
                session.setMetadata(buildMetadata(bmp));
            }
            pushNotification();
        });
    }

    private static boolean eq(String a, String b) {
        if (a == null) return b == null;
        return a.equals(b);
    }
}
