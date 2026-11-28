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
  onModelsChanged: listener => {
    const receive = () => listener();
    ipcRenderer.on('mediawell:models-changed', receive);
    return () => ipcRenderer.removeListener('mediawell:models-changed', receive);
  },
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
    inspectVaultTask: (vaultId, taskId) => ipcRenderer.invoke('mediawell:runtime-setup', { operation: 'inspect', vaultTask: { vaultId, taskId } }),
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
  // Tasks in a vault. Requests carry a vault id and the verb's own values, never where a file is.
  tasks: Object.freeze(Object.fromEntries(['archiveItems', 'reviewItems', 'reviewCount', 'cancelReviewCount', 'decideProposal', 'list', 'get', 'create', 'edit', 'run', 'sample', 'status', 'pause', 'stop', 'failures', 'failureReasons', 'retryItems', 'outstandingFailures', 'outstandingReasons', 'runItems', 'runSummary', 'sampleResults', 'coverage', 'receipt', 'receipts', 'reask', 'timeRange', 'models', 'searchPlan', 'searchReadiness', 'searchCoverage', 'makeSearchable', 'itemRecord', 'recordStates', 'importPageXml', 'decidePageXml', 'organisations', 'saveOrganisation', 'removeOrganisation', 'setCategories', 'rebuildIndex', 'pauseBlocking', 'find', 'cancelFind']
    .map(verb => [verb, (...args) => ipcRenderer.invoke(`mediawell:task-${verb}`, ...args)]))),
  // The Model shelf, shared by every vault. A key goes one way: nothing here ever returns one.
  modelShelf: Object.freeze({
    list: () => ipcRenderer.invoke('mediawell:model-shelf'),
    addKey: (service, key) => ipcRenderer.invoke('mediawell:model-addKey', service, key),
    removeKey: service => ipcRenderer.invoke('mediawell:model-removeKey', service),
  }),
  // Vaults. Requests carry vault and folder ids, one-use pick tokens from a native choice, a
  // name or a boolean. No path crosses towards main; what comes back is display text.
  vaults: Object.freeze({
    list: () => ipcRenderer.invoke('mediawell:vault-list'),
    chooseFolders: () => ipcRenderer.invoke('mediawell:vault-chooseFolders'),
    chooseRecordFolder: () => ipcRenderer.invoke('mediawell:vault-chooseRecordFolder'),
    suggestRecordFolder: (name, picks) => ipcRenderer.invoke('mediawell:vault-suggestRecordFolder', name, picks),
    create: (name, picks, record) => ipcRenderer.invoke('mediawell:vault-create', name, picks, record),
    rename: (vault, name) => ipcRenderer.invoke('mediawell:vault-rename', vault, name),
    addFolders: (vault, picks) => ipcRenderer.invoke('mediawell:vault-addFolders', vault, picks),
    relocateFolder: (vault, folder) => ipcRenderer.invoke('mediawell:vault-relocateFolder', vault, folder),
    removeFolder: (vault, folder) => ipcRenderer.invoke('mediawell:vault-removeFolder', vault, folder),
    remove: vault => ipcRenderer.invoke('mediawell:vault-remove', vault),
    setRecordFolder: (vault, pick) => ipcRenderer.invoke('mediawell:vault-setRecordFolder', vault, pick),
    setLocalOnly: (vault, value) => ipcRenderer.invoke('mediawell:vault-setLocalOnly', vault, value),
    open: vault => ipcRenderer.invoke('mediawell:vault-open', vault),
    close: vault => ipcRenderer.invoke('mediawell:vault-close', vault),
    keepCopyPlan: (vault, folder) => ipcRenderer.invoke('mediawell:vault-keepCopyPlan', vault, folder),
    keepCopyStart: (vault, folder, target) => ipcRenderer.invoke('mediawell:vault-keepCopyStart', vault, folder, target),
    keepCopyStatus: id => ipcRenderer.invoke('mediawell:vault-keepCopyStatus', id),
    keepCopyPause: id => ipcRenderer.invoke('mediawell:vault-keepCopyPause', id),
    keepCopyUpdatePlan: (vault, folder) => ipcRenderer.invoke('mediawell:vault-keepCopyUpdatePlan', vault, folder),
    keepCopyCancelPlan: (vault, folder) => ipcRenderer.invoke('mediawell:vault-keepCopyCancelPlan', vault, folder),
    keepCopyUpdate: (vault, folder, checkEveryFile = false) => ipcRenderer.invoke('mediawell:vault-keepCopyUpdate', vault, folder, checkEveryFile),
    keepCopyRemove: (vault, folder) => ipcRenderer.invoke('mediawell:vault-keepCopyRemove', vault, folder),
  }),
  // Get started lifecycle. Requests carry only an action and chapter; results are the
  // committed state. No paths, URLs or media cross this bridge.
  teaching: Object.freeze({
    state: () => ipcRenderer.invoke('mediawell:teaching-state'),
    change: request => ipcRenderer.invoke('mediawell:teaching-change', request),
  }),
}));
