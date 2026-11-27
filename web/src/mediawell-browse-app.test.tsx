// Renderer fixture for the repair checks: the real app, a bridge that rejects like the real one, calls logged by id.
// Deterministic synthetic renderer fixture for the folder gallery. Never imported by the application entry.
// Browse and image requests go to the harness's simulated engine; the rest of the app API is answered here.
import { createRoot } from 'react-dom/client';
import App from './session-app';
import { playback } from './recording-player';
import type { SettingsState } from '@app-patterns/settings';
import type { DesktopState } from './archive-desktop-api';
import type { Recording } from './session-types';
import type { BrowseOpenResult } from './mediawell-browse-types';
import type { VaultBridge, VaultView } from './vault-api';
import './session-styles.css';
import './archive-desktop.css';

const realFetch = window.fetch.bind(window);
const base = { has_video: false, transcript_source: null, has_audio: false, source_available: true, width: null, height: null, duration: null, mime_type: null, passages: 0 };
let rows: Recording[] = location.hash === '#empty' ? [] : [
  ...(location.hash.includes('broken') ? [{ ...base, id: 'broken', title: 'Synthetic undecodable photograph', media_kind: 'image' as const, width: 480, height: 320, mime_type: 'image/png', status: 'indexed' }] : []),
  { ...base, id: 'image', title: 'Synthetic artwork photograph', media_kind: 'image', width: 480, height: 320, mime_type: 'image/svg+xml', status: 'indexed', passages: 1 },
  { ...base, id: 'pending', title: 'Synthetic pending photograph', media_kind: 'image', width: 480, height: 320, mime_type: 'image/svg+xml', status: 'pending' },
  { ...base, id: 'audio', title: 'Synthetic radio discussion', media_kind: 'audio', duration: 8, mime_type: 'audio/wav', status: 'indexed', passages: 2, has_audio: true },
];
const coverage = { total: 3, searchable: 2, omitted: 1, pending: 1, failed: 0, ineligible: 0, media_kind: null, mode: 'combined' };
const state: DesktopState = { version: 'synthetic-engine', models: ['embedding', 'transcription', 'generation'].map(id => ({ id, name: id, purpose: id, status: 'absent', size_bytes: 100 })),
  settings: { inference_mode: 'local', remote_url: '', remote_consent: false, remote_token_set: false }, processing_ready: false, pending_recordings: 1, job: { state: 'idle', queued: 0, completed: 0 },
  role_destinations: { transcription: { provider: 'local', transfers: [] }, embedding: { provider: 'local', transfers: [] }, generation: { provider: 'local', transfers: [] } }, history: [] };
const settings = { settings: {}, keys: {}, changes: [] } as unknown as SettingsState;
const calls: string[] = [];
const commands = new Set<(id: string) => void>();
let sourceActionsReady = false;
const respond = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

// Teaching bridge, present only for #teaching. `mode` sets how a removal ends: 'lose' commits it and then rejects the call
// (the engine restart ate the answer), 'fail' rejects and changes nothing, anything else answers normally.
const teachingState = { revision: 1, example: 'open' as 'open' | 'removed', project: 'library' as const, hidden: false, tried: [] as ('import' | 'models' | 'process' | 'retrieve' | 'research' | 'commands')[] };
const teachingMode = { mode: 'ok' };
const teaching = {
  state: async () => ({ ...teachingState }),
  change: async (request: { action: 'open' | 'remove' | 'hide' | 'show' | 'tried' }) => {
    calls.push('teaching.' + request.action);
    if (request.action === 'remove' && teachingMode.mode !== 'fail') { teachingState.example = 'removed'; teachingState.revision++; }
    if (teachingMode.mode !== 'ok') throw new Error("Error invoking remote method 'mediawell:teaching-change': Error: engine restarted");
    return { ...teachingState };
  },
};

window.archiveDesktop = {
  ...(location.hash.includes('teaching') ? { teaching } : {}),
  version: 'synthetic-renderer', shellState: async () => settings as SettingsState & { version: string },
  onShellChanged: () => () => {}, onCommand: listener => { commands.add(listener); return () => commands.delete(listener); },
  commandContext: async context => { sourceActionsReady = context.selected && context.available.includes('inspect'); },
  openSettings: async () => true, rebindCommand: async () => ({ ok: true }), frameCommand: async () => {}, chooseSources: async () => { calls.push('chooseSources'); return []; },
  saveExport: async () => ({ saved: true }), saveResearch: async () => ({ saved: true }),
  browse: {
    // A refusal or failure rejects like the real IPC call does, with Electron's wrapper around main's fixed text.
    openFolder: async () => {
      calls.push('browse.openFolder');
      const response = await realFetch('/__fixture/open');
      const body = await response.json();
      if (!response.ok) throw new Error(`Error invoking remote method 'mediawell:browse-open': BrowseRefused: ${body.detail}`);
      return body as BrowseOpenResult;
    },
    // Reconnecting a remembered folder fails the way a missing disk does.
    reconnect: async () => { calls.push('browse.reconnect'); throw new Error("Error invoking remote method 'mediawell:workspace-reconnect': BrowseRefused: The folder could not be opened."); },
    recoverPage: async () => ({ bindings: [], nextOffset: null }),
    close: async locationId => { calls.push('browse.close'); return (await realFetch('/__fixture/close?id=' + locationId)).json(); },
  },
  // Your vaults: the harness holds the list (/__fixture/vaults); opening one opens a synthetic folder in the simulated engine.
  vaults: {
    list: async () => { calls.push('vaults.list'); return (await realFetch('/__fixture/vaults')).json(); },
    open: async (vault: string) => {
      calls.push('vaults.open');
      const { vaults } = await (await realFetch('/__fixture/vaults')).json() as { vaults: VaultView[] };
      const found = vaults.find(entry => entry.vaultId === vault)!;
      const opened = await (await realFetch('/__fixture/open')).json() as BrowseOpenResult;
      if (!opened.opened) throw new Error('The synthetic folder did not open.');
      return { opened: true, released: [], searchable: false, vault: { ...found, folders: [{ ...found.folders[0], location: opened.location }] } };
    },
    close: async () => ({ closed: true, accessReleased: true }),
  } as unknown as VaultBridge,
};

// Client-side view of preview concurrency: a request is in flight from fetch() until its promise settles (response body read or aborted).
const previews = { inflight: 0, peak: 0, total: 0, aborted: 0 };
window.fetch = (async (input, options) => {
  const url = String(input);
  if (/^\/api\/browse\/items\/.+\/preview/.test(url)) {
    previews.inflight++; previews.total++; previews.peak = Math.max(previews.peak, previews.inflight);
    try { const response = await realFetch(input, options); await response.clone().blob(); return response; }
    catch (error) { previews.aborted++; throw error; }
    finally { previews.inflight--; }
  }
  if (url.startsWith('/api/browse/') || url.startsWith('/api/images/') || url.startsWith('/__fixture/')) return realFetch(input, options);
  const path = url.replace(/^\/api\//, '');
  calls.push(options?.method === 'POST' ? `POST ${path}` : path);
  if (path === 'recordings') return respond(rows);
  if (path === 'status' || path.startsWith('status?')) return respond({ recordings: rows.length, indexed: 2, coverage, errors: 0, duration: 8, indexed_duration: 8, passages: 3, visual_passages: 1, silent_recordings: 0, progress: { state: 'idle' } });
  if (path === 'desktop/state') return respond(state);
  if (path === 'research/results') return respond([]);
  if (/^recordings\/.+\/passages$/.test(path)) return respond([]);
  if (/^recordings\/.+\/source$/.test(path)) { const row = rows.find(r => r.id === decodeURIComponent(path.split('/')[1])) ?? rows[0]; return respond({ ...row, recording_id: row.id, start: null, end: null, text: '', has_frame: false, frame_url: null, media_url: '/api/images/' + row.id, sha256: 'a'.repeat(64) }); }
  return respond({ detail: `Unimplemented synthetic fixture: ${path}` }, 404);
}) as typeof fetch;

Object.assign(window, { mediaWellRepairFixture: { calls, previews, playback, teachingMode, get sourceActionsReady() { return sourceActionsReady; },
  setLibrary: (next: Recording[]) => { rows = next; }, command: (id: string) => commands.forEach(listener => listener(id)) } });
createRoot(document.getElementById('root')!).render(<App />);
// Start is the opening window. These checks cover the earlier Browse page, so they open it by its command as soon as the
// app has registered its command listener, unless the address asks for Start (#start) or the Folder screen (#folder, by Show folder).
const earlierBrowse = (listeners: Set<(id: string) => void>) => {
  if (location.hash.includes('start')) return;
  const command = location.hash.includes('folder') ? 'view-folder' : 'view-browse';
  const open = () => { if (listeners.size) listeners.forEach(listener => listener(command)); else requestAnimationFrame(open); };
  open();
};
earlierBrowse(commands);
