'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('archiveDesktop', Object.freeze({
  version: process.argv.find(value => value.startsWith('--mediawell-app-version='))?.slice('--mediawell-app-version='.length) || 'development',
  shellState: () => ipcRenderer.invoke('mediawell:shell-state'),
  openSettings: section => ipcRenderer.invoke('mediawell:open-settings', section),
  rebindCommand: (id, chord) => ipcRenderer.invoke('mediawell:rebind', id, chord),
  frameCommand: id => ipcRenderer.invoke('mediawell:frame-command', id),
  commandContext: context => ipcRenderer.invoke('mediawell:command-context', context),
  onShellChanged: listener => { const receive = (_event, state) => listener(state); ipcRenderer.on('mediawell:shell-changed', receive); return () => ipcRenderer.removeListener('mediawell:shell-changed', receive); },
  onCommand: listener => { const receive = (_event, id) => listener(id); ipcRenderer.on('mediawell:command', receive); return () => ipcRenderer.removeListener('mediawell:command', receive); },
  chooseSources: (kind) => ipcRenderer.invoke('archive:choose-sources', kind),
  saveResearch: id => ipcRenderer.invoke('mediawell:save-research', id),
  saveExport: () => ipcRenderer.invoke('archive:save-export'),
  runtimeStatus: () => ipcRenderer.invoke('archive:runtime-status'),
  prepareRuntime: () => ipcRenderer.invoke('archive:prepare-runtime'),
  retryRuntime: () => ipcRenderer.invoke('archive:retry-runtime'),
  // Get started lifecycle. Requests carry only an action and chapter; results are the
  // committed state. No paths, URLs or media cross this bridge.
  teaching: Object.freeze({
    state: () => ipcRenderer.invoke('mediawell:teaching-state'),
    change: request => ipcRenderer.invoke('mediawell:teaching-change', request),
  }),
}));
