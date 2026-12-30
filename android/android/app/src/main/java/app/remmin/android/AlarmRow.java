package app.remmin.android;

import android.content.Intent;
import org.json.JSONObject;

/** One ring the phone should make: an occurrence of a note's alarm, a snooze, or a test. */
public class AlarmRow {
    public int rc;          // PendingIntent request code (stable hash of noteId|at|kind)
    public String noteId;
    public String title;
    public long dueTime;    // the occurrence's ring time (what app.js matches its runtime on)
    public long at;         // when this ring sounds (== dueTime for occurrences, later for snoozes)
    public int snoozeMin;
    public int snoozes;     // snoozes already taken for this dueTime
    public String kind;     // "occurrence" | "snooze" | "test"
    public String sound;

    public AlarmRow(int rc, String noteId, String title, long dueTime, long at,
                    int snoozeMin, int snoozes, String kind) {
        this(rc, noteId, title, dueTime, at, snoozeMin, snoozes, kind, "");
    }

    public AlarmRow(int rc, String noteId, String title, long dueTime, long at,
                    int snoozeMin, int snoozes, String kind, String sound) {
        this.rc = rc;
        this.noteId = noteId != null ? noteId : "";
        this.title = title != null ? title : "Alarm";
        this.dueTime = dueTime;
        this.at = at;
        this.snoozeMin = snoozeMin;
        this.snoozes = snoozes;
        this.kind = kind != null ? kind : "occurrence";
        this.sound = sound != null ? sound : "";
    }

    public JSONObject toJson() {
        JSONObject o = new JSONObject();
        try {
            o.put("rc", rc);
            o.put("noteId", noteId);
            o.put("title", title);
            o.put("dueTime", dueTime);
            o.put("at", at);
            o.put("snoozeMin", snoozeMin);
            o.put("snoozes", snoozes);
            o.put("kind", kind);
            o.put("sound", sound);
        } catch (Exception ignored) {}
        return o;
    }

    public static AlarmRow fromJson(JSONObject o) {
        if (o == null) return null;
        try {
            return new AlarmRow(
                o.optInt("rc", 0),
                o.optString("noteId", ""),
                o.optString("title", "Alarm"),
                o.optLong("dueTime", 0),
                o.optLong("at", 0),
                o.optInt("snoozeMin", 10),
                o.optInt("snoozes", 0),
                o.optString("kind", "occurrence"),
                o.optString("sound", ""));
        } catch (Exception e) {
            return null;
        }
    }

    public void putExtras(Intent i) {
        i.putExtra("rc", rc);
        i.putExtra("noteId", noteId);
        i.putExtra("title", title);
        i.putExtra("dueTime", dueTime);
        i.putExtra("at", at);
        i.putExtra("snoozeMin", snoozeMin);
        i.putExtra("snoozes", snoozes);
        i.putExtra("kind", kind);
        i.putExtra("sound", sound);
    }

    public static AlarmRow fromIntent(Intent i) {
        if (i == null || !i.hasExtra("rc")) return null;
        String noteId = i.getStringExtra("noteId");
        String title = i.getStringExtra("title");
        String kind = i.getStringExtra("kind");
        return new AlarmRow(
            i.getIntExtra("rc", 0),
            noteId != null ? noteId : "",
            title != null ? title : "Alarm",
            i.getLongExtra("dueTime", 0),
            i.getLongExtra("at", 0),
            i.getIntExtra("snoozeMin", 10),
            i.getIntExtra("snoozes", 0),
            kind != null ? kind : "occurrence",
            i.getStringExtra("sound"));
    }
}
