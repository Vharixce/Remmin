'use strict';

const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const DEFAULT_STARTUP_DELAY_MS = 5000;

function installAutoUpdater({
    autoUpdater,
    dialog,
    getWindow = () => null,
    logger = console,
    checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
    startupDelayMs = DEFAULT_STARTUP_DELAY_MS,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval
}) {
    if (!autoUpdater || !dialog) throw new Error('Auto-update requires autoUpdater and dialog');

    let disposed = false;
    let checking = false;
    let downloaded = false;
    let promptedVersion = null;
    let lastReportedError = null;
    let startupTimer = null;
    let intervalTimer = null;

    autoUpdater.autoDownload = false; // ask first: the user chooses Download in the update dialog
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

    const promptForRestart = async (version) => {
        const options = {
            type: 'info',
            title: 'Remmin update ready',
            message: version ? `Remmin ${version} is ready to install.` : 'A Remmin update is ready to install.',
            detail: 'Restart Remmin now to finish the update. Your notes and settings stay on this device.',
            buttons: ['Restart now', 'Later'],
            defaultId: 0,
            cancelId: 1,
            noLink: true
        };
        try {
            const window = getWindow();
            const parent = window && (typeof window.isDestroyed !== 'function' || !window.isDestroyed()) ? window : null;
            const { response } = parent
                ? await dialog.showMessageBox(parent, options)
                : await dialog.showMessageBox(options);
            if (response === 0 && downloaded && !disposed) autoUpdater.quitAndInstall(true, true);
        } catch (error) {
            if (promptedVersion === version) promptedVersion = null;
            reportError(error);
        }
    };

    let promptedAvailable = null;
    const promptForDownload = async (version) => {
        const options = {
            type: 'info',
            title: 'Remmin update available',
            message: version ? `Remmin ${version} is available.` : 'A Remmin update is available.',
            detail: 'Download it now? Your notes and settings stay on this device. The update installs the next time you restart Remmin.',
            buttons: ['Download', 'Later'],
            defaultId: 0,
            cancelId: 1,
            noLink: true
        };
        try {
            const window = getWindow();
            const parent = window && (typeof window.isDestroyed !== 'function' || !window.isDestroyed()) ? window : null;
            const { response } = parent
                ? await dialog.showMessageBox(parent, options)
                : await dialog.showMessageBox(options);
            if (response === 0 && !disposed) autoUpdater.downloadUpdate().catch(reportError);
        } catch (error) {
            promptedAvailable = null;
            reportError(error);
        }
    };
    const onUpdateAvailable = (info) => {
        const version = info && info.version ? info.version : '';
        if (promptedAvailable === version) return;
        promptedAvailable = version;
        void promptForDownload(version);
    };
    const onUpdateDownloaded = (info) => {
        downloaded = true;
        const version = info && info.version ? info.version : '';
        if (promptedVersion === version) return;
        promptedVersion = version;
        void promptForRestart(version);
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
                autoUpdater.removeListener('update-downloaded', onUpdateDownloaded);
            }
        }
    };
}

module.exports = { installAutoUpdater, DEFAULT_CHECK_INTERVAL_MS, DEFAULT_STARTUP_DELAY_MS };
