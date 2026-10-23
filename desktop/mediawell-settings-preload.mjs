import { exposeSettingsBridge } from '@app-patterns/settings-electron/preload';
import { contextBridge, ipcRenderer } from 'electron';
exposeSettingsBridge();
contextBridge.exposeInMainWorld('mediawellConnection', Object.freeze({ test: () => ipcRenderer.invoke('mediawell:test-inference') }));
