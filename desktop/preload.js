'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('remminDesktop', {
    setGridLock(active) { ipcRenderer.send('grid-lock-changed', !!active); }
});
