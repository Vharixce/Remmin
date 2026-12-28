package app.remmin.android;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(RemminAlarmsPlugin.class);
        registerPlugin(RemminMediaPlugin.class);
        registerPlugin(RemminLinksPlugin.class);
        super.onCreate(savedInstanceState);
        // alarms must sound even when the user has not touched the app yet (autoplay policy)
        try { getBridge().getWebView().getSettings().setMediaPlaybackRequiresUserGesture(false); } catch (Exception ignored) {}
        EdgeToEdge.enable(this);
    }

    @Override
    public void onResume() {
        super.onResume();
        // while Remmin is in front the app itself rings its alarms (checkAlarms in app.js)
        RemminAlarmsPlugin.setAppInForeground(true);
    }

    @Override
    public void onPause() {
        RemminAlarmsPlugin.setAppInForeground(false);
        super.onPause();
    }
}
