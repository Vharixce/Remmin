package app.remmin.android;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import androidx.core.app.NotificationCompat;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import androidx.media.app.NotificationCompat.MediaStyle;
import java.util.Locale;

/**
 * Keeps whatever plays in the Remmin WebView sounding while the screen is off. A foreground
 * service (mediaPlayback type) with a partial wake lock keeps the process alive and the CPU
 * awake, so the media element in the page keeps playing. A media session and a media-style
 * notification show what plays, with play / pause / stop; those buttons and the lock-screen
 * controls go back to the page as mediaEvent (RemminMediaPlugin), which works the element.
 * The page reports through RemminMediaPlugin.setState: "playing", "paused" or "stopped".
 */
public class MediaService extends Service {
    public static final String ACTION_STATE = "app.remmin.android.MEDIA_STATE";
    public static final String ACTION_PLAY = "app.remmin.android.MEDIA_PLAY";
    public static final String ACTION_PAUSE = "app.remmin.android.MEDIA_PAUSE";
    public static final String ACTION_STOP = "app.remmin.android.MEDIA_STOP";
    public static final String ACTION_PREVIOUS = "app.remmin.android.MEDIA_PREVIOUS";
    public static final String ACTION_NEXT = "app.remmin.android.MEDIA_NEXT";
    static final int NOTIFICATION_ID = 1002;
    static final String CHANNEL_ID = "remmin_media";

    private static volatile boolean running = false;
    static boolean isRunning() { return running; }

    private MediaSessionCompat session;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private PowerManager.WakeLock wakeLock;
    private String state = "stopped";
    private String title = "Remmin";
    private long durationMs = 0;
    private long positionMs = 0;
    private long positionChangedAt = 0;
    private boolean canSkip = false;
    private boolean foreground = false;

    private final Runnable positionTick = new Runnable() {
        @Override public void run() {
            if (!"playing".equals(state)) return;
            updateSession(true, false);
            if (foreground) showForeground(true);
            handler.postDelayed(this, 1000);
        }
    };

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public void onCreate() {
        super.onCreate();
        running = true;
        session = new MediaSessionCompat(this, "RemminMedia");
        session.setCallback(new MediaSessionCompat.Callback() {
            @Override public void onPlay() { RemminMediaPlugin.notifyMediaEvent("play"); }
            @Override public void onPause() { RemminMediaPlugin.notifyMediaEvent("pause"); }
            @Override public void onStop() { RemminMediaPlugin.notifyMediaEvent("stop"); }
            @Override public void onSeekTo(long pos) {
                positionMs = Math.max(0, durationMs > 0 ? Math.min(pos, durationMs) : pos);
                positionChangedAt = SystemClock.elapsedRealtime();
                updateSession("playing".equals(state), "stopped".equals(state));
                if (foreground) showForeground("playing".equals(state));
                RemminMediaPlugin.notifyMediaEvent("seek", positionMs);
            }
            @Override public void onSkipToPrevious() { RemminMediaPlugin.notifyMediaEvent("previous"); }
            @Override public void onSkipToNext() { RemminMediaPlugin.notifyMediaEvent("next"); }
        });
        session.setActive(true);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_PLAY.equals(action)) { RemminMediaPlugin.notifyMediaEvent("play"); return START_NOT_STICKY; }
        if (ACTION_PAUSE.equals(action)) { RemminMediaPlugin.notifyMediaEvent("pause"); return START_NOT_STICKY; }
        if (ACTION_STOP.equals(action)) { RemminMediaPlugin.notifyMediaEvent("stop"); return START_NOT_STICKY; }
        if (ACTION_PREVIOUS.equals(action)) { RemminMediaPlugin.notifyMediaEvent("previous"); return START_NOT_STICKY; }
        if (ACTION_NEXT.equals(action)) { RemminMediaPlugin.notifyMediaEvent("next"); return START_NOT_STICKY; }
        if (ACTION_STATE.equals(action)) {
            String s = intent.getStringExtra("state");
            state = s != null ? s : "stopped";
            String t = intent.getStringExtra("title");
            title = t != null && !t.trim().isEmpty() ? t : "Remmin";
            durationMs = Math.max(0, intent.getLongExtra("durationMs", 0));
            positionMs = Math.max(0, intent.getLongExtra("positionMs", 0));
            positionChangedAt = SystemClock.elapsedRealtime();
            canSkip = intent.getBooleanExtra("canSkip", false);
            applyState();
        }
        return START_NOT_STICKY;
    }

    private void applyState() {
        boolean playing = "playing".equals(state);
        boolean stopped = "stopped".equals(state);
        handler.removeCallbacks(positionTick);
        updateSession(playing, stopped);
        if (stopped) {
            // answer the startForegroundService contract first if one is open, then go away
            if (!foreground) { try { showForeground(false); } catch (Exception ignored) {} }
            teardown();
            return;
        }
        session.setActive(true);
        if (playing) acquireWakeLock(); else releaseWakeLock();
        showForeground(playing);
        if (playing) handler.postDelayed(positionTick, 1000);
    }

    private void updateSession(boolean playing, boolean stopped) {
        try {
            int pbState = playing ? PlaybackStateCompat.STATE_PLAYING
                : stopped ? PlaybackStateCompat.STATE_STOPPED : PlaybackStateCompat.STATE_PAUSED;
            long actions = PlaybackStateCompat.ACTION_PLAY | PlaybackStateCompat.ACTION_PAUSE
                | PlaybackStateCompat.ACTION_PLAY_PAUSE | PlaybackStateCompat.ACTION_STOP;
            if (durationMs > 0) actions |= PlaybackStateCompat.ACTION_SEEK_TO;
            if (canSkip) actions |= PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS | PlaybackStateCompat.ACTION_SKIP_TO_NEXT;
            session.setMetadata(new MediaMetadataCompat.Builder()
                .putString(MediaMetadataCompat.METADATA_KEY_TITLE, title)
                .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, "Remmin")
                .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, durationMs)
                .build());
            session.setPlaybackState(new PlaybackStateCompat.Builder()
                .setActions(actions)
                .setState(pbState, playbackPosition(), playing ? 1.0f : 0.0f)
                .build());
        } catch (Exception ignored) {}
    }

    private long playbackPosition() {
        long position = positionMs;
        if ("playing".equals(state) && positionChangedAt > 0) {
            position += SystemClock.elapsedRealtime() - positionChangedAt;
        }
        if (durationMs > 0) position = Math.min(position, durationMs);
        return Math.max(0, position);
    }

    private void showForeground(boolean playing) {
        Notification n = buildNotification(playing);
        try {
            if (!foreground) {
                // called within seconds of startForegroundService, or the system kills the service
                if (Build.VERSION.SDK_INT >= 34) {
                    startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
                } else {
                    startForeground(NOTIFICATION_ID, n);
                }
                foreground = true;
            } else {
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                nm.notify(NOTIFICATION_ID, n);
            }
        } catch (Exception ignored) {}
    }

    private Notification buildNotification(boolean playing) {
        createChannel();
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent openApp = PendingIntent.getActivity(this, 0,
            new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), flags);
        PendingIntent playPause = PendingIntent.getService(this, 1,
            new Intent(this, MediaService.class).setAction(playing ? ACTION_PAUSE : ACTION_PLAY), flags);
        PendingIntent stop = PendingIntent.getService(this, 2,
            new Intent(this, MediaService.class).setAction(ACTION_STOP), flags);
        PendingIntent previous = PendingIntent.getService(this, 3,
            new Intent(this, MediaService.class).setAction(ACTION_PREVIOUS), flags);
        PendingIntent next = PendingIntent.getService(this, 4,
            new Intent(this, MediaService.class).setAction(ACTION_NEXT), flags);
        NotificationCompat.Action playPauseAction = new NotificationCompat.Action.Builder(
            playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
            playing ? "Pause" : "Play", playPause).build();
        NotificationCompat.Action stopAction = new NotificationCompat.Action.Builder(
            android.R.drawable.ic_menu_close_clear_cancel, "Stop", stop).build();
        NotificationCompat.Action previousAction = new NotificationCompat.Action.Builder(
            android.R.drawable.ic_media_previous, "Previous", previous).build();
        NotificationCompat.Action nextAction = new NotificationCompat.Action.Builder(
            android.R.drawable.ic_media_next, "Next", next).build();
        session.setSessionActivity(openApp);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(positionText())
            .setContentIntent(openApp)
            .setDeleteIntent(stop) // swiping the notification away stops the sound
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setOngoing(playing);
        if (canSkip) builder.addAction(previousAction);
        builder.addAction(playPauseAction);
        if (canSkip) builder.addAction(nextAction);
        builder.addAction(stopAction);
        if (Build.VERSION.SDK_INT < 29 && durationMs > 0) {
            builder.setProgress(100, (int) Math.min(100, playbackPosition() * 100 / durationMs), false);
        }
        MediaStyle style = new MediaStyle()
            .setMediaSession(session.getSessionToken());
        if (canSkip) style.setShowActionsInCompactView(0, 1, 2);
        else style.setShowActionsInCompactView(0, 1);
        return builder.setStyle(style).build();
    }

    private String positionText() {
        long position = playbackPosition();
        return durationMs > 0 ? clockTime(position) + " / " + clockTime(durationMs) : clockTime(position);
    }

    private static String clockTime(long ms) {
        long seconds = Math.max(0, ms) / 1000;
        long hours = seconds / 3600;
        long minutes = seconds % 3600 / 60;
        long rest = seconds % 60;
        return hours > 0
            ? String.format(Locale.US, "%d:%02d:%02d", hours, minutes, rest)
            : String.format(Locale.US, "%d:%02d", minutes, rest);
    }

    private void createChannel() {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Media playback",
                NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Shows what is playing in Remmin");
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        } catch (Exception ignored) {}
    }

    private void acquireWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) return;
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "remmin:media");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire();
        } catch (Exception ignored) {}
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null) {
                if (wakeLock.isHeld()) wakeLock.release();
                wakeLock = null;
            }
        } catch (Exception ignored) {}
    }

    private void teardown() {
        handler.removeCallbacks(positionTick);
        releaseWakeLock();
        try { if (foreground) stopForeground(true); } catch (Exception ignored) {}
        foreground = false;
        try { session.setActive(false); } catch (Exception ignored) {}
        stopSelf();
    }

    @Override
    public void onDestroy() {
        running = false;
        handler.removeCallbacks(positionTick);
        releaseWakeLock();
        try { if (session != null) session.release(); } catch (Exception ignored) {}
        super.onDestroy();
    }
}
