package app.remmin.android;

import android.Manifest;
import android.app.Activity;
import android.app.AlarmManager;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * Bridge between app.js and the native alarm schedule. The web app projects its alarm state
 * (upcoming occurrence rings + open snoozes) into sync(); the phone rings them while Remmin
 * is not in front. getState() hands back what the phone handled meanwhile, so the app does
 * not ring the same alarm twice.
 */
@CapacitorPlugin(name = "RemminAlarms", permissions = {
    @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications")
})
public class RemminAlarmsPlugin extends Plugin {
    private static volatile boolean appInForeground = false;
    private static RemminAlarmsPlugin instance;
    private final AlarmVibrator foregroundVibrator = new AlarmVibrator();
    private MediaPlayer soundPlayer;
    private static final long MAX_SOUND_BYTES = 25L * 1024 * 1024;
    public static final String ACTION_OPEN = "app.remmin.android.ALARM_OPEN";
    private static final Object OPEN_LOCK = new Object();
    private static AlarmRow pendingOpen;

    public static void setAppInForeground(boolean value) { appInForeground = value; }
    public static boolean isAppInForeground() { return appInForeground; }

    @Override
    public void load() {
        instance = this;
    }

    public static void handleIntent(Intent intent) {
        if (intent == null || !ACTION_OPEN.equals(intent.getAction())) return;
        AlarmRow row = AlarmRow.fromIntent(intent);
        intent.setAction(null);
        if (row == null) return;
        synchronized (OPEN_LOCK) { pendingOpen = row; }
        JSObject event = ringEvent(row);
        event.put("type", "open");
        notifyEvent(event);
    }

    public static void notifyEvent(JSObject event) {
        RemminAlarmsPlugin plugin = instance;
        if (plugin != null) {
            try { plugin.notifyListeners("alarmEvent", event); } catch (Exception ignored) {}
        }
    }

    static JSObject ringEvent(AlarmRow row) {
        JSObject o = new JSObject();
        o.put("type", "ring");
        o.put("noteId", row.noteId);
        o.put("title", row.title);
        o.put("dueTime", row.dueTime);
        return o;
    }

    static JSObject endEvent(AlarmRow row, String action, long snoozeAt) {
        JSObject o = new JSObject();
        o.put("type", "end");
        o.put("action", action);
        o.put("noteId", row.noteId);
        o.put("title", row.title);
        o.put("dueTime", row.dueTime);
        boolean snoozed = "snoozed".equals(action) || "auto-snooze".equals(action);
        o.put("nextAt", snoozeAt);
        o.put("snoozes", row.snoozes + (snoozed ? 1 : 0));
        return o;
    }

    /** Replaces the whole phone schedule with the rings the web app sends. */
    @PluginMethod
    public synchronized void sync(PluginCall call) {
        Context ctx = getContext();
        Boolean vibrate = call.getBoolean("vibrate");
        AlarmStore.setVibrateEnabled(ctx, vibrate == null || vibrate); // default on
        boolean muted = Boolean.TRUE.equals(call.getBoolean("muted"));
        if (AlarmStore.mutedEnabled(ctx) != muted) {
            AlarmStore.setMutedEnabled(ctx, muted);
            try {
                ctx.startService(new Intent(ctx, AlarmService.class).setAction(AlarmService.ACTION_MUTE));
            } catch (Exception ignored) {}
        }
        List<AlarmRow> rows = new ArrayList<>();
        Set<Integer> used = new HashSet<>();
        JSArray rings = call.getArray("rings");
        if (rings != null) {
            long now = System.currentTimeMillis();
            for (int i = 0; i < rings.length(); i++) {
                try {
                    AlarmRow row = AlarmRow.fromJson(rings.getJSONObject(i));
                    if (row == null || row.at <= now) continue;
                    if (row.rc == 0) row.rc = AlarmScheduler.requestCodeFor(row.noteId, row.at, row.kind);
                    while (used.contains(row.rc)) row.rc = (row.rc + 1) & 0x7fffffff;
                    used.add(row.rc);
                    rows.add(row);
                } catch (Exception ignored) {}
            }
        }
        for (AlarmRow r : AlarmStore.getRows(ctx)) AlarmScheduler.cancel(ctx, r);
        AlarmStore.replaceRows(ctx, rows);
        for (AlarmRow row : rows) AlarmScheduler.schedule(ctx, row);
        JSObject ret = new JSObject();
        ret.put("scheduled", rows.size());
        call.resolve(ret);
    }

    /** What the phone handled while the app was away, what is still pending, and permission status. */
    @PluginMethod
    public void getState(PluginCall call) {
        Context ctx = getContext();
        JSObject ret = new JSObject();
        ret.put("handled", AlarmStore.drainHandled(ctx));
        JSArray snoozes = new JSArray();
        JSArray due = new JSArray();
        long now = System.currentTimeMillis();
        for (AlarmRow r : AlarmStore.getRows(ctx)) {
            if ("snooze".equals(r.kind)) snoozes.put(r.toJson());
            if (r.at <= now) due.put(r.toJson());
        }
        ret.put("snoozes", snoozes);
        ret.put("due", due);
        JSArray ringing = new JSArray();
        AlarmRow current = AlarmService.ringingRow();
        if (current != null) ringing.put(current.toJson());
        ret.put("ringing", ringing);
        ret.put("status", statusObject(ctx));
        call.resolve(ret);
    }

    @PluginMethod
    public void consumeOpen(PluginCall call) {
        getBridge().executeOnMainThread(() -> {
            AlarmRow row;
            synchronized (OPEN_LOCK) {
                row = pendingOpen;
                pendingOpen = null;
            }
            row = AlarmService.activeRow(row);
            JSObject ret = new JSObject();
            if (row != null) ret.put("alarm", row.toJson());
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void commitOpen(PluginCall call) {
        String noteId = call.getString("noteId", "");
        Long value = call.getLong("dueTime", 0L);
        long dueTime = value != null ? value : 0L;
        getBridge().executeOnMainThread(() -> {
            AlarmRow row = AlarmService.commitOpen(getContext(), noteId, dueTime);
            JSObject ret = new JSObject();
            if (row != null) ret.put("alarm", row.toJson());
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void remind(PluginCall call) {
        String noteId = call.getString("noteId", "");
        String title = call.getString("title", "Scheduled note");
        Long value = call.getLong("dueTime", 0L);
        long dueTime = value != null ? value : 0L;
        AlarmRow row = new AlarmRow(AlarmScheduler.requestCodeFor(noteId, dueTime, "reminder"),
            noteId, title, dueTime, dueTime, 0, 0, "reminder", "");
        AlarmService.postReminder(getContext(), row);
        call.resolve();
    }

    @PluginMethod
    public void dismiss(PluginCall call) {
        String noteId = call.getString("noteId", "");
        long dueTime = call.getLong("dueTime", 0L);
        Intent intent = new Intent(getContext(), AlarmService.class)
            .setAction(AlarmService.ACTION_DISMISS)
            .putExtra("noteId", noteId)
            .putExtra("dueTime", dueTime);
        try {
            getContext().startService(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not dismiss the alarm");
        }
    }

    @PluginMethod
    public synchronized void putSound(PluginCall call) {
        Context ctx = getContext();
        String id = call.getString("id", "");
        File target = AlarmStore.soundFile(ctx, id);
        if (target == null) {
            call.reject("Invalid sound id");
            return;
        }
        boolean append = Boolean.TRUE.equals(call.getBoolean("append"));
        boolean complete = Boolean.TRUE.equals(call.getBoolean("complete"));
        File part = new File(target.getPath() + ".part");
        try {
            File parent = target.getParentFile();
            if (parent != null && !parent.exists() && !parent.mkdirs()) throw new Exception("Could not create the sound directory");
            byte[] bytes = Base64.decode(call.getString("data", ""), Base64.DEFAULT);
            long already = append ? part.length() : 0;
            if (already + bytes.length > MAX_SOUND_BYTES) throw new Exception("The alarm sound is too large");
            try (OutputStream out = new FileOutputStream(part, append)) {
                out.write(bytes);
            }
            if (complete) {
                if (target.exists() && !target.delete()) throw new Exception("Could not replace the alarm sound");
                if (!part.renameTo(target)) throw new Exception("Could not finish the alarm sound");
            }
            JSObject ret = new JSObject();
            ret.put("id", id);
            ret.put("complete", complete);
            call.resolve(ret);
        } catch (Exception e) {
            if (!append) {
                try { part.delete(); } catch (Exception ignored) {}
            }
            call.reject("Could not store the alarm sound");
        }
    }

    private boolean copySystemSound(Context ctx, Uri uri) {
        File target = AlarmStore.soundFile(ctx, AlarmStore.systemSoundId(uri.toString()));
        if (target == null) return false;
        File part = new File(target.getPath() + ".part");
        try {
            File parent = target.getParentFile();
            if (parent != null && !parent.exists() && !parent.mkdirs()) throw new Exception("Could not create the sound directory");
            long total = 0;
            try (InputStream in = ctx.getContentResolver().openInputStream(uri);
                 OutputStream out = new FileOutputStream(part, false)) {
                if (in == null) throw new Exception("Could not open the alarm sound");
                byte[] buffer = new byte[8192];
                int count;
                while ((count = in.read(buffer)) != -1) {
                    total += count;
                    if (total > MAX_SOUND_BYTES) throw new Exception("The alarm sound is too large");
                    out.write(buffer, 0, count);
                }
            }
            if (total == 0) throw new Exception("The alarm sound is empty");
            if (target.exists() && !target.delete()) throw new Exception("Could not replace the alarm sound");
            if (!part.renameTo(target)) throw new Exception("Could not finish the alarm sound");
            return true;
        } catch (Exception e) {
            try { part.delete(); } catch (Exception ignored) {}
            return false;
        }
    }

    @PluginMethod
    public void pickSystemSound(PluginCall call) {
        Intent intent = new Intent(RingtoneManager.ACTION_RINGTONE_PICKER);
        intent.putExtra(RingtoneManager.EXTRA_RINGTONE_TYPE, RingtoneManager.TYPE_ALARM);
        intent.putExtra(RingtoneManager.EXTRA_RINGTONE_SHOW_DEFAULT, true);
        intent.putExtra(RingtoneManager.EXTRA_RINGTONE_SHOW_SILENT, false);
        intent.putExtra(RingtoneManager.EXTRA_RINGTONE_DEFAULT_URI, RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM));
        String current = call.getString("current", "");
        if (current.startsWith("android:")) {
            String value = current.substring(8);
            if (value.length() > 0 && !"default".equals(value)) {
                intent.putExtra(RingtoneManager.EXTRA_RINGTONE_EXISTING_URI, Uri.parse(value));
            }
        }
        startActivityForResult(call, intent, "systemSoundPicked");
    }

    @ActivityCallback
    public void systemSoundPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK) {
            JSObject ret = new JSObject();
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }
        try {
            Intent data = result.getData();
            Uri uri = data != null ? data.getParcelableExtra(RingtoneManager.EXTRA_RINGTONE_PICKED_URI) : null;
            boolean useDefault = uri == null || uri.equals(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM));
            String name = "Android alarm sound";
            if (uri != null) {
                try {
                    Ringtone ringtone = RingtoneManager.getRingtone(getContext(), uri);
                    if (ringtone != null && ringtone.getTitle(getContext()) != null) name = ringtone.getTitle(getContext());
                } catch (Exception ignored) {}
            }
            if (!useDefault && !copySystemSound(getContext(), uri)) throw new Exception("Could not copy the alarm sound");
            JSObject ret = new JSObject();
            ret.put("uri", uri != null ? uri.toString() : "");
            ret.put("sound", useDefault ? "android:default" : "android:" + uri.toString());
            ret.put("name", name);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Could not use the Android sound");
        }
    }

    @PluginMethod
    public synchronized void playSound(PluginCall call) {
        stopSoundPlayer();
        Uri uri = AlarmStore.soundUri(getContext(), call.getString("sound", ""));
        if (uri == null) {
            call.reject("No alarm sound is available");
            return;
        }
        try {
            MediaPlayer player = new MediaPlayer();
            soundPlayer = player;
            player.setDataSource(getContext(), uri);
            player.setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ALARM)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build());
            player.setLooping(Boolean.TRUE.equals(call.getBoolean("loop")));
            player.setOnCompletionListener(mp -> {
                synchronized (RemminAlarmsPlugin.this) {
                    if (soundPlayer == mp) soundPlayer = null;
                }
                try { mp.release(); } catch (Exception ignored) {}
                notifySoundEvent("end");
            });
            player.setOnErrorListener((mp, what, extra) -> {
                synchronized (RemminAlarmsPlugin.this) {
                    if (soundPlayer == mp) soundPlayer = null;
                }
                try { mp.release(); } catch (Exception ignored) {}
                notifySoundEvent("error");
                return true;
            });
            player.prepare();
            player.start();
            call.resolve();
        } catch (Exception e) {
            stopSoundPlayer();
            call.reject("Could not play the alarm sound");
        }
    }

    @PluginMethod
    public synchronized void stopSound(PluginCall call) {
        stopSoundPlayer();
        call.resolve();
    }

    private void stopSoundPlayer() {
        MediaPlayer player = soundPlayer;
        soundPlayer = null;
        if (player != null) {
            try { player.stop(); } catch (Exception ignored) {}
            try { player.release(); } catch (Exception ignored) {}
        }
    }

    private void notifySoundEvent(String action) {
        try {
            JSObject event = new JSObject();
            event.put("action", action);
            notifyListeners("soundEvent", event);
        } catch (Exception ignored) {}
    }

    /** Schedules a test ring in 10 seconds, so the user can lock the phone and try. */
    @PluginMethod
    public void test(PluginCall call) {
        Context ctx = getContext();
        long at = System.currentTimeMillis() + 10000;
        AlarmRow row = new AlarmRow(AlarmScheduler.requestCodeFor("__test__", at, "test"),
            "__test__", "Test alarm", at, at, 5, 0, "test", call.getString("sound", ""));
        AlarmStore.putRow(ctx, row);
        AlarmScheduler.schedule(ctx, row);
        JSObject ret = new JSObject();
        ret.put("at", at);
        call.resolve(ret);
    }

    @PluginMethod
    public void setVibration(PluginCall call) {
        Boolean on = call.getBoolean("on");
        if (on == null) {
            call.reject("on required");
            return;
        }
        boolean started = false;
        if (on) started = foregroundVibrator.start(getContext());
        else foregroundVibrator.stop();
        JSObject ret = new JSObject();
        ret.put("started", started);
        call.resolve(ret);
    }

    /** Opens the Android settings screen for one permission kind. */
    @PluginMethod
    public void openSettings(PluginCall call) {
        Context ctx = getContext();
        String kind = call.getString("kind", "");
        String pkg = ctx.getPackageName();
        Intent intent = null;
        if ("exact".equals(kind) && Build.VERSION.SDK_INT >= 31) {
            intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:" + pkg));
        } else if ("notifications".equals(kind)) {
            intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
            intent.putExtra(Settings.EXTRA_APP_PACKAGE, pkg);
        } else if ("fullscreen".equals(kind) && Build.VERSION.SDK_INT >= 34) {
            intent = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:" + pkg));
        } else if ("dnd".equals(kind)) {
            intent = new Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS);
        } else if ("battery".equals(kind)) {
            intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + pkg));
        }
        if (intent == null) {
            intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + pkg));
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            ctx.startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            try {
                ctx.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + pkg)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                call.resolve();
            } catch (Exception e2) {
                call.reject("Could not open the settings screen");
            }
        }
    }

    private JSObject statusObject(Context ctx) {
        JSObject s = new JSObject();
        s.put("scheduleBridge", true);
        s.put("vibrationBridge", true);
        s.put("vibrator", AlarmVibrator.available(ctx));
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            s.put("exact", Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms());
        } catch (Exception e) {
            s.put("exact", false);
        }
        try {
            s.put("notifications", NotificationManagerCompat.from(ctx).areNotificationsEnabled());
        } catch (Exception e) {
            s.put("notifications", false);
        }
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            s.put("fullScreen", Build.VERSION.SDK_INT < 34 || nm.canUseFullScreenIntent());
            s.put("dnd", Build.VERSION.SDK_INT < 23 || nm.isNotificationPolicyAccessGranted());
        } catch (Exception e) {
            s.put("fullScreen", false);
            s.put("dnd", false);
        }
        try {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            s.put("battery", Build.VERSION.SDK_INT < 23 || pm.isIgnoringBatteryOptimizations(ctx.getPackageName()));
        } catch (Exception e) {
            s.put("battery", false);
        }
        return s;
    }
}
