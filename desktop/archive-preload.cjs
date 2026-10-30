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
  // Processing setup: operation names, role names and the opaque plan/review/job
  // identifiers the main process issued. No paths, hashes or destinations cross here.
  runtimeSetup: Object.freeze({
    state: () => ipcRenderer.invoke('mediawell:runtime-setup', { operation: 'state' }),
    inspect: (roles, taskOperationId) => ipcRenderer.invoke('mediawell:runtime-setup', { operation: 'inspect', roles, ...(taskOperationId ? {taskOperationId} : {}) }),
    recheck: plan => ipcRenderer.invoke('mediawell:runtime-setup', { operation: 'recheck', plan }),
    begin: (plan, review, acknowledge) => ipcRenderer.invoke('mediawell:runtime-setup', { operation: 'begin', plan, review, acknowledge }),
    pause: job => ipcRenderer.invoke('mediawell:runtime-setup', { operation: 'pause', job }),
    resume: job => ipcRenderer.invoke('mediawell:runtime-setup', { operation: 'resume', job }),
    cancel: job => ipcRenderer.invoke('mediawell:runtime-setup', { operation: 'cancel', job }),
    discard: job => ipcRenderer.invoke('mediawell:runtime-setup', { operation: 'discard', job }),
    activate: job => ipcRenderer.invoke('mediawell:runtime-setup', { operation: 'activate', job }),
    onChanged: listener => { const receive = (_event, state) => listener(state); ipcRenderer.on('mediawell:runtime-setup-changed', receive); return () => ipcRenderer.removeListener('mediawell:runtime-setup-changed', receive); },
  }),
  // Folder browsing. Open folder shows the native dialog in the main process: no path,
  // root or engine credential crosses this bridge, in either direction.
  browse: Object.freeze({
    taskPlan: catalogueIds => ipcRenderer.invoke('mediawell:task', {action:'browse-task-plan',input:{catalogueIds}}),
    taskAction: (operationId, action) => ipcRenderer.invoke('mediawell:task', {action:'browse-task-action',input:{operationId,action}}),
    reconnect: workspaceId => ipcRenderer.invoke('mediawell:workspace-reconnect', workspaceId),
    recoverPage: (workspaceId, locationId, offset) => ipcRenderer.invoke('mediawell:workspace-recover-page', workspaceId, locationId, offset),
    openFolder: () => ipcRenderer.invoke('mediawell:browse-open'),
    close: locationId => ipcRenderer.invoke('mediawell:browse-close', locationId),
  }),
  // Get started lifecycle. Requests carry only an action and chapter; results are the
  // committed state. No paths, URLs or media cross this bridge.
  teaching: Object.freeze({
    state: () => ipcRenderer.invoke('mediawell:teaching-state'),
    change: request => ipcRenderer.invoke('mediawell:teaching-change', request),
  }),
}));
