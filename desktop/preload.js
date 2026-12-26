'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('remminDesktop', {
    setGridLock(active) { ipcRenderer.send('grid-lock-changed', !!active); },
    retryLoad() { ipcRenderer.send('remmin-retry-load'); }, // the Try again button of the load-error page
    checkForUpdates() { return ipcRenderer.invoke('remmin-check-updates'); } // Settings → Preferences button
});
