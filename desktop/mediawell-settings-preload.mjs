import { exposeSettingsBridge } from '@app-patterns/settings-electron/preload';
import { contextBridge, ipcRenderer } from 'electron';
import { chordFromEvent } from '@app-patterns/commands';
exposeSettingsBridge();
contextBridge.exposeInMainWorld('mediawellStorage', Object.freeze({
  summary: () => ipcRenderer.invoke('mediawell:kept-storage'),
  remove: id => ipcRenderer.invoke('mediawell:kept-storage-remove', id),
}));
contextBridge.exposeInMainWorld('mediawellConnection', Object.freeze({ test: () => ipcRenderer.invoke('mediawell:test-inference') }));

// Settings receives model management only; vault tasks and run consent stay in main.
contextBridge.exposeInMainWorld('mediawellModels', Object.freeze({
  action: (action, id) => ipcRenderer.invoke('mediawell:settings-models', action, id),
  transkribus: (action, input) => ipcRenderer.invoke('mediawell:settings-transkribus', action, input),
  polyscriptor: (action, input) => ipcRenderer.invoke('mediawell:settings-polyscriptor', action, input),
  recognition: (action, input) => ipcRenderer.invoke('mediawell:settings-recognition-models', action, input),
}));
contextBridge.exposeInMainWorld('archiveDesktop', Object.freeze({modelShelf: Object.freeze({
  list: () => ipcRenderer.invoke('mediawell:model-shelf'),
  addKey: (service, key) => ipcRenderer.invoke('mediawell:model-addKey', service, key),
  removeKey: service => ipcRenderer.invoke('mediawell:model-removeKey', service),
})}));

// Bubble after React: the shared recorder prevents/stops the key at its root.
// Keep dispatch in this event turn, without exposing another renderer capability.
window.addEventListener('keydown', event => {
  if (!event.isTrusted || event.defaultPrevented) return;
  const chord = chordFromEvent(event);
  if (chord && ipcRenderer.sendSync('mediawell:settings-key', chord)) event.preventDefault();
});
