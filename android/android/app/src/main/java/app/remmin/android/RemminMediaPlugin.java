package app.remmin.android;

import android.content.Context;
import android.content.Intent;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Bridge between app.js and the media foreground service. The page reports what plays
 * (setState: "playing" / "paused" / "stopped", with title, duration and position); the
 * service keeps the sound going while the screen is off and shows a media notification
 * with play / pause / stop. Those buttons and the lock-screen controls come back to the
 * page as "mediaEvent".
 */
@CapacitorPlugin(name = "RemminMedia")
public class RemminMediaPlugin extends Plugin {
    private static RemminMediaPlugin instance;

    @Override
    public void load() {
        instance = this;
    }

    public static void notifyMediaEvent(String action) {
        notifyMediaEvent(action, -1L);
    }

    public static void notifyMediaEvent(String action, long positionMs) {
        RemminMediaPlugin plugin = instance;
        if (plugin == null) return;
        try {
            JSObject o = new JSObject();
            o.put("action", action);
            if (positionMs >= 0) o.put("positionMs", positionMs);
            plugin.notifyListeners("mediaEvent", o);
        } catch (Exception ignored) {}
    }

    @PluginMethod
    public void setState(PluginCall call) {
        Context ctx = getContext();
        String state = call.getString("state", "stopped");
        if ("stopped".equals(state) && !MediaService.isRunning()) { call.resolve(); return; }
        Intent intent = new Intent(ctx, MediaService.class);
        intent.setAction(MediaService.ACTION_STATE);
        intent.putExtra("state", state);
        intent.putExtra("title", call.getString("title", "Remmin"));
        Long durationMs = call.getLong("durationMs", 0L);
        Long positionMs = call.getLong("positionMs", 0L);
        intent.putExtra("durationMs", durationMs != null ? durationMs : 0L);
        intent.putExtra("positionMs", positionMs != null ? positionMs : 0L);
        intent.putExtra("canSkip", Boolean.TRUE.equals(call.getBoolean("canSkip")));
        try {
            if ("stopped".equals(state)) {
                ctx.startService(intent);
            } else {
                ContextCompat.startForegroundService(ctx, intent);
            }
        } catch (Exception e) {
            try { ContextCompat.startForegroundService(ctx, intent); } catch (Exception ignored) {}
        }
        call.resolve();
    }
}
