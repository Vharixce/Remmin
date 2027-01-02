package app.remmin.android;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.content.res.AssetFileDescriptor;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.speech.tts.TextToSpeech;
import androidx.core.app.NotificationCompat;
import com.getcapacitor.JSObject;
import java.util.Locale;

/**
 * Rings an alarm while Remmin is not in front: alarm sound at full alarm volume, repeating
 * vibration, a wake lock, and a full-screen Stop / Snooze screen over the lock screen.
 * The sound alternates with 30 s of silence (30 s sound, 30 s silence, …) until it is answered;
 * after 90 seconds without an answer (two sound phases) it snoozes by itself (at most 5 times, then it ends).
 */
public class AlarmService extends Service {
    public static final String ACTION_RING = "app.remmin.android.RING";
    public static final String ACTION_STOP = "app.remmin.android.STOP";
    public static final String ACTION_SNOOZE = "app.remmin.android.SNOOZE";
    public static final String ACTION_MUTE = "app.remmin.android.MUTE";
    public static final String ACTION_DISMISS = "app.remmin.android.DISMISS";
    static final int NOTIFICATION_ID = 1001;
    static final String CHANNEL_ID = "remmin_alarms";
    static final String MUTED_CHANNEL_ID = "remmin_alarms_muted";
    static final String REMINDER_CHANNEL_ID = "remmin_reminders";
    static final String REMINDER_MUTED_CHANNEL_ID = "remmin_reminders_muted";
    private static final long RING_MS = 90 * 1000; // ring window: exactly two 30 s sound phases; then it snoozes by itself
    private static final long SOUND_PHASE_MS = 30 * 1000; // per cycle: 30 s of sound …
    private static final long SILENCE_MS = 30 * 1000;     // … then 30 s of silence, repeating
    private static final int MAX_SNOOZES = 5;
    private static final long INTRO_TIMEOUT_MS = 15000;

    static PowerManager.WakeLock handoff; // wake lock passed on from AlarmReceiver
    private static volatile AlarmRow current;      // the ring that is sounding right now
    private static volatile AlarmService instance;
    private static final AlarmVibrator fallbackVibrator = new AlarmVibrator();
    private static volatile boolean fallbackActive;
    private static volatile AlarmRow fallbackRow;
    private static volatile long fallbackUntil;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final AlarmVibrator alarmVibrator = new AlarmVibrator();
    private PowerManager.WakeLock wakeLock;
    private MediaPlayer player;
    private MediaPlayer introPlayer;
    private TextToSpeech speech;
    private boolean speechReady;
    private boolean speechStarting;
    private int speechGeneration;
    private AudioManager audio;
    private int previousVolume = -1;

    private final Runnable timeout = new Runnable() {
        @Override public void run() { onRingTimeout(); }
    };

    private boolean soundPhase = true;
    private final Runnable phaseFlip = new Runnable() {
        @Override public void run() { flipPhase(); }
    };

    /** Alternates sound and silence while the alarm rings unanswered (like the in-app cycle). */
    private void flipPhase() {
        if (current == null) return;
        if (AlarmStore.mutedEnabled(this)) {
            stopSound();
            alarmVibrator.stop();
            restoreVolume();
            handler.removeCallbacks(phaseFlip);
            return;
        }
        if (soundPhase) {
            stopSound();
            soundPhase = false;
            handler.postDelayed(phaseFlip, SILENCE_MS);
        } else {
            soundPhase = true;
            startSound();
            handler.postDelayed(phaseFlip, SOUND_PHASE_MS);
        }
    }

    static AlarmRow ringingRow() {
        if (current != null) return current;
        return fallbackActive && SystemClock.elapsedRealtime() < fallbackUntil ? fallbackRow : null;
    }

    private static boolean matches(AlarmRow row, String noteId, long dueTime) {
        return row != null && row.noteId.equals(noteId) && row.dueTime == dueTime;
    }

    static AlarmRow activeRow(AlarmRow requested) {
        if (requested == null) return null;
        AlarmRow active = ringingRow();
        return matches(active, requested.noteId, requested.dueTime) ? active : null;
    }

    static AlarmRow commitOpen(Context ctx, String noteId, long dueTime) {
        AlarmRow active = ringingRow();
        if (!matches(active, noteId, dueTime)) return null;
        if (current != null) {
            if (instance == null) return null;
            instance.finishRing("dismissed", 0, active);
        } else {
            clearFallback(ctx);
        }
        return active;
    }

    private static void clearFallback(Context ctx) {
        fallbackActive = false;
        fallbackRow = null;
        fallbackUntil = 0;
        fallbackVibrator.stop();
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            nm.cancel(NOTIFICATION_ID);
        } catch (Exception ignored) {}
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_MUTE.equals(action)) {
            onMuteChanged();
            return START_NOT_STICKY;
        }
        if (ACTION_DISMISS.equals(action)) {
            AlarmRow row = current;
            String noteId = intent.getStringExtra("noteId");
            long dueTime = intent.getLongExtra("dueTime", 0);
            if (row == null) {
                if (fallbackRow == null || matches(fallbackRow, noteId, dueTime)) clearFallback(this);
                stopSelf();
                return START_NOT_STICKY;
            }
            if (row.noteId.equals(noteId) && row.dueTime == dueTime) finishRing("dismissed", 0, row);
            return START_NOT_STICKY;
        }
        if (ACTION_STOP.equals(action)) {
            finishRing("stopped", 0, AlarmRow.fromIntent(intent));
            return START_NOT_STICKY;
        }
        if (ACTION_SNOOZE.equals(action)) {
            snoozeFromAction(AlarmRow.fromIntent(intent));
            return START_NOT_STICKY;
        }
        AlarmRow row = AlarmRow.fromIntent(intent);
        if (row == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        startRinging(row);
        return START_NOT_STICKY;
    }

    private void startRinging(AlarmRow row) {
        if (current != null) {
            AlarmRow old = current;
            current = null;
            cleanupRing(old, "replaced", 0);
        }
        current = row;
        fallbackActive = false;
        fallbackRow = null;
        fallbackUntil = 0;
        fallbackVibrator.stop();
        createChannel(this);
        Notification notification = buildNotification(this, row);
        try {
            // called first, within seconds of startForegroundService, or the system kills the service
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Exception e) {
            current = null;
            postFallbackNotification(this, row);
            stopSelf();
            return;
        }
        acquireWakeLock();
        if (handoff != null) {
            try { handoff.release(); } catch (Exception ignored) {}
            handoff = null;
        }
        soundPhase = true;
        handler.removeCallbacks(phaseFlip);
        if (!AlarmStore.mutedEnabled(this)) {
            maxAlarmVolume();
            startSound();
            if (AlarmStore.vibrateEnabled(this)) alarmVibrator.start(this);
            handler.postDelayed(phaseFlip, SOUND_PHASE_MS);
        }
        // Show the full-screen alarm directly (works while the exact alarm has the app
        // allowlisted); the notification's full-screen intent is the fallback path.
        try {
            Intent a = new Intent(this, AlarmActivity.class);
            row.putExtras(a);
            a.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(a);
        } catch (Exception ignored) {}
        handler.removeCallbacks(timeout);
        handler.postDelayed(timeout, RING_MS);
        RemminAlarmsPlugin.notifyEvent(RemminAlarmsPlugin.ringEvent(row));
    }

    private void onRingTimeout() {
        AlarmRow row = current;
        if (row == null) return;
        if (row.snoozes < MAX_SNOOZES) {
            long at = scheduleSnooze(row);
            finishRing("auto-snooze", at, row);
        } else {
            finishRing("timeout", 0, row);
        }
    }

    private void onMuteChanged() {
        if (current == null) {
            stopSelf();
            return;
        }
        handler.removeCallbacks(phaseFlip);
        if (AlarmStore.mutedEnabled(this)) {
            stopSound();
            alarmVibrator.stop();
            fallbackVibrator.stop();
            restoreVolume();
        } else {
            maxAlarmVolume();
            soundPhase = true;
            startSound();
            if (AlarmStore.vibrateEnabled(this)) alarmVibrator.start(this);
            handler.postDelayed(phaseFlip, SOUND_PHASE_MS);
        }
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            nm.notify(NOTIFICATION_ID, buildNotification(this, current));
        } catch (Exception ignored) {}
    }

    private void snoozeFromAction(AlarmRow fromIntent) {
        AlarmRow row = current != null ? current : fromIntent;
        if (row == null) {
            stopSelf();
            return;
        }
        if (row.snoozes >= MAX_SNOOZES) {
            finishRing("stopped", 0, row);
            return;
        }
        long at = scheduleSnooze(row);
        finishRing("snoozed", at, row);
    }

    private long scheduleSnooze(AlarmRow row) {
        long at = System.currentTimeMillis() + Math.max(1, row.snoozeMin) * 60000L;
        AlarmRow snooze = new AlarmRow(AlarmScheduler.requestCodeFor(row.noteId, at, "snooze"),
            row.noteId, row.title, row.dueTime, at, row.snoozeMin, row.snoozes + 1, "snooze", row.sound);
        AlarmStore.putRow(this, snooze);
        AlarmScheduler.schedule(this, snooze);
        return at;
    }

    private void finishRing(String action, long snoozeAt, AlarmRow row) {
        AlarmRow r = current != null ? current : row;
        current = null;
        cleanupRing(r, action, snoozeAt);
        stopSelf();
    }

    /** Stops sound, vibration, wake lock and the notification, and reports the outcome. */
    private void cleanupRing(AlarmRow row, String action, long snoozeAt) {
        handler.removeCallbacks(timeout);
        handler.removeCallbacks(phaseFlip);
        releaseSound();
        alarmVibrator.stop();
        fallbackActive = false;
        fallbackRow = null;
        fallbackUntil = 0;
        fallbackVibrator.stop();
        releaseWakeLock();
        restoreVolume();
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            nm.cancel(NOTIFICATION_ID);
        } catch (Exception ignored) {}
        if ("dismissed".equals(action)) AlarmActivity.dismissCurrent();
        if (row != null) {
            boolean answered = "stopped".equals(action) || "timeout".equals(action);
            if (answered && !"test".equals(row.kind)) {
                AlarmStore.addHandled(this, row.noteId, row.dueTime, row.title);
            }
            RemminAlarmsPlugin.notifyEvent(RemminAlarmsPlugin.endEvent(row, action, snoozeAt));
        }
    }

    /* ---- sound: the phone's alarm tone, looping, at full alarm volume ---- */

    private void maxAlarmVolume() {
        try {
            audio = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            int max = audio.getStreamMaxVolume(AudioManager.STREAM_ALARM);
            previousVolume = audio.getStreamVolume(AudioManager.STREAM_ALARM);
            if (previousVolume < max) audio.setStreamVolume(AudioManager.STREAM_ALARM, max, 0);
        } catch (Exception e) {
            previousVolume = -1;
        }
    }

    private void restoreVolume() {
        try {
            if (audio != null && previousVolume >= 0) {
                audio.setStreamVolume(AudioManager.STREAM_ALARM, previousVolume, 0);
            }
        } catch (Exception ignored) {}
        previousVolume = -1;
    }

    private void startSound() {
        stopSound();
        if (current != null && "tts:title".equals(current.sound)) startSpeech();
        else startPlayer();
    }

    private void startPlayer() {
        if (!soundPhase || introPlayer != null) return;
        stopSound();
        try {
            playUri(AlarmStore.soundUri(this, current != null ? current.sound : ""));
        } catch (Exception e) {
            stopSound();
            if (current == null || current.sound == null || current.sound.isEmpty()) return;
            try { playUri(AlarmStore.soundUri(this, "")); } catch (Exception ignored) { stopSound(); }
        }
    }

    private void playUri(Uri uri) throws Exception {
        if (uri == null) return;
        player = new MediaPlayer();
        player.setDataSource(this, uri);
        player.setAudioAttributes(new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build());
        player.setLooping(true);
        player.prepare();
        player.start();
    }

    private void startSpeech() {
        if (current == null || !soundPhase) return;
        releaseIntroPlayer();
        try (AssetFileDescriptor afd = getAssets().openFd("public/sfx/ringtone1.mp3")) {
            introPlayer = new MediaPlayer();
            introPlayer.setDataSource(afd.getFileDescriptor(), afd.getStartOffset(), afd.getLength());
            introPlayer.setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ALARM)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build());
            introPlayer.setOnCompletionListener(mp -> {
                releaseIntroPlayer();
                startSpeechAfterIntro();
            });
            introPlayer.setOnErrorListener((mp, what, extra) -> {
                releaseIntroPlayer();
                startSpeechAfterIntro();
                return true;
            });
            introPlayer.prepare();
            introPlayer.start();
            final MediaPlayer intro = introPlayer;
            handler.postDelayed(() -> {
                if (introPlayer != intro) return;
                releaseIntroPlayer();
                startSpeechAfterIntro();
            }, INTRO_TIMEOUT_MS);
        } catch (Exception e) {
            releaseIntroPlayer();
            startSpeechAfterIntro();
        }
    }

    private void startSpeechAfterIntro() {
        if (current == null || !soundPhase || introPlayer != null) return;
        if (speech == null) {
            speechStarting = true;
            final int generation = ++speechGeneration;
            speech = new TextToSpeech(this, status -> {
                if (generation != speechGeneration || current == null) return;
                speechStarting = false;
                if (status != TextToSpeech.SUCCESS) {
                    speechReady = false;
                    startPlayer();
                    return;
                }
                try {
                    speechReady = true;
                    int language = speech.setLanguage(Locale.getDefault());
                    if (language < 0) {
                        speechReady = false;
                        startPlayer();
                        return;
                    }
                    speech.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ALARM)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build());
                    speech.setSpeechRate(1.0f);
                    if (soundPhase && introPlayer == null) speakCurrentTitle();
                } catch (Exception e) {
                    speechReady = false;
                    startPlayer();
                }
            });
            return;
        }
        if (speechReady) speakCurrentTitle();
        else if (!speechStarting) startPlayer();
    }

    private void releaseIntroPlayer() {
        MediaPlayer p = introPlayer;
        introPlayer = null;
        if (p == null) return;
        try { p.setOnCompletionListener(null); } catch (Exception ignored) {}
        try { p.setOnErrorListener(null); } catch (Exception ignored) {}
        try { p.stop(); } catch (Exception ignored) {}
        try { p.release(); } catch (Exception ignored) {}
    }

    private void speakCurrentTitle() {
        if (current == null || speech == null || !speechReady) return;
        String title = current.title != null && !current.title.trim().isEmpty() ? current.title : "Alarm";
        try {
            for (int i = 0; i < 6; i++) {
                int queue = i == 0 ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD;
                int result = speech.speak(title, queue, null, "remmin-alarm-" + speechGeneration + "-" + i);
                if (result == TextToSpeech.ERROR) {
                    startPlayer();
                    return;
                }
                if (i < 5) speech.playSilence(1300, TextToSpeech.QUEUE_ADD, null);
            }
        } catch (Exception e) {
            startPlayer();
        }
    }

    private void stopSound() {
        releaseIntroPlayer();
        if (player != null) {
            try { player.stop(); } catch (Exception ignored) {}
            try { player.release(); } catch (Exception ignored) {}
            player = null;
        }
        if (speech != null) {
            try { speech.stop(); } catch (Exception ignored) {}
        }
    }

    private void releaseSound() {
        stopSound();
        speechGeneration++;
        speechStarting = false;
        speechReady = false;
        if (speech != null) {
            try { speech.shutdown(); } catch (Exception ignored) {}
            speech = null;
        }
    }

    /* ---- wake lock ---- */

    private void acquireWakeLock() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "remmin:alarmring");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire(10 * 60 * 1000L);
        } catch (Exception ignored) {}
    }

    private void releaseWakeLock() {
        if (wakeLock != null) {
            try { wakeLock.release(); } catch (Exception ignored) {}
            wakeLock = null;
        }
    }

    /* ---- notification channel and the alarm notification (shared with the fallback path) ---- */

    static void createChannel(Context ctx) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Alarms", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("Remmin alarms");
            Uri sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
            ch.setSound(sound, new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build());
            ch.enableVibration(true);
            ch.setVibrationPattern(new long[]{0, 500, 250, 500, 250, 800, 250});
            ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            ch.setBypassDnd(true); // takes effect once the user grants Do Not Disturb access
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
            NotificationChannel muted = new NotificationChannel(MUTED_CHANNEL_ID, "Alarms (muted)", NotificationManager.IMPORTANCE_HIGH);
            muted.setDescription("Remmin alarms without sound or vibration");
            muted.setSound(null, null);
            muted.enableVibration(false);
            muted.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            muted.setBypassDnd(true);
            muted.setShowBadge(false);
            nm.createNotificationChannel(muted);
        } catch (Exception ignored) {}
    }

    static Notification buildNotification(Context ctx, AlarmRow row) {
        createChannel(ctx);
        int base = (row.rc & 0x0fffffff) * 10;

        Intent full = new Intent(ctx, AlarmActivity.class);
        row.putExtras(full);
        full.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent fullPi = PendingIntent.getActivity(ctx, row.rc, full,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent stop = new Intent(ctx, AlarmService.class).setAction(ACTION_STOP);
        row.putExtras(stop);
        PendingIntent stopPi = PendingIntent.getService(ctx, base + 1, stop,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent open = new Intent(ctx, MainActivity.class)
            .setAction(RemminAlarmsPlugin.ACTION_OPEN)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        row.putExtras(open);
        open.setData(Uri.parse("remmin://alarm/open/" + Uri.encode(row.noteId) + "/" + row.dueTime));
        PendingIntent openPi = PendingIntent.getActivity(ctx, base + 3, open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        String time = android.text.format.DateFormat.getTimeFormat(ctx).format(new java.util.Date(row.dueTime));
        String channel = AlarmStore.mutedEnabled(ctx) ? MUTED_CHANNEL_ID : CHANNEL_ID;
        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, channel)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(row.title)
            .setContentText(time)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setTimeoutAfter(RING_MS)
            .setAutoCancel(false)
            .setContentIntent(openPi)
            .setFullScreenIntent(fullPi, true);
        if (row.snoozes < MAX_SNOOZES) {
            Intent sn = new Intent(ctx, AlarmService.class).setAction(ACTION_SNOOZE);
            row.putExtras(sn);
            PendingIntent snoozePi = PendingIntent.getService(ctx, base + 2, sn,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            b.addAction(0, "Snooze " + row.snoozeMin + " min", snoozePi);
        }
        b.addAction(0, "Stop", stopPi);
        return b.build();
    }

    static void postReminder(Context ctx, AlarmRow row) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            boolean muted = AlarmStore.mutedEnabled(ctx);
            String channelId = muted ? REMINDER_MUTED_CHANNEL_ID : REMINDER_CHANNEL_ID;
            NotificationChannel channel = new NotificationChannel(channelId, muted ? "Scheduled notes (muted)" : "Scheduled notes", NotificationManager.IMPORTANCE_DEFAULT);
            channel.setDescription("Reminders for scheduled notes");
            channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
            if (muted) channel.setSound(null, null);
            nm.createNotificationChannel(channel);
            Intent open = new Intent(ctx, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent openPi = PendingIntent.getActivity(ctx, row.rc, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            String time = android.text.format.DateFormat.getTimeFormat(ctx).format(new java.util.Date(row.dueTime));
            Notification notification = new NotificationCompat.Builder(ctx, channelId)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(row.title)
                .setContentText(time)
                .setCategory(NotificationCompat.CATEGORY_REMINDER)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setWhen(row.dueTime)
                .setAutoCancel(true)
                .setContentIntent(openPi)
                .build();
            nm.notify("remmin-reminder-" + row.noteId + "-" + row.dueTime, row.rc, notification);
            AlarmStore.addHandled(ctx, row.noteId, row.dueTime, row.title, "reminder");
            JSObject event = new JSObject();
            event.put("type", "reminder");
            event.put("noteId", row.noteId);
            event.put("dueTime", row.dueTime);
            RemminAlarmsPlugin.notifyEvent(event);
        } catch (Exception ignored) {}
    }

    /** Last resort when the foreground service cannot be started: still make noise and vibrate. */
    static void postFallbackNotification(Context ctx, AlarmRow row) {
        fallbackActive = true;
        fallbackRow = row;
        fallbackUntil = SystemClock.elapsedRealtime() + RING_MS;
        fallbackVibrator.stop();
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            nm.notify(NOTIFICATION_ID, buildNotification(ctx, row));
        } catch (Exception ignored) {}
        if (AlarmStore.vibrateEnabled(ctx) && !AlarmStore.mutedEnabled(ctx)) fallbackVibrator.start(ctx, RING_MS);
    }

    @Override
    public void onDestroy() {
        current = null;
        if (instance == this) instance = null;
        handler.removeCallbacks(timeout);
        handler.removeCallbacks(phaseFlip);
        releaseSound();
        alarmVibrator.stop();
        if (!fallbackActive) {
            fallbackRow = null;
            fallbackUntil = 0;
            fallbackVibrator.stop();
        }
        releaseWakeLock();
        restoreVolume();
        super.onDestroy();
    }
}
