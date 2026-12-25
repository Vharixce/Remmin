'use strict';

const path = require('path');
const { app, BrowserWindow, Menu, globalShortcut, ipcMain, desktopCapturer, dialog, session } = require('electron');
const { createShortcutLock } = require('./lock');
const { installDisplayCapture } = require('./display-capture');
const { installAutoUpdater } = require('./updater');

const QUIT_SHORTCUT = 'CommandOrControl+Shift+Q';
let mainWindow = null, shortcutLock = null, gridLock = false, quitRegistered = false;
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
    browserWindow.webContents.on('render-process-gone', releaseGridLock);
    browserWindow.loadFile(path.join(WEB_ROOT, 'index.html'));
    if (kiosk) browserWindow.setKiosk(true);
    syncQuitShortcut();
}

ipcMain.on('grid-lock-changed', (event, value) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    gridLock = !!value;
    if (shortcutLock) shortcutLock.setGridLock(gridLock);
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
