package app.remmin.android;

import android.content.Intent;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONArray;

@CapacitorPlugin(name = "RemminWidget")
public class RemminWidgetPlugin extends Plugin {
    public static final String ACTION_OPEN = "app.remmin.android.WIDGET_OPEN";
    public static final String ACTION_NEW = "app.remmin.android.WIDGET_NEW";
    public static final String EXTRA_NOTE_ID = "noteId";
    private static final Object ACTION_LOCK = new Object();
    private static volatile RemminWidgetPlugin instance;
    private static String pendingAction = "";
    private static String pendingNoteId = "";

    @Override
    public void load() {
        instance = this;
    }

    public static void handleIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!ACTION_OPEN.equals(action) && !ACTION_NEW.equals(action)) return;
        synchronized (ACTION_LOCK) {
            pendingAction = ACTION_NEW.equals(action) ? "new" : "open";
            String noteId = intent.getStringExtra(EXTRA_NOTE_ID);
            pendingNoteId = noteId != null ? noteId : "";
        }
    }

    @PluginMethod
    public void sync(PluginCall call) {
        JSArray items = call.getArray("items");
        if (items == null) { call.reject("items required"); return; }
        try {
            JSONArray array = new JSONArray(items.toString());
            RemminWidgetProvider.replaceItems(getContext(), array,
                call.getString("emptyText", "No notes today"),
                call.getString("refreshLabel", "Refresh"),
                call.getString("addLabel", "New note"));
            JSObject ret = new JSObject();
            ret.put("items", array.length());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Invalid widget items");
        }
    }

    @PluginMethod
    public void consumeAction(PluginCall call) {
        JSObject ret = new JSObject();
        synchronized (ACTION_LOCK) {
            ret.put("action", pendingAction);
            ret.put("noteId", pendingNoteId);
            pendingAction = "";
            pendingNoteId = "";
        }
        call.resolve(ret);
    }

    public static boolean requestRefresh() {
        RemminWidgetPlugin plugin = instance;
        if (plugin == null) return false;
        try {
            JSObject event = new JSObject();
            event.put("action", "refresh");
            plugin.notifyListeners("widgetEvent", event);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }
}
