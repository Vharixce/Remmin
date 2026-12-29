package app.remmin.android;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;

/** Persists the scheduled rings and the alarms handled while the app was not in front. */
public class AlarmStore {
    private static final String PREFS = "remmin_alarms";
    private static final String KEY_RINGS = "rings";
    private static final String KEY_HANDLED = "handled";
    private static final String KEY_VIBRATE = "vibrate";

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** Whether alarms also vibrate (default on; the web app sends this preference in sync()). */
    public static synchronized boolean vibrateEnabled(Context ctx) {
        return prefs(ctx).getBoolean(KEY_VIBRATE, true);
    }

    public static synchronized void setVibrateEnabled(Context ctx, boolean on) {
        prefs(ctx).edit().putBoolean(KEY_VIBRATE, on).apply();
    }

    public static synchronized List<AlarmRow> getRows(Context ctx) {
        List<AlarmRow> out = new ArrayList<>();
        try {
            JSONArray arr = new JSONArray(prefs(ctx).getString(KEY_RINGS, "[]"));
            for (int i = 0; i < arr.length(); i++) {
                AlarmRow r = AlarmRow.fromJson(arr.optJSONObject(i));
                if (r != null) out.add(r);
            }
        } catch (Exception ignored) {}
        return out;
    }

    public static synchronized AlarmRow getRow(Context ctx, int rc) {
        for (AlarmRow r : getRows(ctx)) if (r.rc == rc) return r;
        return null;
    }

    private static void saveRows(Context ctx, List<AlarmRow> rows) {
        JSONArray arr = new JSONArray();
        for (AlarmRow r : rows) arr.put(r.toJson());
        prefs(ctx).edit().putString(KEY_RINGS, arr.toString()).commit();
    }

    public static synchronized void putRow(Context ctx, AlarmRow row) {
        List<AlarmRow> rows = getRows(ctx);
        boolean found = false;
        for (int i = 0; i < rows.size(); i++) {
            if (rows.get(i).rc == row.rc) { rows.set(i, row); found = true; break; }
        }
        if (!found) rows.add(row);
        saveRows(ctx, rows);
    }

    public static synchronized void removeRow(Context ctx, int rc) {
        List<AlarmRow> rows = getRows(ctx);
        List<AlarmRow> keep = new ArrayList<>();
        for (AlarmRow r : rows) if (r.rc != rc) keep.add(r);
        saveRows(ctx, keep);
    }

    public static synchronized void clearRows(Context ctx) {
        prefs(ctx).edit().putString(KEY_RINGS, "[]").commit();
    }

    public static synchronized void replaceRows(Context ctx, List<AlarmRow> rows) {
        saveRows(ctx, rows);
    }

    public static synchronized void addHandled(Context ctx, String noteId, long dueTime, String title) {
        try {
            JSONArray arr = new JSONArray(prefs(ctx).getString(KEY_HANDLED, "[]"));
            JSONObject o = new JSONObject();
            o.put("noteId", noteId);
            o.put("dueTime", dueTime);
            o.put("title", title);
            o.put("at", System.currentTimeMillis());
            arr.put(o);
            while (arr.length() > 50) arr.remove(0);
            prefs(ctx).edit().putString(KEY_HANDLED, arr.toString()).apply();
        } catch (Exception ignored) {}
    }

    /** Returns the handled list and clears it, so each entry is reported to the web app once. */
    public static synchronized JSONArray drainHandled(Context ctx) {
        String raw = prefs(ctx).getString(KEY_HANDLED, "[]");
        prefs(ctx).edit().putString(KEY_HANDLED, "[]").apply();
        try {
            return new JSONArray(raw);
        } catch (Exception e) {
            return new JSONArray();
        }
    }
}
