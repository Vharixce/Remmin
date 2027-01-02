package app.remmin.android;

import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "RemminUpdate")
public class RemminUpdatePlugin extends Plugin {
    private static final long MAX_APK_BYTES = 128L * 1024L * 1024L;
    private static final AtomicBoolean DOWNLOAD_ACTIVE = new AtomicBoolean(false);
    private static final char[] HEX = "0123456789abcdef".toCharArray();
    private static RemminUpdatePlugin instance;

    @Override
    public void load() {
        instance = this;
    }

    public static void notifyAppResume() {
        RemminUpdatePlugin plugin = instance;
        if (plugin == null) return;
        try {
            JSObject event = new JSObject();
            event.put("status", "resume");
            plugin.notifyListeners("updateEvent", event);
        } catch (Exception ignored) {}
    }

    @PluginMethod
    public void getInstallStatus(PluginCall call) {
        String version = call.getString("version");
        String expectedSha256 = call.getString("sha256");
        if (!validVersion(version) || !validSha256(expectedSha256)) {
            call.reject("Invalid update status request", "INVALID_REQUEST");
            return;
        }
        Thread worker = new Thread(() -> {
            try {
                File apk = apkFile(version);
                boolean ready = apk.isFile() && matchesSha256(apk, expectedSha256);
                if (apk.exists() && !ready) apk.delete();
                JSObject result = new JSObject();
                result.put("ready", ready);
                result.put("canInstall", canInstall());
                call.resolve(result);
            } catch (Exception ex) {
                call.reject("Update status check failed", "STATUS_FAILED", ex);
            }
        }, "remmin-apk-status");
        worker.start();
    }

    @PluginMethod
    public void openInstallSettings(PluginCall call) {
        getBridge().executeOnMainThread(() -> {
            JSObject result = new JSObject();
            try {
                Intent intent = new Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.fromParts("package", getContext().getPackageName(), null)
                );
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(intent);
                result.put("opened", true);
            } catch (ActivityNotFoundException ex) {
                try {
                    Intent fallback = new Intent(Settings.ACTION_SETTINGS);
                    fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(fallback);
                    result.put("opened", true);
                } catch (Exception fallbackError) {
                    call.reject("Could not open Android settings", "SETTINGS_FAILED", fallbackError);
                    return;
                }
            } catch (Exception ex) {
                call.reject("Could not open Android settings", "SETTINGS_FAILED", ex);
                return;
            }
            call.resolve(result);
        });
    }

    @PluginMethod
    public void downloadApk(PluginCall call) {
        String version = call.getString("version");
        String url = call.getString("url");
        String expectedSha256 = call.getString("sha256");
        if (!validVersion(version) || !validSha256(expectedSha256) || url == null) {
            call.reject("Invalid update download request", "INVALID_REQUEST");
            return;
        }
        if (!DOWNLOAD_ACTIVE.compareAndSet(false, true)) {
            call.reject("An update download is already running", "DOWNLOAD_ACTIVE");
            return;
        }
        Thread worker = new Thread(() -> {
            try {
                File apk = apkFile(version);
                if (!apk.isFile() || !matchesSha256(apk, expectedSha256)) {
                    downloadFile(version, url, expectedSha256);
                }
                JSObject result = new JSObject();
                result.put("version", version);
                result.put("ready", true);
                result.put("canInstall", canInstall());
                call.resolve(result);
            } catch (Exception ex) {
                call.reject("Update download failed", "DOWNLOAD_FAILED", ex);
            } finally {
                DOWNLOAD_ACTIVE.set(false);
            }
        }, "remmin-apk-download");
        worker.start();
    }

    @PluginMethod
    public void installApk(PluginCall call) {
        String version = call.getString("version");
        String expectedSha256 = call.getString("sha256");
        if (!validVersion(version) || !validSha256(expectedSha256)) {
            call.reject("Invalid update install request", "INVALID_REQUEST");
            return;
        }
        if (!canInstall()) {
            JSObject result = new JSObject();
            result.put("needsPermission", true);
            call.resolve(result);
            return;
        }
        Thread worker = new Thread(() -> {
            try {
                File apk = apkFile(version);
                JSObject result = new JSObject();
                if (!apk.isFile() || !matchesSha256(apk, expectedSha256)) {
                    if (apk.exists()) apk.delete();
                    result.put("ready", false);
                    call.resolve(result);
                    return;
                }
                getBridge().executeOnMainThread(() -> {
                    try {
                        Uri uri = FileProvider.getUriForFile(
                            getContext(),
                            getContext().getPackageName() + ".fileprovider",
                            apk
                        );
                        Intent intent = new Intent(Intent.ACTION_VIEW);
                        intent.setDataAndType(uri, "application/vnd.android.package-archive");
                        intent.setClipData(ClipData.newRawUri("Remmin update", uri));
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        getContext().startActivity(intent);
                        result.put("installing", true);
                        call.resolve(result);
                    } catch (Exception ex) {
                        call.reject("Could not open the Android installer", "INSTALL_FAILED", ex);
                    }
                });
            } catch (Exception ex) {
                call.reject("Update verification failed", "INSTALL_FAILED", ex);
            }
        }, "remmin-apk-install");
        worker.start();
    }

    private void downloadFile(String version, String url, String expectedSha256) throws Exception {
        File apk = apkFile(version);
        File part = new File(apk.getPath() + ".part");
        if (part.exists() && !part.delete()) throw new IOException("Could not remove the partial download");
        if (apk.exists() && !apk.delete()) throw new IOException("Could not replace the old download");
        HttpURLConnection connection = openConnection(new URL(url));
        boolean complete = false;
        try {
            long total = connection.getContentLengthLong();
            if (total > MAX_APK_BYTES) throw new IOException("Update is too large");
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long downloaded = 0;
            long lastReported = 0;
            try (InputStream input = connection.getInputStream();
                 OutputStream output = new FileOutputStream(part)) {
                byte[] buffer = new byte[16384];
                int read;
                while ((read = input.read(buffer)) != -1) {
                    downloaded += read;
                    if (downloaded > MAX_APK_BYTES) throw new IOException("Update is too large");
                    output.write(buffer, 0, read);
                    digest.update(buffer, 0, read);
                    if (downloaded - lastReported >= 262144L || downloaded == total) {
                        emitProgress(version, downloaded, total);
                        lastReported = downloaded;
                    }
                }
            }
            if (downloaded == 0) throw new IOException("Empty update download");
            emitProgress(version, downloaded, total > 0 ? total : downloaded);
            if (!toHex(digest.digest()).equalsIgnoreCase(expectedSha256)) {
                throw new IOException("Update checksum mismatch");
            }
            if (!part.renameTo(apk)) throw new IOException("Could not finish the update download");
            complete = true;
        } finally {
            connection.disconnect();
            if (!complete && part.exists()) part.delete();
        }
    }

    private HttpURLConnection openConnection(URL initialUrl) throws IOException {
        URL current = initialUrl;
        for (int redirects = 0; redirects <= 5; redirects++) {
            if (!allowedUrl(current)) throw new IOException("Untrusted update URL");
            HttpURLConnection connection = (HttpURLConnection) current.openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(30000);
            connection.setRequestProperty("User-Agent", "Remmin-Android-Updater");
            int status = connection.getResponseCode();
            if (status >= 300 && status < 400) {
                String location = connection.getHeaderField("Location");
                connection.disconnect();
                if (location == null) throw new IOException("Redirect without a location");
                current = new URL(current, location);
                continue;
            }
            if (status != HttpURLConnection.HTTP_OK) {
                connection.disconnect();
                throw new IOException("Update server returned HTTP " + status);
            }
            return connection;
        }
        throw new IOException("Too many update redirects");
    }

    private static boolean allowedUrl(URL url) {
        String host = url.getHost().toLowerCase();
        return "https".equals(url.getProtocol())
            && (host.equals("github.com")
                || host.equals("githubusercontent.com")
                || host.endsWith(".githubusercontent.com"));
    }

    private void emitProgress(String version, long downloaded, long total) {
        try {
            JSObject event = new JSObject();
            event.put("status", "downloading");
            event.put("version", version);
            event.put("downloaded", downloaded);
            event.put("total", Math.max(0, total));
            notifyListeners("updateEvent", event);
        } catch (Exception ignored) {}
    }

    private File apkFile(String version) {
        return new File(getContext().getCacheDir(), "remmin-" + version + ".apk");
    }

    private boolean canInstall() {
        return getContext().getPackageManager().canRequestPackageInstalls();
    }

    private static boolean matchesSha256(File file, String expectedSha256) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[16384];
            int read;
            while ((read = input.read(buffer)) != -1) digest.update(buffer, 0, read);
        }
        return toHex(digest.digest()).equalsIgnoreCase(expectedSha256);
    }

    private static String toHex(byte[] bytes) {
        StringBuilder result = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) {
            int unsigned = value & 0xff;
            result.append(HEX[unsigned >>> 4]);
            result.append(HEX[unsigned & 0x0f]);
        }
        return result.toString();
    }

    private static boolean validVersion(String version) {
        return version != null && version.matches("[0-9]+\\.[0-9]+\\.[0-9]+");
    }

    private static boolean validSha256(String sha256) {
        return sha256 != null && sha256.matches("[0-9a-fA-F]{64}");
    }
}
