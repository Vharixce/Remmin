package app.remmin.android;

import android.content.Intent;
import android.net.Uri;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Opens a URL in the system browser. The APK has no browser plugin installed and
 * window.open(url, "_system") is unreliable inside the Capacitor WebView, so the in-app
 * updater uses this bridge to hand the full-APK download to Android (which shows its own
 * install confirmation).
 */
@CapacitorPlugin(name = "RemminLinks")
public class RemminLinksPlugin extends Plugin {

    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("url required");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("could not open url: " + e.getMessage());
        }
    }
}
