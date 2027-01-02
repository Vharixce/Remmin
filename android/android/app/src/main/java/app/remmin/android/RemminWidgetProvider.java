package app.remmin.android;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.text.format.DateUtils;
import android.widget.RemoteViews;
import org.json.JSONArray;

public class RemminWidgetProvider extends AppWidgetProvider {
    public static final String ACTION_REFRESH = "app.remmin.android.WIDGET_REFRESH";
    private static final String ACTION_TICK = "app.remmin.android.WIDGET_TICK";
    private static final String PREFS = "remmin_widget";
    private static final String KEY_ITEMS = "items";
    private static final String KEY_EMPTY = "emptyText";
    private static final String KEY_REFRESH = "refreshLabel";
    private static final String KEY_ADD = "addLabel";
    private static final int REQUEST_REFRESH = 7301;
    private static final int REQUEST_ADD = 7302;
    private static final int REQUEST_TICK = 7303;
    private static final int REQUEST_OPEN = 7304;
    private static final int REQUEST_LIST_OPEN = 7305;

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static synchronized void replaceItems(Context ctx, JSONArray items, String emptyText,
            String refreshLabel, String addLabel) {
        prefs(ctx).edit()
            .putString(KEY_ITEMS, items.toString())
            .putString(KEY_EMPTY, emptyText)
            .putString(KEY_REFRESH, refreshLabel)
            .putString(KEY_ADD, addLabel)
            .commit();
        updateAll(ctx);
    }

    public static synchronized JSONArray getItems(Context ctx) {
        try {
            return new JSONArray(prefs(ctx).getString(KEY_ITEMS, "[]"));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    public static synchronized String getEmptyText(Context ctx) {
        return prefs(ctx).getString(KEY_EMPTY, ctx.getString(R.string.widget_no_notes));
    }

    public static synchronized String getRefreshLabel(Context ctx) {
        return prefs(ctx).getString(KEY_REFRESH, ctx.getString(R.string.widget_refresh));
    }

    public static synchronized String getAddLabel(Context ctx) {
        return prefs(ctx).getString(KEY_ADD, ctx.getString(R.string.widget_add));
    }

    private static int[] widgetIds(Context ctx) {
        return AppWidgetManager.getInstance(ctx).getAppWidgetIds(
            new ComponentName(ctx, RemminWidgetProvider.class));
    }

    public static boolean hasWidgets(Context ctx) {
        return widgetIds(ctx).length > 0;
    }

    public static void updateAll(Context ctx) {
        AppWidgetManager manager = AppWidgetManager.getInstance(ctx);
        for (int id : widgetIds(ctx)) updateAppWidget(ctx, manager, id);
    }

    private static void updateAppWidget(Context ctx, AppWidgetManager manager, int id) {
        RemoteViews views = new RemoteViews(ctx.getPackageName(), R.layout.remmin_widget);
        int headerFlags = DateUtils.FORMAT_SHOW_TIME | DateUtils.FORMAT_SHOW_WEEKDAY
            | DateUtils.FORMAT_SHOW_DATE | DateUtils.FORMAT_ABBREV_MONTH;
        views.setTextViewText(R.id.widget_header,
            DateUtils.formatDateTime(ctx, System.currentTimeMillis(), headerFlags));
        views.setTextViewText(R.id.widget_empty, getEmptyText(ctx));
        views.setContentDescription(R.id.widget_refresh, getRefreshLabel(ctx));
        views.setContentDescription(R.id.widget_add, getAddLabel(ctx));
        views.setOnClickPendingIntent(R.id.widget_header, openPendingIntent(ctx));
        views.setOnClickPendingIntent(R.id.widget_refresh, refreshPendingIntent(ctx));
        views.setOnClickPendingIntent(R.id.widget_add, addPendingIntent(ctx));
        Intent adapter = new Intent(ctx, RemminWidgetService.class);
        adapter.putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id);
        adapter.setData(Uri.parse(adapter.toUri(Intent.URI_INTENT_SCHEME)));
        views.setRemoteAdapter(R.id.widget_list, adapter);
        views.setEmptyView(R.id.widget_list, R.id.widget_empty);
        views.setPendingIntentTemplate(R.id.widget_list, listOpenPendingIntent(ctx));
        manager.updateAppWidget(id, views);
        manager.notifyAppWidgetViewDataChanged(id, R.id.widget_list);
    }

    private static PendingIntent openPendingIntent(Context ctx) {
        Intent intent = new Intent(ctx, MainActivity.class);
        intent.setData(Uri.parse("remmin://widget/open"));
        return PendingIntent.getActivity(ctx, REQUEST_OPEN, intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static PendingIntent listOpenPendingIntent(Context ctx) {
        Intent intent = new Intent(ctx, MainActivity.class);
        intent.setAction(RemminWidgetPlugin.ACTION_OPEN);
        return PendingIntent.getActivity(ctx, REQUEST_LIST_OPEN, intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE);
    }

    private static PendingIntent addPendingIntent(Context ctx) {
        Intent intent = new Intent(ctx, MainActivity.class);
        intent.setAction(RemminWidgetPlugin.ACTION_NEW);
        intent.setData(Uri.parse("remmin://widget/new"));
        return PendingIntent.getActivity(ctx, REQUEST_ADD, intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static PendingIntent refreshPendingIntent(Context ctx) {
        Intent intent = new Intent(ctx, RemminWidgetProvider.class);
        intent.setAction(ACTION_REFRESH);
        intent.setData(Uri.parse("remmin://widget/refresh"));
        return PendingIntent.getBroadcast(ctx, REQUEST_REFRESH, intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static PendingIntent tickPendingIntent(Context ctx) {
        Intent intent = new Intent(ctx, RemminWidgetProvider.class);
        intent.setAction(ACTION_TICK);
        intent.setData(Uri.parse("remmin://widget/tick"));
        return PendingIntent.getBroadcast(ctx, REQUEST_TICK, intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    public static void scheduleRefresh(Context ctx) {
        AlarmManager manager = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (manager == null) return;
        PendingIntent intent = tickPendingIntent(ctx);
        manager.cancel(intent);
        if (!hasWidgets(ctx)) return;
        try {
            manager.set(AlarmManager.RTC, System.currentTimeMillis() + 60000L, intent);
        } catch (Exception ignored) {}
    }

    public static void cancelRefresh(Context ctx) {
        AlarmManager manager = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (manager != null) manager.cancel(tickPendingIntent(ctx));
    }

    @Override
    public void onUpdate(Context ctx, AppWidgetManager manager, int[] ids) {
        for (int id : ids) updateAppWidget(ctx, manager, id);
        scheduleRefresh(ctx);
    }

    @Override
    public void onEnabled(Context ctx) {
        scheduleRefresh(ctx);
    }

    @Override
    public void onDisabled(Context ctx) {
        cancelRefresh(ctx);
    }

    @Override
    public void onReceive(Context ctx, Intent intent) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_REFRESH.equals(action)) {
            if (!RemminWidgetPlugin.requestRefresh()) {
                try { openPendingIntent(ctx).send(); } catch (PendingIntent.CanceledException ignored) {}
            }
            updateAll(ctx);
            scheduleRefresh(ctx);
            return;
        }
        if (ACTION_TICK.equals(action)) {
            updateAll(ctx);
            scheduleRefresh(ctx);
            return;
        }
        super.onReceive(ctx, intent);
    }
}
