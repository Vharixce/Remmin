package app.remmin.android;

import android.app.AlarmManager;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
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
@CapacitorPlugin(name = "RemminAlarms")
public class RemminAlarmsPlugin extends Plugin {
    private static volatile boolean appInForeground = false;
    private static RemminAlarmsPlugin instance;
    private final AlarmVibrator foregroundVibrator = new AlarmVibrator();

    public static void setAppInForeground(boolean value) { appInForeground = value; }
    public static boolean isAppInForeground() { return appInForeground; }

    @Override
    public void load() {
        instance = this;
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
        AlarmRow current = AlarmService.currentRow();
        if (current != null) ringing.put(current.noteId);
        ret.put("ringing", ringing);
        ret.put("status", statusObject(ctx));
        call.resolve(ret);
    }

    /** Schedules a test ring in 10 seconds, so the user can lock the phone and try. */
    @PluginMethod
    public void test(PluginCall call) {
        Context ctx = getContext();
        long at = System.currentTimeMillis() + 10000;
        AlarmRow row = new AlarmRow(AlarmScheduler.requestCodeFor("__test__", at, "test"),
            "__test__", "Test alarm", at, at, 5, 0, "test");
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
