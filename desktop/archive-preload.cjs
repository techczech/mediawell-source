'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('archiveDesktop', Object.freeze({
  version: '0.2.0',
  chooseSources: (kind) => ipcRenderer.invoke('archive:choose-sources', kind),
  saveExport: () => ipcRenderer.invoke('archive:save-export'),
  runtimeStatus: () => ipcRenderer.invoke('archive:runtime-status'),
  prepareRuntime: () => ipcRenderer.invoke('archive:prepare-runtime'),
  retryRuntime: () => ipcRenderer.invoke('archive:retry-runtime'),
  loadPreferences: () => ipcRenderer.invoke('archive:load-preferences'),
  savePreferences: (snapshot) => ipcRenderer.invoke('archive:save-preferences', snapshot),
}));
