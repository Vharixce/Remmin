package app.remmin.android;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.Date;

/** Full-screen alarm over the lock screen: time, title, Stop and Snooze. */
public class AlarmActivity extends Activity {
    private static AlarmActivity current;
    private AlarmRow row;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        current = this;
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        row = AlarmRow.fromIntent(getIntent());
        buildUi();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        AlarmRow r = AlarmRow.fromIntent(intent);
        if (r != null) {
            row = r;
            buildUi();
        }
    }

    private void buildUi() {
        float density = getResources().getDisplayMetrics().density;
        int pad = (int) (24 * density);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER);
        root.setBackgroundColor(Color.rgb(16, 20, 24));
        root.setPadding(pad, pad, pad, pad);

        String time = row != null
            ? android.text.format.DateFormat.getTimeFormat(this).format(new Date(row.dueTime))
            : "";
        TextView timeView = new TextView(this);
        timeView.setText(time);
        timeView.setTextColor(Color.WHITE);
        timeView.setTextSize(48);
        timeView.setGravity(Gravity.CENTER);
        root.addView(timeView);

        TextView titleView = new TextView(this);
        titleView.setText(row != null ? row.title : "Alarm");
        titleView.setTextColor(Color.rgb(230, 230, 230));
        titleView.setTextSize(24);
        titleView.setGravity(Gravity.CENTER);
        titleView.setPadding(0, pad, 0, pad * 2);
        root.addView(titleView);

        LinearLayout buttons = new LinearLayout(this);
        buttons.setOrientation(LinearLayout.HORIZONTAL);
        buttons.setGravity(Gravity.CENTER);

        if (row != null && row.snoozes < 5) {
            Button snooze = new Button(this);
            snooze.setText("Snooze " + row.snoozeMin + " min");
            snooze.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) { act(AlarmService.ACTION_SNOOZE); }
            });
            buttons.addView(snooze);
        }
        Button stop = new Button(this);
        stop.setText("Stop");
        stop.setTextColor(Color.rgb(24, 169, 87));
        stop.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { act(AlarmService.ACTION_STOP); }
        });
        buttons.addView(stop);
        root.addView(buttons);

        setContentView(root);
    }

    static void dismissCurrent() {
        AlarmActivity activity = current;
        if (activity != null) activity.runOnUiThread(() -> activity.finish());
    }

    @Override
    protected void onDestroy() {
        if (current == this) current = null;
        super.onDestroy();
    }

    private void act(String action) {
        try {
            Intent i = new Intent(this, AlarmService.class);
            i.setAction(action);
            if (row != null) row.putExtras(i);
            startService(i);
        } catch (Exception ignored) {}
        finish();
    }
}
