'use strict';

const { contextBridge, ipcRenderer } = require('electron');

ipcRenderer.on('cf:cookie-synced', () => {
  window.dispatchEvent(new Event('animepahe-cookie-synced'));
});

contextBridge.exposeInMainWorld('DesktopBridge', {
  platform: process.platform,
  openVerificationWindow: () => ipcRenderer.invoke('cf:open-solver'),
  pickFolder: (currentPath) => ipcRenderer.invoke('dialog:pick-folder', currentPath),
  openPath: (targetPath) => ipcRenderer.invoke('shell:open-path', targetPath),
  closeApp: () => ipcRenderer.invoke('app:close'),
});
