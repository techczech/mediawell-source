import type { SettingsState } from '@app-patterns/settings';
import { api, type MediaFields, type Coverage } from './session-types';
import type { PreferenceSnapshot } from './session-preferences';

export type SourceKind = 'files' | 'folder' | 'archive';
export type InferenceSettings = {
  inference_mode: 'local' | 'remote';
  remote_url: string;
  remote_token_set: boolean;
  remote_consent: boolean;
};
export type InferenceInput = Omit<InferenceSettings, 'remote_token_set'> & { remote_token?: string };
export type DesktopModel = {
  id: string; name: string; purpose: string; size_bytes: number;
  status: 'absent' | 'downloading' | 'ready' | 'error';
  error?: string; downloaded_bytes?: number; total_bytes?: number;
  licence?: string; licence_url?: string; completed_files?: number; total_files?: number;
};
export type ImportItem = MediaFields & {id:string;name:string;sha256:string;action:'import'|'duplicate'|'repair'};
export type ImportReport = { repaired?:number; items?:ImportItem[]; imported: number; duplicate: number; rejected: number; errors?: { name: string; reason: string }[] };
export type ImportPreview = ImportReport & {confirmation_id:string;items:ImportItem[]};
export type DesktopState = {
  coverage?:Coverage;
  required_processing_models?:string[];
  version: string;
  pending_recordings?: number;
  models: DesktopModel[];
  settings: InferenceSettings;
  job: {
    state: 'idle' | 'importing' | 'processing' | 'pausing' | 'paused' | 'error';
    phase?: string; completed: number; queued: number; error?: string; import_report?: ImportReport;
  };
  import_report?: ImportReport;
  history: { at?: string; time?: number; inference_mode?: string; remote_url?: string; remote_consent?: boolean }[];
};
export type ArchiveDesktopBridge = {
  version: string;
  shellState?(): Promise<SettingsState & { version: string }>;
  openSettings?(section?: string): Promise<boolean>;
  rebindCommand?(id: string, chord: string): Promise<{ ok: boolean; error?: string }>;
  frameCommand?(id: string): Promise<void>;
  commandContext?(context: { selected: boolean; available: string[] }): Promise<void>;
  onShellChanged?(listener: (state: SettingsState) => void): () => void;
  onCommand?(listener: (id: string) => void): () => void;
  chooseSources(kind: SourceKind): Promise<string[]>;
  saveExport(): Promise<{ saved: boolean }>;
  loadPreferences?(): Promise<PreferenceSnapshot>;
  savePreferences?(snapshot: PreferenceSnapshot): Promise<void>;
};
declare global { interface Window { archiveDesktop?: ArchiveDesktopBridge } }

// Electron supplies authentication only to the engine origin. No token crosses this API.
export const desktopApi = {
  state: () => api<DesktopState>('desktop/state'),
  download: (id: string) => api<DesktopState>('desktop/models/download', { id }),
  cancel: (id: string) => api<DesktopState>('desktop/models/cancel', { id }),
  previewImport: (paths: string[]) => api<ImportPreview>('desktop/import/preview', { paths }),
  cancelImport: (confirmation_id: string) => api<{cancelled:boolean}>('desktop/import/cancel', { confirmation_id }),
  import: (confirmation_id: string) => api<DesktopState>('desktop/import', { confirmation_id }),
  process: (action: 'start' | 'pause' | 'resume') => api<DesktopState>('desktop/process', { action }),
  settings: (input: InferenceInput) => api<InferenceSettings>('desktop/settings', input),
  test: (input: InferenceInput) => api<{ ok: boolean; detail: string }>('desktop/test-connection', input),
};

export function inferenceInput(mode: 'local' | 'remote', url: string, token: string, clearToken: boolean, consent: boolean): InferenceInput {
  // Local recovery must not depend on resolving an unavailable remote address.
  let remote_url = mode === 'local' ? '' : url.trim();
  if (remote_url) {
    let parsed: URL;
    try { parsed = new URL(remote_url); } catch { throw new Error('Enter a full worker URL, including http:// or https://.'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
      throw new Error('Use an HTTP or HTTPS worker address without paths, a username, password, query or fragment. Enter credentials in the credential field.');
    }
    remote_url = parsed.href.replace(/\/$/, '');
  }
  if (mode === 'remote' && !remote_url) throw new Error('Enter the address of your inference worker.');
  if (mode === 'remote' && !consent) throw new Error('Read and accept the transfer disclosure before testing or saving remote inference.');
  return { inference_mode: mode, remote_url, remote_consent: mode === 'remote' && consent,
    ...(clearToken ? { remote_token: '' } : token ? { remote_token: token } : {}) };
}

export function bytes(value: number) {
  if (!value) return 'Size not reported';
  return value >= 1e9 ? `${(value / 1e9).toFixed(1)} GB` : `${Math.ceil(value / 1e6)} MB`;
}
