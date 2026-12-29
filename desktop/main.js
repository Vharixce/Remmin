'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, Menu, Tray, nativeImage, globalShortcut, ipcMain, desktopCapturer, dialog, session } = require('electron');
const { createShortcutLock } = require('./lock');
const { installDisplayCapture } = require('./display-capture');
const { installAutoUpdater } = require('./updater');
const { installPortableUpdater } = require('./portable-updater');

const QUIT_SHORTCUT = 'CommandOrControl+Shift+Q';
let mainWindow = null, loadingWindow = null, shortcutLock = null, gridLock = false, quitRegistered = false;
let tray = null, closeToTray = true, isQuitting = false;
let retryPageFile = null; // the page the Try again button of the load-error page reloads
let bootTimer = null, bootFinished = false, updatesStarted = false;
let updateManager = null;
let portableUpdater = null; // portable mode (PORTABLE.txt next to the exe): GitHub zip self-update
let kiosk = process.argv.includes('--kiosk');
// Packaged site files live in web/; development loads them from the repository root.
const WEB_ROOT = app.isPackaged ? path.join(__dirname, 'web') : path.join(__dirname, '..');
// Installed and portable copies share a profile. A second process would duplicate alarms, sync,
// global shortcuts and Chromium's memory use, so focus the existing window instead.
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

/* ---- crash diagnostics and safe mode ----
 * A white screen during use is almost always a dead GPU or renderer process. Every crash is
 * logged to remmin-crash-log.txt in the app data folder. After 2 normal-mode crashes of the
 * current version within 24 hours the next start runs with hardware acceleration disabled
 * (safe mode: software rendering), which avoids GPU-driven white screens. Older versions,
 * crashes older than 24 h, and crashes while already in safe mode stop counting, so a healthy
 * machine returns to normal rendering by itself. Force safe mode with --safe-mode or
 * REMMIN_SAFE_MODE=1. */
let dataDir = '';
try { dataDir = app.getPath('userData'); } catch (_) { /* not available yet: log to the console only */ }
const CRASH_LOG = dataDir ? path.join(dataDir, 'remmin-crash-log.txt') : '';
const CRASH_STATE = dataDir ? path.join(dataDir, 'remmin-crash-state.json') : '';
function logCrash(line) {
    const stamp = `${new Date().toISOString()} ${line}`;
    if (CRASH_LOG) { try { fs.appendFileSync(CRASH_LOG, stamp + '\n'); } catch (_) { /* disk full? */ } }
    console.error(stamp);
}
function recordCrash(kind, detail) {
    logCrash(`CRASH ${kind}: ${detail}`);
    if (!CRASH_STATE) return;
    let state = { crashes: [] };
    try { state = JSON.parse(fs.readFileSync(CRASH_STATE, 'utf8')) || state; } catch (_) { /* first run */ }
    if (!Array.isArray(state.crashes)) state.crashes = [];
    state.crashes.push({
        at: Date.now(), kind, detail: String(detail).slice(0, 200),
        version: app.getVersion(), safeMode
    });
    state.crashes = state.crashes.slice(-20);
    try { fs.writeFileSync(CRASH_STATE, JSON.stringify(state)); } catch (_) { /* ignore */ }
}
function recentCrashes() {
    if (!CRASH_STATE) return 0;
    try {
        const state = JSON.parse(fs.readFileSync(CRASH_STATE, 'utf8')) || {};
        const day = 24 * 60 * 60 * 1000;
        const version = app.getVersion();
        // Obsolete versions and crashes in safe mode must not keep safe mode armed forever.
        return (Array.isArray(state.crashes) ? state.crashes : []).filter((c) =>
            c && c.version === version && c.safeMode !== true && Date.now() - c.at < day).length;
    } catch (_) { return 0; }
}
const forcedSafe = process.argv.includes('--safe-mode') || process.env.REMMIN_SAFE_MODE === '1';
const automaticSafeCrashes = recentCrashes();
const safeMode = forcedSafe || automaticSafeCrashes >= 2;
if (safeMode) app.disableHardwareAcceleration(); // must happen before the ready event
if (hasSingleInstanceLock) logCrash(`START ${app.getVersion()} — ${safeMode ? `SAFE MODE (software rendering${forcedSafe ? ', forced' : `, ${automaticSafeCrashes} recent crashes`})` : 'normal mode (hardware acceleration)'}`);

function unregisterQuitShortcut() {
    if (!quitRegistered) return;
    globalShortcut.unregister(QUIT_SHORTCUT);
    quitRegistered = false;
}
function registerQuitShortcut() {
    if (quitRegistered) return true;
    quitRegistered = globalShortcut.register(QUIT_SHORTCUT, () => { isQuitting = true; app.quit(); });
    if (!quitRegistered) console.warn(`Could not reserve ${QUIT_SHORTCUT}`);
    return quitRegistered;
}
function syncQuitShortcut() {
    const needed = !!(kiosk && mainWindow && mainWindow.isFocused() && !mainWindow.isMinimized());
    if (needed) registerQuitShortcut();
    else unregisterQuitShortcut();
}

function discardBootLoader() {
    if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
    if (loadingWindow && !loadingWindow.isDestroyed()) loadingWindow.close();
    loadingWindow = null;
}
function finishBoot() {
    if (bootFinished || !mainWindow || mainWindow.isDestroyed()) return;
    bootFinished = true;
    discardBootLoader();
    mainWindow.show();
    if (!updatesStarted) { updatesStarted = true; startUpdates(); }
}
function createBootLoader(browserWindow) {
    const bounds = browserWindow.getBounds();
    const size = 120;
    const loader = new BrowserWindow({
        width: size, height: size,
        x: bounds.x + Math.round((bounds.width - size) / 2),
        y: bounds.y + Math.round((bounds.height - size) / 2),
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        resizable: false,
        maximizable: false,
        minimizable: false,
        fullscreenable: false,
        show: false,
        focusable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        title: 'Remmin Loading',
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    loadingWindow = loader;
    loader.setIgnoreMouseEvents(true); // clicks pass through the floating animation
    loader.once('ready-to-show', () => {
        if (!bootFinished && loadingWindow === loader && !loader.isDestroyed()) loader.show();
    });
    loader.loadFile(path.join(__dirname, 'loader.html')).catch((err) => {
        logCrash(`loader: ${err && err.message}`);
        finishBoot();
    });
    // If the app never reports that it is drawn, use the existing dark boot/error screen.
    bootTimer = setTimeout(finishBoot, 25000);
}

function createTray() {
    if (tray) return;
    const iconPath = path.join(WEB_ROOT, 'remmin_logo_and_icon.png');
    let image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) {
        // fall back to the bundled ico (dev only; not shipped in the packaged files list)
        image = nativeImage.createFromPath(path.join(__dirname, 'build', 'remmin-icon.ico'));
    }
    if (image.isEmpty()) return; // no icon available: skip the tray entirely
    if (process.platform === 'win32') image = image.resize({ width: 16, height: 16 });
    tray = new Tray(image);
    tray.setToolTip('Remmin');
    const contextMenu = Menu.buildFromTemplate([
        { label: 'Show Remmin', click: () => showMainWindow() },
        { type: 'separator' },
        { label: 'Quit', click: () => { isQuitting = true; app.quit(); } }
    ]);
    tray.setContextMenu(contextMenu);
    tray.on('click', () => showMainWindow());
}

function showMainWindow() {
    if (!mainWindow || mainWindow.isDestroyed()) {
        if (app.isReady()) createWindow();
        return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
}

function createWindow() {
    gridLock = false;
    bootFinished = false;
    discardBootLoader();
    const browserWindow = new BrowserWindow({
        width: 1400,
        height: 900,
        show: false, // the transparent loader stays up until the app reports that it is drawn
        minWidth: 800,
        minHeight: 600,
        fullscreen: kiosk,
        frame: !kiosk,
        autoHideMenuBar: true,
        title: 'Remmin Desktop',
        backgroundColor: '#17171a', // dark grey behind the page: never a white flash while loading
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            // keep timers and audio running while the window is hidden to the tray:
            // alarms, the update check and the hands-free wake word must keep working
            backgroundThrottling: false,
            // the wake-word level meter and spoken answers must start without a click first
            autoplayPolicy: 'no-user-gesture-required'
        }
    });
    mainWindow = browserWindow;
    // Close to system tray: hide instead of closing when the user clicks the X button.
    // Actual quit (tray menu, Ctrl+Shift+Q, updater) sets isQuitting first so the close proceeds.
    browserWindow.on('close', (event) => {
        if (isQuitting || !closeToTray || kiosk) return;
        event.preventDefault();
        browserWindow.hide();
    });
    shortcutLock = createShortcutLock({ globalShortcut });
    shortcutLock.setFocused(browserWindow.isFocused());
    browserWindow.on('focus', () => { if (shortcutLock) shortcutLock.setFocused(true); syncQuitShortcut(); });
    browserWindow.on('blur', () => { if (shortcutLock) shortcutLock.setFocused(false); syncQuitShortcut(); });
    browserWindow.on('minimize', () => { if (shortcutLock) shortcutLock.setFocused(false); syncQuitShortcut(); });
    browserWindow.on('restore', () => { if (shortcutLock) shortcutLock.setFocused(browserWindow.isFocused()); syncQuitShortcut(); });
    browserWindow.on('closed', () => {
        if (shortcutLock) shortcutLock.dispose();
        shortcutLock = null;
        if (mainWindow === browserWindow) {
            mainWindow = null;
            bootFinished = true;
            discardBootLoader();
        }
        syncQuitShortcut();
    });
    browserWindow.webContents.on('before-input-event', (event, input) => {
        if (!gridLock || !browserWindow.isFocused() || input.type !== 'keyDown') return;
        const key = String(input.key || '').toLowerCase();
        const code = String(input.code || input.key || '').toLowerCase();
        if (code === 'f5' || ((input.control || input.meta) && ['w', 't', 'n', 'r'].includes(key))) event.preventDefault();
    });
    browserWindow.webContents.setWindowOpenHandler(() => gridLock
        ? { action: 'deny' }
        : { action: 'allow', overrideBrowserWindowOptions: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
    const releaseGridLock = () => {
        if (mainWindow !== browserWindow) return;
        gridLock = false;
        if (shortcutLock) shortcutLock.setGridLock(false);
    };
    browserWindow.webContents.on('did-start-navigation', (event, url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) releaseGridLock();
    });
    // a page that did not load, or a renderer that crashed: never leave a white, dead window.
    // One automatic retry, then a dark error page with a Try again button.
    const pageFile = path.join(WEB_ROOT, 'index.html');
    retryPageFile = pageFile;
    let loadFailures = 0, crashes = 0;
    const showLoadError = () => {
        if (browserWindow.isDestroyed()) return;
        const page = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Remmin</title></head>' +
            '<body style="margin:0;background:#17171a;color:#c9c2ff;font:14px/1.6 \'Segoe UI\',sans-serif;display:flex;align-items:center;justify-content:center;height:100vh">' +
            '<div style="max-width:420px;text-align:center;padding:24px">' +
            '<div style="font-size:18px;font-weight:600;color:#e6e2ff;margin-bottom:10px">Remmin could not start</div>' +
            '<div style="color:#9a94c0;margin-bottom:18px">The app page could not be loaded. Check that Remmin is installed completely, then try again.</div>' +
            `<button onclick="if (window.remminDesktop) window.remminDesktop.retryLoad(); else location.reload()" style="padding:8px 20px;border:1px solid #8b7ff5;border-radius:8px;background:transparent;color:#c9c2ff;font:inherit;cursor:pointer">Try again</button>` +
            '</div></body></html>';
        browserWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page)).catch(() => {});
        finishBoot();
    };
    browserWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || errorCode === -3) return; // (-3: aborted by a new navigation, not a real failure)
        loadFailures++;
        logCrash(`LOAD FAILED (${errorCode}): ${errorDescription} — ${validatedURL}`);
        if (loadFailures === 1) {
            setTimeout(() => { if (!browserWindow.isDestroyed()) browserWindow.loadFile(pageFile).catch((err) => logCrash(`loadFile retry: ${err && err.message}`)); }, 800);
        } else showLoadError();
    });
    browserWindow.webContents.on('did-finish-load', () => { loadFailures = 0; crashes = 0; });
    browserWindow.webContents.on('render-process-gone', (event, details) => {
        releaseGridLock();
        if (browserWindow.isDestroyed() || details.reason === 'clean-exit') return;
        crashes++;
        recordCrash('renderer', `${details.reason} (exit ${details.exitCode})`);
        if (crashes === 1) {
            // a crashed renderer usually comes back with one reload
            setTimeout(() => { if (!browserWindow.isDestroyed()) browserWindow.webContents.reload(); }, 500);
        } else showLoadError();
    });
    browserWindow.webContents.on('unresponsive', () => logCrash('UNRESPONSIVE: the page is frozen (a long operation or a loop)'));
    browserWindow.webContents.on('responsive', () => logCrash('responsive again'));
    browserWindow.loadFile(pageFile).catch((err) => {
        // did-fail-load owns retries and the error page; an aborted load must not finish boot early.
        logCrash(`loadFile: ${err && err.message}`);
    });
    if (kiosk) {
        browserWindow.setKiosk(true);
        finishBoot();
    } else createBootLoader(browserWindow);
    syncQuitShortcut();
}

ipcMain.on('remmin-boot-done', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    finishBoot();
});

// Settings → Preferences: "Keep Remmin in the system tray when closing" (default on).
ipcMain.on('remmin-set-close-to-tray', (event, value) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    closeToTray = !!value;
});

ipcMain.handle('remmin-get-close-to-tray', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return true;
    return closeToTray;
});

// Settings → Preferences: "Start Remmin when Windows starts" (default off).
// Packaged builds only: in development execPath is electron.exe, which must never land in startup.
ipcMain.on('remmin-set-open-at-login', (event, value) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    if (!app.isPackaged) return;
    try {
        app.setLoginItemSettings({ openAtLogin: !!value });
    } catch (error) {
        logCrash(`setLoginItemSettings: ${error && error.message ? error.message : error}`);
    }
});

// Messages for the renderer: the small update message next to the logo and its errors.
function sendToRenderer(channel, payload) {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

// the Download and restart button of the small update message next to the logo
ipcMain.on('remmin-download-update', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    if (portableUpdater) portableUpdater.downloadAndApply();
    else if (updateManager) updateManager.downloadAndInstall();
});

ipcMain.on('grid-lock-changed', (event, value) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    gridLock = !!value;
    if (shortcutLock) shortcutLock.setGridLock(gridLock);
});

// the Try again button of the load-error page (a data: page may not navigate to file: itself)
ipcMain.on('remmin-retry-load', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || !retryPageFile) return;
    mainWindow.loadFile(retryPageFile).catch((err) => logCrash(`loadFile retry: ${err && err.message}`));
});

// the Check for updates button (Settings → Preferences): ask the updater, report back.
// When an update exists, the updater notifies the renderer, which shows the small message
// next to the logo with the Download and restart button.
ipcMain.handle('remmin-check-updates', async (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return { available: false, error: 'no window' };
    const updater = portableUpdater || updateManager;
    if (!updater) return { available: false, dev: true }; // not packaged: no updater
    try {
        const result = await updater.checkNow();
        const current = app.getVersion();
        const version = result && result.updateInfo && result.updateInfo.version;
        // only a genuinely newer version counts (never offer a downgrade)
        const newer = (a, b) => {
            const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
            for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); }
            return false;
        };
        return { available: !!version && newer(version, current), version: version || current, current };
    } catch (error) {
        return { available: false, error: error && error.message ? error.message : String(error) };
    }
});

// GPU and other child processes (renderers of our window are counted in createWindow).
// A dead GPU process is the usual cause of a white window during use.
if (hasSingleInstanceLock) app.on('child-process-gone', (event, details) => {
    if (!details || details.type === 'Renderer') return;
    recordCrash(String(details.type || 'child-process'), `${details.reason || ''} exit=${details.exitCode ?? ''}`.trim());
});

function startAutoUpdater() {
    if (!app.isPackaged) return;
    try {
        const { autoUpdater } = require('electron-updater');
        updateManager = installAutoUpdater({
            autoUpdater,
            getWindow: () => mainWindow,
            onUpdate: (info) => sendToRenderer('remmin-update-available', info),
            onDownloadError: (error) => sendToRenderer('remmin-update-error', { message: error && error.message ? error.message : String(error) })
        });
    } catch (error) {
        console.warn(`Auto-update could not be started: ${error.message}`);
    }
}

// installed (NSIS setup) -> electron-updater; portable (plain folder with PORTABLE.txt
// next to the exe, no installer) -> the GitHub zip self-updater. Dev builds: neither.
function startUpdates() {
    if (!app.isPackaged) return;
    const appDir = path.dirname(process.execPath);
    if (fs.existsSync(path.join(appDir, 'PORTABLE.txt'))) {
        logCrash(`update mode: portable (${appDir})`);
        portableUpdater = installPortableUpdater({
            getWindow: () => mainWindow,
            onUpdate: (info) => sendToRenderer('remmin-update-available', info),
            onDownloadError: (error) => sendToRenderer('remmin-update-error', { message: error && error.message ? error.message : String(error) }),
            logger: { warn: (m) => logCrash(m) },
            helperLogPath: CRASH_LOG || undefined,
            quit: () => app.quit(),
            appDir,
            exeName: path.basename(process.execPath),
            version: app.getVersion()
        });
    } else {
        logCrash('update mode: installed (NSIS + electron-updater)');
        startAutoUpdater();
    }
}

if (hasSingleInstanceLock) {
    app.on('second-instance', () => {
        if (!mainWindow || mainWindow.isDestroyed()) {
            if (app.isReady()) createWindow();
            return;
        }
        if (!bootFinished) {
            if (loadingWindow && !loadingWindow.isDestroyed() && !loadingWindow.isVisible()) loadingWindow.show();
            return;
        }
        showMainWindow();
    });
    app.whenReady().then(() => {
        installDisplayCapture({
            session: session.defaultSession,
            desktopCapturer,
            dialog,
            getWindow: () => mainWindow
        });
        Menu.setApplicationMenu(null);
        if (kiosk && !registerQuitShortcut()) {
            console.error('Kiosk mode needs its quit shortcut; starting in a normal window instead');
            kiosk = false;
        }
        if (!kiosk) createTray();
        createWindow();
        app.on('activate', () => {
            if (!mainWindow) createWindow();
            else showMainWindow();
        });
    });
}

app.on('before-quit', () => { isQuitting = true; });

app.on('window-all-closed', () => {
    if (hasSingleInstanceLock && process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
    if (!hasSingleInstanceLock) return;
    bootFinished = true;
    if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
    logCrash('QUIT (clean exit)');
    if (portableUpdater) {
        portableUpdater.dispose();
        portableUpdater = null;
    }
    if (updateManager) {
        updateManager.dispose();
        updateManager = null;
    }
    if (shortcutLock) shortcutLock.dispose();
    if (tray) { tray.destroy(); tray = null; }
    unregisterQuitShortcut();
});
