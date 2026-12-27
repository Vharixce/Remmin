package app.remmin.android;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(RemminAlarmsPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }

    @Override
    protected void onResume() {
        super.onResume();
        // while Remmin is in front the app itself rings its alarms (checkAlarms in app.js)
        RemminAlarmsPlugin.setAppInForeground(true);
    }

    @Override
    protected void onPause() {
        RemminAlarmsPlugin.setAppInForeground(false);
        super.onPause();
    }
}
