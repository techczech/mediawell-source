import { exposeSettingsBridge } from '@app-patterns/settings-electron/preload';
import { contextBridge, ipcRenderer } from 'electron';
import { chordFromEvent } from '@app-patterns/commands';
exposeSettingsBridge();
contextBridge.exposeInMainWorld('mediawellConnection', Object.freeze({ test: () => ipcRenderer.invoke('mediawell:test-inference') }));

// Bubble after React: the shared recorder prevents/stops the key at its root.
// Keep dispatch in this event turn, without exposing another renderer capability.
window.addEventListener('keydown', event => {
  if (!event.isTrusted || event.defaultPrevented) return;
  const chord = chordFromEvent(event);
  if (chord && ipcRenderer.sendSync('mediawell:settings-key', chord)) event.preventDefault();
});
