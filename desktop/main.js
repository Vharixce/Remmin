'use strict';

const path = require('path');
const { app, BrowserWindow, Menu, globalShortcut, ipcMain, desktopCapturer, dialog, session } = require('electron');
const { createShortcutLock } = require('./lock');
const { installDisplayCapture } = require('./display-capture');
const { installAutoUpdater } = require('./updater');

const QUIT_SHORTCUT = 'CommandOrControl+Shift+Q';
let mainWindow = null, shortcutLock = null, gridLock = false, quitRegistered = false;
let retryPageFile = null; // the page the Try again button of the load-error page reloads
let updateManager = null;
let kiosk = process.argv.includes('--kiosk');
// Packaged site files live in web/; development loads them from the repository root.
const WEB_ROOT = app.isPackaged ? path.join(__dirname, 'web') : path.join(__dirname, '..');

function unregisterQuitShortcut() {
    if (!quitRegistered) return;
    globalShortcut.unregister(QUIT_SHORTCUT);
    quitRegistered = false;
}
function registerQuitShortcut() {
    if (quitRegistered) return true;
    quitRegistered = globalShortcut.register(QUIT_SHORTCUT, () => app.quit());
    if (!quitRegistered) console.warn(`Could not reserve ${QUIT_SHORTCUT}`);
    return quitRegistered;
}
function syncQuitShortcut() {
    const needed = !!(kiosk && mainWindow && mainWindow.isFocused() && !mainWindow.isMinimized());
    if (needed) registerQuitShortcut();
    else unregisterQuitShortcut();
}

function createWindow() {
    gridLock = false;
    const browserWindow = new BrowserWindow({
        width: 1400,
        height: 900,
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
            sandbox: true
        }
    });
    mainWindow = browserWindow;
    shortcutLock = createShortcutLock({ globalShortcut });
    shortcutLock.setFocused(browserWindow.isFocused());
    browserWindow.on('focus', () => { if (shortcutLock) shortcutLock.setFocused(true); syncQuitShortcut(); });
    browserWindow.on('blur', () => { if (shortcutLock) shortcutLock.setFocused(false); syncQuitShortcut(); });
    browserWindow.on('minimize', () => { if (shortcutLock) shortcutLock.setFocused(false); syncQuitShortcut(); });
    browserWindow.on('restore', () => { if (shortcutLock) shortcutLock.setFocused(browserWindow.isFocused()); syncQuitShortcut(); });
    browserWindow.on('closed', () => {
        if (shortcutLock) shortcutLock.dispose();
        shortcutLock = null;
        if (mainWindow === browserWindow) mainWindow = null;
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
    };
    browserWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || errorCode === -3) return; // (-3: aborted by a new navigation, not a real failure)
        loadFailures++;
        console.error(`Remmin page failed to load (${errorCode}): ${errorDescription} — ${validatedURL}`);
        if (loadFailures === 1) {
            setTimeout(() => { if (!browserWindow.isDestroyed()) browserWindow.loadFile(pageFile).catch(() => {}); }, 800);
        } else showLoadError();
    });
    browserWindow.webContents.on('did-finish-load', () => { loadFailures = 0; crashes = 0; });
    browserWindow.webContents.on('render-process-gone', (event, details) => {
        releaseGridLock();
        if (browserWindow.isDestroyed() || details.reason === 'clean-exit') return;
        crashes++;
        console.error(`Remmin renderer stopped: ${details.reason}`);
        if (crashes === 1) {
            // a crashed renderer usually comes back with one reload
            setTimeout(() => { if (!browserWindow.isDestroyed()) browserWindow.webContents.reload(); }, 500);
        } else showLoadError();
    });
    browserWindow.loadFile(pageFile).catch((err) => console.error('loadFile:', err && err.message));
    if (kiosk) browserWindow.setKiosk(true);
    syncQuitShortcut();
}

ipcMain.on('grid-lock-changed', (event, value) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    gridLock = !!value;
    if (shortcutLock) shortcutLock.setGridLock(gridLock);
});

// the Try again button of the load-error page (a data: page may not navigate to file: itself)
ipcMain.on('remmin-retry-load', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || !retryPageFile) return;
    mainWindow.loadFile(retryPageFile).catch((err) => console.error('loadFile:', err && err.message));
});

function startAutoUpdater() {
    if (!app.isPackaged) return;
    try {
        const { autoUpdater } = require('electron-updater');
        updateManager = installAutoUpdater({
            autoUpdater,
            dialog,
            getWindow: () => mainWindow
        });
    } catch (error) {
        console.warn(`Auto-update could not be started: ${error.message}`);
    }
}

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
    createWindow();
    startAutoUpdater();
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
    if (updateManager) {
        updateManager.dispose();
        updateManager = null;
    }
    if (shortcutLock) shortcutLock.dispose();
    unregisterQuitShortcut();
});
