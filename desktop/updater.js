'use strict';

const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const DEFAULT_STARTUP_DELAY_MS = 5000;

function installAutoUpdater({
    autoUpdater,
    getWindow = () => null,
    onUpdate = null,        // ({ version }) → show the small update message next to the logo
    onDownloadError = null, // (error) → the Download and restart button failed
    logger = console,
    checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
    startupDelayMs = DEFAULT_STARTUP_DELAY_MS,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval
}) {
    if (!autoUpdater) throw new Error('Auto-update requires autoUpdater');

    let disposed = false;
    let checking = false;
    let downloading = false;
    let availableVersion = null; // the newest version a check has found
    let notifiedVersion = null;  // already shown in the renderer: once per version per run
    let lastReportedError = null;
    let startupTimer = null;
    let intervalTimer = null;

    autoUpdater.autoDownload = false; // the user chooses Download and restart in the app itself
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.autoRunAppAfterInstall = true;
    autoUpdater.allowPrerelease = false;
    // Remmin publishes full NSIS installers, not NSIS web installers.
    autoUpdater.disableWebInstaller = true;
    if (logger) autoUpdater.logger = logger;

    const reportError = (error) => {
        if (error === lastReportedError) return;
        lastReportedError = error;
        if (logger && logger.warn) {
            const message = error && error.message ? error.message : String(error);
            logger.warn(`Auto-update: ${message}`);
        }
    };
    const onError = (error) => reportError(error);

    const progress = (value) => {
        const window = getWindow();
        if (window && (typeof window.isDestroyed !== 'function' || !window.isDestroyed()) && typeof window.setProgressBar === 'function') {
            window.setProgressBar(value);
        }
    };

    // the Download and restart button: download now, install as soon as it is ready
    const downloadAndInstall = () => {
        if (disposed || downloading) return;
        if (!availableVersion) {
            if (onDownloadError) onDownloadError(new Error('no update has been found yet'));
            return;
        }
        downloading = true;
        progress(0);
        autoUpdater.downloadUpdate().catch((error) => {
            downloading = false;
            progress(-1);
            reportError(error);
            if (onDownloadError) onDownloadError(error);
        });
    };

    const onUpdateAvailable = (info) => {
        const version = info && info.version ? info.version : '';
        if (!version) return;
        availableVersion = version;
        if (notifiedVersion === version) return; // the X dismisses until the next start
        notifiedVersion = version;
        if (onUpdate) onUpdate({ version });
    };
    const onDownloadProgress = (p) => {
        if (p && typeof p.percent === 'number') progress(Math.max(0, Math.min(1, p.percent / 100)));
    };
    const onUpdateDownloaded = () => {
        downloading = false;
        progress(-1);
        // Download and restart was already chosen in the app: install straight away.
        if (!disposed) autoUpdater.quitAndInstall(true, true);
    };

    const checkNow = async () => {
        if (disposed || checking) return null;
        checking = true;
        try {
            const result = await autoUpdater.checkForUpdates();
            // Await the download as well, so failures are handled and checks do not overlap.
            if (result && result.downloadPromise) await result.downloadPromise;
            return result;
        } catch (error) {
            reportError(error);
            return null;
        } finally {
            checking = false;
        }
    };

    autoUpdater.on('error', onError);
    autoUpdater.on('update-available', onUpdateAvailable);
    autoUpdater.on('download-progress', onDownloadProgress);
    autoUpdater.on('update-downloaded', onUpdateDownloaded);

    if (startupDelayMs != null) {
        startupTimer = setTimeoutFn(() => {
            startupTimer = null;
            void checkNow();
        }, startupDelayMs);
    }
    if (checkIntervalMs > 0) {
        intervalTimer = setIntervalFn(() => void checkNow(), checkIntervalMs);
        if (intervalTimer && typeof intervalTimer.unref === 'function') intervalTimer.unref();
    }

    return {
        checkNow,
        downloadAndInstall,
        dispose() {
            if (disposed) return;
            disposed = true;
            if (startupTimer != null) clearTimeoutFn(startupTimer);
            if (intervalTimer != null) clearIntervalFn(intervalTimer);
            startupTimer = null;
            intervalTimer = null;
            if (typeof autoUpdater.removeListener === 'function') {
                // Keep error handling alive for an installer failure during quit.
                autoUpdater.removeListener('update-available', onUpdateAvailable);
                autoUpdater.removeListener('download-progress', onDownloadProgress);
                autoUpdater.removeListener('update-downloaded', onUpdateDownloaded);
            }
        }
    };
}

module.exports = { installAutoUpdater, DEFAULT_CHECK_INTERVAL_MS, DEFAULT_STARTUP_DELAY_MS };
