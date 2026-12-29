package app.remmin.android;

import android.content.Context;
import android.media.AudioAttributes;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.os.VibrationAttributes;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import java.util.HashMap;
import java.util.Map;

public class AlarmVibrator {
    private static final long MAX_VIBRATION_MS = 120000;
    private static final Object LOCK = new Object();
    private static final Map<AlarmVibrator, Long> DEADLINES = new HashMap<>();
    private static Vibrator vibrator;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable timeout = new Runnable() {
        @Override public void run() { stop(); }
    };

    private static Vibrator getVibrator(Context ctx) {
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                VibratorManager vm = (VibratorManager) ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                return vm != null ? vm.getDefaultVibrator() : null;
            }
            return (Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
        } catch (Exception e) {
            return null;
        }
    }

    public static boolean available(Context ctx) {
        try {
            Vibrator v = getVibrator(ctx);
            return v != null && v.hasVibrator();
        } catch (Exception e) {
            return false;
        }
    }

    private static VibrationEffect createEffect(long timeoutMs) {
        long[] cycle = {500, 250, 500, 250, 800, 250};
        int cycles = Math.max(1, (int) Math.ceil(timeoutMs / 2550.0));
        long[] pattern = new long[1 + cycles * cycle.length];
        for (int i = 0; i < cycles; i++) {
            for (int j = 0; j < cycle.length; j++) pattern[1 + i * cycle.length + j] = cycle[j];
        }
        return VibrationEffect.createWaveform(pattern, -1);
    }

    private static boolean vibrateLocked() {
        if (vibrator == null || DEADLINES.isEmpty()) return false;
        long now = SystemClock.uptimeMillis();
        long remaining = 0;
        for (long deadline : DEADLINES.values()) remaining = Math.max(remaining, deadline - now);
        if (remaining <= 0) return false;
        try {
            VibrationEffect effect = createEffect(remaining);
            if (Build.VERSION.SDK_INT >= 33) {
                vibrator.vibrate(effect, new VibrationAttributes.Builder()
                    .setUsage(VibrationAttributes.USAGE_ALARM).build());
            } else {
                vibrator.vibrate(effect, new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM).build());
            }
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private void stopLocked() {
        handler.removeCallbacks(timeout);
        if (DEADLINES.remove(this) == null) return;
        if (DEADLINES.isEmpty()) {
            if (vibrator != null) {
                try { vibrator.cancel(); } catch (Exception ignored) {}
                vibrator = null;
            }
        } else {
            vibrateLocked();
        }
    }

    public boolean start(Context ctx) {
        return start(ctx, MAX_VIBRATION_MS);
    }

    public boolean start(Context ctx, long timeoutMs) {
        long duration = Math.max(1000, timeoutMs);
        synchronized (LOCK) {
            stopLocked();
            if (vibrator == null) {
                vibrator = getVibrator(ctx);
                if (vibrator == null || !vibrator.hasVibrator()) {
                    vibrator = null;
                    return false;
                }
            }
            DEADLINES.put(this, SystemClock.uptimeMillis() + duration);
            if (!vibrateLocked()) {
                DEADLINES.remove(this);
                if (DEADLINES.isEmpty()) vibrator = null;
                return false;
            }
            handler.postDelayed(timeout, duration);
            return true;
        }
    }

    public void stop() {
        synchronized (LOCK) {
            stopLocked();
        }
    }
}
