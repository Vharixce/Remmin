'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('remminDesktop', {
    setGridLock(active) { ipcRenderer.send('grid-lock-changed', !!active); },
    bootDone() { ipcRenderer.send('remmin-boot-done'); }, // the app is drawn; close the transparent loader
    retryLoad() { ipcRenderer.send('remmin-retry-load'); }, // the Try again button of the load-error page
    checkForUpdates() { return ipcRenderer.invoke('remmin-check-updates'); }, // Settings → Preferences button
    setCloseToTray(enabled) { ipcRenderer.send('remmin-set-close-to-tray', !!enabled); }, // Settings → Preferences checkbox
    getCloseToTray() { return ipcRenderer.invoke('remmin-get-close-to-tray'); },
    setOpenAtLogin(enabled) { ipcRenderer.send('remmin-set-open-at-login', !!enabled); }, // Settings → Preferences checkbox
    // the small update message next to the logo: a new version, an error, and its Download and restart button
    onUpdateAvailable(callback) { ipcRenderer.on('remmin-update-available', (event, info) => callback(info || {})); },
    onUpdateError(callback) { ipcRenderer.on('remmin-update-error', (event, info) => callback(info || {})); },
    downloadUpdate() { ipcRenderer.send('remmin-download-update'); }
});
