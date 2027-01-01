package app.remmin.android;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.PowerManager;
import androidx.core.content.ContextCompat;

/** Receives a scheduled ring from AlarmManager and starts the ringing service. */
public class AlarmReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context ctx, Intent intent) {
        int rc = intent != null ? intent.getIntExtra("rc", -1) : -1;
        if (rc < 0) return;
        AlarmRow row = AlarmStore.getRow(ctx, rc);
        if (row == null) return;
        if ("reminder".equals(row.kind)) {
            if (RemminAlarmsPlugin.isAppInForeground()) return;
            AlarmStore.removeRow(ctx, rc);
            AlarmService.postReminder(ctx, row);
            return;
        }

        // While Remmin is in front, the app itself rings the alarm (checkAlarms in app.js).
        if (RemminAlarmsPlugin.isAppInForeground() && !"test".equals(row.kind)) return;
        AlarmStore.removeRow(ctx, rc); // one-shot: consumed

        // Keep the CPU on until the service holds its own wake lock.
        PowerManager.WakeLock wl = null;
        try {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "remmin:alarmreceiver");
            wl.setReferenceCounted(false);
            wl.acquire(15000);
        } catch (Exception ignored) {}
        AlarmService.handoff = wl;

        Intent service = new Intent(ctx, AlarmService.class);
        service.setAction(AlarmService.ACTION_RING);
        row.putExtras(service);
        try {
            // exact alarms are exempt from the background foreground-service start restriction
            ContextCompat.startForegroundService(ctx, service);
        } catch (Exception e) {
            AlarmService.handoff = null;
            if (wl != null) {
                try { wl.release(); } catch (Exception ignored) {}
            }
            // last resort: a heads-up notification with sound and vibration
            AlarmService.postFallbackNotification(ctx, row);
        }
    }
}
