package app.remmin.android;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** After a reboot, package replacement or clock change: put every pending ring and the widget clock back. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context ctx, Intent intent) {
        String action = intent != null ? intent.getAction() : null;
        if (action == null) return;
        switch (action) {
            case Intent.ACTION_BOOT_COMPLETED:
            case Intent.ACTION_MY_PACKAGE_REPLACED:
            case Intent.ACTION_TIME_CHANGED:
            case Intent.ACTION_TIMEZONE_CHANGED:
                AlarmScheduler.rescheduleAll(ctx);
                RemminWidgetProvider.updateAll(ctx);
                RemminWidgetProvider.scheduleRefresh(ctx);
                RemminWidgetPlugin.requestRefresh();
                break;
            default:
                break;
        }
    }
}
