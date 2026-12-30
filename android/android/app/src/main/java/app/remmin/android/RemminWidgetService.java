package app.remmin.android;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.net.Uri;
import android.text.format.DateUtils;
import android.widget.RemoteViews;
import android.widget.RemoteViewsService;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

public class RemminWidgetService extends RemoteViewsService {
    @Override
    public RemoteViewsFactory onGetViewFactory(Intent intent) {
        return new WidgetFactory(getApplicationContext());
    }

    static String formatDuration(int minutes) {
        if (minutes < 60) return minutes + " min";
        int hours = minutes / 60;
        int rest = minutes % 60;
        return rest == 0 ? hours + "h" : hours + "h" + rest;
    }

    private static int parseColor(String value, int fallback) {
        try {
            return Color.parseColor(value);
        } catch (Exception e) {
            return fallback;
        }
    }

    private static class WidgetFactory implements RemoteViewsService.RemoteViewsFactory {
        private static final long HORIZON_MS = 35L * 86400000L;
        private static final int MAX_ITEMS = 50;
        private final Context ctx;
        private final List<JSONObject> items = new ArrayList<>();
        private final Map<Integer, Bitmap> backgrounds = new HashMap<>();

        WidgetFactory(Context ctx) {
            this.ctx = ctx;
        }

        @Override
        public void onCreate() {}

        @Override
        public void onDataSetChanged() {
            items.clear();
            long now = System.currentTimeMillis();
            JSONArray array = RemminWidgetProvider.getItems(ctx);
            for (int i = 0; i < array.length(); i++) {
                JSONObject item = array.optJSONObject(i);
                if (item == null) continue;
                long at = item.optLong("at", 0L);
                int duration = Math.max(1, Math.min(1440, item.optInt("durationMin", 60)));
                boolean memo = item.optBoolean("memo", false);
                long end = at + (memo ? 0L : duration * 60000L);
                if (at <= 0L || end <= now || at - now > HORIZON_MS) continue;
                items.add(item);
            }
            Collections.sort(items, (a, b) -> Long.compare(a.optLong("at", 0L), b.optLong("at", 0L)));
            while (items.size() > MAX_ITEMS) items.remove(items.size() - 1);
        }

        @Override
        public void onDestroy() {
            items.clear();
            backgrounds.clear();
        }

        @Override
        public int getCount() {
            return items.size();
        }

        private Bitmap background(int color) {
            Bitmap cached = backgrounds.get(color);
            if (cached != null) return cached;
            Bitmap bitmap = Bitmap.createBitmap(180, 72, Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(bitmap);
            Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
            paint.setColor(color);
            canvas.drawRoundRect(new RectF(0, 0, 180, 72), 18, 18, paint);
            backgrounds.put(color, bitmap);
            return bitmap;
        }

        @Override
        public RemoteViews getViewAt(int position) {
            JSONObject item = items.get(position);
            long at = item.optLong("at", 0L);
            int duration = Math.max(1, Math.min(1440, item.optInt("durationMin", 60)));
            boolean memo = item.optBoolean("memo", false);
            String noteId = item.optString("noteId", "");
            RemoteViews views = new RemoteViews(ctx.getPackageName(), R.layout.remmin_widget_item);
            String time = DateUtils.formatDateTime(ctx, at, DateUtils.FORMAT_SHOW_TIME);
            views.setTextViewText(R.id.widget_item_time,
                time + (memo ? "" : " - " + formatDuration(duration)));
            int dateFlags = DateUtils.FORMAT_SHOW_DATE | DateUtils.FORMAT_SHOW_WEEKDAY
                | DateUtils.FORMAT_ABBREV_WEEKDAY | DateUtils.FORMAT_ABBREV_MONTH | DateUtils.FORMAT_NO_YEAR;
            views.setTextViewText(R.id.widget_item_date, DateUtils.formatDateTime(ctx, at, dateFlags));
            String title = item.optString("title", "").trim();
            String text = item.optString("text", "").trim();
            String display = title;
            if (text.length() > 0 && !text.equals(title)) {
                display = title.length() > 0 ? title + "\n" + text : text;
            }
            if (display.length() > 500) display = display.substring(0, 500);
            views.setTextViewText(R.id.widget_item_text, display);
            int color = parseColor(item.optString("color", "#3e3e3e"), 0xff3e3e3e);
            int textColor = parseColor(item.optString("textColor", "#ffffff"), 0xffffffff);
            views.setTextColor(R.id.widget_item_time, textColor);
            views.setTextColor(R.id.widget_item_date, textColor);
            views.setTextColor(R.id.widget_item_text, textColor);
            views.setImageViewBitmap(R.id.widget_item_background, background(color));
            Intent fill = new Intent(ctx, MainActivity.class);
            fill.setAction(RemminWidgetPlugin.ACTION_OPEN);
            fill.putExtra(RemminWidgetPlugin.EXTRA_NOTE_ID, noteId);
            fill.putExtra("at", at);
            fill.setData(Uri.parse("remmin://widget/note/" + Uri.encode(noteId) + "/" + at));
            int requestCode = (noteId + "|" + at).hashCode() & 0x7fffffff;
            PendingIntent open = PendingIntent.getActivity(ctx, requestCode, fill,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            views.setOnClickPendingIntent(R.id.widget_item_root, open);
            return views;
        }

        @Override
        public RemoteViews getLoadingView() {
            return null;
        }

        @Override
        public int getViewTypeCount() {
            return 1;
        }

        @Override
        public long getItemId(int position) {
            JSONObject item = items.get(position);
            return (item.optString("noteId", "") + "|" + item.optLong("at", 0L)).hashCode();
        }

        @Override
        public boolean hasStableIds() {
            return true;
        }
    }
}
