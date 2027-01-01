package app.remmin.android;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/** Schedules the rings with AlarmManager: exact and wake-up, like a real alarm clock. */
public class AlarmScheduler {

    public static int requestCodeFor(String noteId, long at, String kind) {
        return (noteId + "|" + at + "|" + kind).hashCode() & 0x7fffffff;
    }

    private static PendingIntent ringIntent(Context ctx, AlarmRow row) {
        Intent i = new Intent(ctx, AlarmReceiver.class);
        i.setAction(AlarmService.ACTION_RING);
        i.putExtra("rc", row.rc);
        return PendingIntent.getBroadcast(ctx, row.rc, i,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    public static void schedule(Context ctx, AlarmRow row) {
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            PendingIntent pi = ringIntent(ctx, row);
            boolean exact = Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms();
            if ("reminder".equals(row.kind)) {
                if (exact) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, row.at, pi);
                else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, row.at, pi);
                return;
            }
            if (exact) {
                // setAlarmClock: exact, wakes the device even in doze, and shows the alarm
                // icon in the status bar like other alarm apps
                Intent show = new Intent(ctx, MainActivity.class);
                PendingIntent showPi = PendingIntent.getActivity(ctx, row.rc, show,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                am.setAlarmClock(new AlarmManager.AlarmClockInfo(row.at, showPi), pi);
            } else {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, row.at, pi);
            }
        } catch (SecurityException e) {
            // exact alarms not allowed: fall back to an inexact wake-up alarm
            try {
                AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, row.at, ringIntent(ctx, row));
            } catch (Exception ignored) {}
        } catch (Exception ignored) {}
    }

    public static void cancel(Context ctx, AlarmRow row) {
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            PendingIntent pi = ringIntent(ctx, row);
            am.cancel(pi);
            pi.cancel();
        } catch (Exception ignored) {}
    }

    /** After a reboot or a clock change: schedule everything that is still in the future. */
    public static void rescheduleAll(Context ctx) {
        long now = System.currentTimeMillis();
        for (AlarmRow r : AlarmStore.getRows(ctx)) {
            if (r.at > now) schedule(ctx, r);
            else AlarmStore.removeRow(ctx, r.rc);
        }
    }
}
