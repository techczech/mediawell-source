// Deterministic synthetic renderer fixture for Your vaults, New vault, the vault screen and the switcher, with a fake
// `archiveDesktop.vaults`. Never imported by the application entry. Open it with a hash:
//   #check            runs every assertion below and writes PASS or the failures into #result
//   #check-selection  runs only the Selection comparison checks
//   #check-explore    runs only the Explore replacement search checks
//   #<scene>          drives the real app to one drawn state and stops, for a screenshot
// Run from the repo root with `~/.local/bin/agent-run -- npm run test:renderer`.
// Scenes: first, normal, missing, newvault-empty, newvault-ready, newvault-changed, newvault-inside, newvault-taken,
//         vault-all, vault-one, vault-missing, vault-recordaway, vault-busy, switcher, switcher-few, switcher-missing,
//         files-raw, files-away, files-empty (Files with a fake `archiveDesktop.tasks`: record reads, captions, the way into work),
//         source-picture, source-document, source-audio, source-away (an opened item beside its readable record; ticket 16),
//         scope-selected, scope-changed (Choose files: five captured originals; one changed since they were chosen)
//         scope-retry (Choose files for a retry of two failed pictures, from Failed items)
//         playlist-add, organise-playlist, playlist-playing, playlist-changed, source-links (playlists and links; ticket 15)
import { useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import App from './session-app';
import type { SettingsState } from '@app-patterns/settings';
import type { VaultBridge, VaultView, VaultFolder, VaultOpened, Pick, AwayReason } from './vault-api';
import { usedWords, vaultAwayLine, awayWords, vaultPath } from './vault-api';
import type { EmbedCover, FindAnswer, FindRequest, ItemRecord, Organisation, OrganisationDraft, TaskBridge } from './tasks-api';
import { FindScreen } from './find-screen';
import { useBrowse } from './mediawell-browse-controller';
import { useVaultSession } from './vault-session';
import { forgetShared } from './playlists';
import { newVaultHint } from './new-vault-screen';
import { retryWords, scopeEntries } from './files-scope-review';
import './session-styles.css';
import './archive-desktop.css';

const settings = { settings: {}, keys: {}, changes: [] } as unknown as SettingsState;
const respond = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const art = (label: string, fill: string) => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320"><rect width="480" height="320" fill="${fill}"/><circle cx="240" cy="150" r="90" fill="#286758"/><text x="240" y="290" font-size="26" text-anchor="middle" fill="#2c3d3a">${label}</text></svg>`);
const hex = (n: number, width = 32) => n.toString(16).padStart(width, '0');
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

// ---- The fake store ----
type Spec = { id: number; name: string; used: number | null; folders: { name: string; path: string; disk: string | null; away?: AwayReason; items: number; names?: string[]; keptAt?: string }[]; record: { name: string; path: string; disk: string | null; away?: AwayReason } };
let specs: Spec[] = [];
let nextId = 100;
const reset = () => {
  specs = [
    { id: 1, name: 'Lecture archive', used: 0, folders: [{ name: 'Lectures 2024', path: '~/Documents/Teaching/Lectures 2024', disk: null, items: 14 }, { name: 'Lectures 2025', path: '~/Documents/Teaching/Lectures 2025', disk: null, items: 10 }, { name: 'Seminar recordings', path: '/Volumes/example/private-path Archive/Seminars', disk: 'Seagate Archive', items: 8 }], record: { name: 'Lecture archive record', path: '~/Documents/Teaching/Lecture archive record', disk: null } },
    { id: 2, name: 'AI talks 2026', used: 1, folders: [{ name: 'Talks', path: '~/Talks', disk: null, items: 6 }, { name: 'Slides', path: '~/Slides', disk: null, items: 4 }], record: { name: 'AI talks 2026 record', path: '~/AI talks 2026 record', disk: null } },
    { id: 3, name: 'Family photos', used: 14, folders: [{ name: 'Photos', path: '/Volumes/example/private-path Disk/Photos', disk: 'Photo Disk', items: 9 }], record: { name: 'Family photos record', path: '/Volumes/example/private-path Disk/Family photos record', disk: 'Photo Disk' } },
  ];
};
const view = (spec: Spec): VaultView => ({
  vaultId: hex(spec.id), name: spec.name, createdAt: ago(30), lastOpenedAt: spec.used === null ? null : ago(spec.used), localOnly: true,
  folders: spec.folders.map((folder, index): VaultFolder => ({ folderId: hex(spec.id * 1000 + index), name: folder.name, displayPath: folder.path, disk: folder.disk, keptAt: folder.keptAt, ...(folder.away ? { state: 'away', reason: folder.away } : { state: 'available' }) })),
  record: { name: spec.record.name, displayPath: spec.record.path, disk: spec.record.disk, ...(spec.record.away ? { state: 'away' as const, reason: spec.record.away } : { state: 'available' as const }) },
});
const family = () => specs.find(spec => spec.id === 3)!;

// ---- Fake engine: locations and items ----
const locations = new Map<string, { name: string; path: string; items: number; serial: number; names?: string[] }>();
const KINDS = ['image', 'video', 'document', 'audio', 'image', 'image'] as const;
const KIND_OF: Record<string, (typeof KINDS)[number]> = { jpg: 'image', wav: 'audio', mp4: 'video', pdf: 'document', pptx: 'document' };
const itemOf = (locationId: string, serial: number, n: number) => {
  const named = locations.get(locationId)!.names?.[n];
  const kind = named ? KIND_OF[named.split('.').pop()!] : KINDS[n % KINDS.length];
  return { locationId, itemId: hex(serial * 1000 + n), revision: hex(n + 1, 64), name: named ?? `${locations.get(locationId)!.name} ${kind === 'image' ? 'picture' : kind} ${n + 1}.${kind === 'image' ? 'jpg' : kind === 'video' ? 'mp4' : kind === 'audio' ? 'm4a' : 'pdf'}`, folder: '', kind,
    availability: 'available', sizeBytes: (named ? coverPdfs.get(named)?.length : undefined) ?? (named === 'Notes.pdf' ? madePdf.length : 2000 + n), width: kind === 'image' ? 480 : null, height: kind === 'image' ? 320 : null, duration: kind === 'video' ? 3125 : kind === 'audio' ? 1700 : null, catalogueId: null, previewState: kind === 'image' ? 'not-prepared' : 'unsupported' };
};
const stateOf = (id: string) => { const l = locations.get(id)!; return { locationId: id, engineEpoch: 'epoch-1', name: l.name, displayPath: l.path, discovery: 'complete', inventoryComplete: true, foundCount: l.items, foundBytes: l.items * 2000, skipped: 0, limitReached: false }; };

// ---- The fake vaults bridge, recording its calls ----
const calls: string[] = [];
const faults = { busyGrant: false, refuseCreate: '' as string, openFails: false, listFails: false, relocateTo: '' };
let pickSeq = 0;
const picks = new Map<string, Pick>();
const issue = (name: string, path: string, disk: string | null): Pick => { const pick = hex(++pickSeq + 5000); const value = { pick, name, displayPath: path, disk }; picks.set(pick, value); return value; };
let nextFolderChoice: Pick[] = [];
let nextRecordChoice: Pick | null = null;
const refuse = (text: string) => new Error(`Error invoking remote method 'mediawell:vault': BrowseRefused: ${text}`);

let copyMode: 'fits' | 'full' = 'fits';
let copied = 0;
let copyPaused = false;
let fullCheck = false;
let copyJob = 0;
const vaults: VaultBridge = {
  keepCopyPlan: async () => ({ total: 4, needed: 8000, free: copyMode === 'full' ? 4000 : 16000 }),
  keepCopyStart: async (_vault, _folder, target) => { calls.push(`keepCopy:${target ?? 'library'}`); copied = 0; copyPaused = false; return { id: `copy-job-${++copyJob}` }; },
  keepCopyStatus: async id => id.startsWith('update-job-') && copied > 0
    ? { state: 'complete', vaultId: hex(1), keptAside: ['Kept Photos picture 1 (edited copy).jpg'], checkMode: fullCheck ? 'every-file' : 'quick' }
    : copyPaused ? { state: 'failed', detail: 'The copy was paused. Resume to start the copy again.' }
    : { state: 'copying', files: Math.min(++copied, 4), total: 4, needed: 8000, bytes: Math.min(copied, 4) * 2000 },
  keepCopyPause: async () => { calls.push('pauseCopy'); copyPaused = true; },
  keepCopyUpdatePlan: async () => ({ total: 2, needed: 4000, free: 16000, keptBytes: 8000 }),
  keepCopyUpdate: async (_vault, _folder, checkEveryFile) => { fullCheck = !!checkEveryFile; calls.push('updateCopy'); copied = 0; copyPaused = false; return { id: `update-job-${++copyJob}` }; },
  keepCopyRemove: async () => {
    calls.push('removeCopy');
    const detached = specs[0].folders.some(folder => folder.keptAt && folder.away);
    specs[0].folders = specs[0].folders.filter(folder => !folder.keptAt);
    return detached ? { removed: true, detachedOnly: true } : { removed: true };
  },
  list: async () => { calls.push('list'); if (faults.listFails) throw refuse('Your saved vaults could not be read. MultiWell has not changed them.'); return { vaults: [...specs].sort((a, b) => (a.used ?? 1e9) - (b.used ?? 1e9)).map(view) }; },
  chooseFolders: async () => { calls.push('chooseFolders'); const found = nextFolderChoice; nextFolderChoice = []; return { chosen: found.length > 0, picks: found }; },
  chooseRecordFolder: async () => { calls.push('chooseRecordFolder'); const found = nextRecordChoice; nextRecordChoice = null; return found ? { chosen: true as const, ...found } : { chosen: false as const }; },
  suggestRecordFolder: async (name, tokens) => {
    calls.push(`suggest:${name}:${tokens.length}`);
    const first = picks.get(tokens[0])!;
    const parent = first.displayPath.replace(/\/[^/]+$/, '');
    return { suggestion: issue(`${name || 'Vault'} record`, `${parent}/${name || 'Vault'} record`, first.disk), existing: null };
  },
  create: async (name, tokens, record) => {
    calls.push(`create:${name}:${tokens.length}:${picks.get(record)!.displayPath}`);
    if (faults.refuseCreate) throw refuse(faults.refuseCreate);
    const spec: Spec = { id: nextId++, name, used: null, folders: tokens.map(token => ({ ...picks.get(token)!, path: picks.get(token)!.displayPath, items: 5 })), record: { name: picks.get(record)!.name, path: picks.get(record)!.displayPath, disk: picks.get(record)!.disk } };
    specs.push(spec);
    return { ...view(spec), durabilityUnconfirmed: true as const };
  },
  rename: async (id, name) => { calls.push(`rename:${name}`); const spec = specs.find(s => hex(s.id) === id)!; spec.name = name; return { vaultId: id, name }; },
  addFolders: async (id, tokens) => { calls.push(`addFolders:${tokens.length}`); const spec = specs.find(s => hex(s.id) === id)!; spec.folders.push(...tokens.map(token => ({ ...picks.get(token)!, path: picks.get(token)!.displayPath, items: 3 }))); return view(spec); },
  relocateFolder: async (id, folder) => {
    calls.push('relocateFolder');
    const spec = specs.find(s => hex(s.id) === id)!;
    const entry = spec.folders[Number(BigInt('0x' + folder) % 1000n)];
    if (!faults.relocateTo) return { relocated: false as const };
    Object.assign(entry, { away: undefined, path: faults.relocateTo, disk: null });
    return { relocated: true as const, accessReleased: true, vault: view(spec) };
  },
  removeFolder: async () => ({ removed: true as const, accessReleased: true }),
  remove: async id => { calls.push('remove'); specs = specs.filter(s => hex(s.id) !== id); return { removed: true as const, accessReleased: false }; },
  setLocalOnly: async (id, value) => { calls.push(`setLocalOnly:${value}`); return { vaultId: id, localOnly: value }; },
  setRecordFolder: async (id, pick) => { calls.push('setRecordFolder'); const spec = specs.find(s => hex(s.id) === id)!; const choice = picks.get(pick)!; spec.record = { name: choice.name, path: choice.displayPath, disk: choice.disk }; return view(spec); },
  open: async id => {
    calls.push(`open:${id.slice(-3)}`);
    if (faults.openFails) throw refuse('Start MultiWell and prepare its engine before opening a vault.');
    const chosen = specs.find(s => hex(s.id) === id)!;
    const keptIndex = chosen.id === 3 && chosen.folders[0].away === 'not-connected'
      ? specs[0].folders.findIndex(folder => folder.keptAt) : -1;
    const spec = keptIndex >= 0 ? specs[0] : chosen;
    spec.used = 0;
    const v = view(spec);
    const folders = v.folders.map((folder, index) => {
      if (folder.state === 'away') return { ...folder, location: null };
      if (faults.busyGrant && index === 0) return { ...folder, state: 'away' as const, reason: 'try-again' as const, location: null };
      const key = hex(spec.id * 10 + index + 500);
      locations.set(key, { name: spec.folders[index].name, path: spec.folders[index].path, items: spec.folders[index].items, serial: spec.id * 10 + index, names: spec.folders[index].names });
      return { ...folder, location: stateOf(key) };
    });
    return { opened: true, ...(keptIndex < 0 ? {} : { copyFallback: { folderId: folders[keptIndex].folderId, disk: 'Photo Disk' } }), released: spec.id === 2 ? [hex(3)] : [], searchable: true, vault: { ...v, folders } } as VaultOpened;
  },
  close: async () => ({ closed: true as const, accessReleased: true }),
};

window.archiveDesktop = {
  version: 'synthetic-renderer', shellState: async () => settings as SettingsState & { version: string },
  onShellChanged: () => () => {}, onCommand: () => () => {}, commandContext: async () => {}, openSettings: async section => { calls.push(`settings:${section}`); return true; },
  rebindCommand: async () => ({ ok: true }), frameCommand: async () => {}, chooseSources: async () => [], saveExport: async () => ({ saved: true }), saveResearch: async () => ({ saved: true }),
  browse: { openFolder: async () => ({ opened: false as const }), close: async (locationId: string) => ({ locationId, revoked: true }) },
  vaults,
};

const rendererFetch = window.fetch.bind(window);
window.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
  const url = String(input);
  // The fake engine owns API calls. PDF.js still reads the fonts and decoding assets of this build.
  if (url.startsWith(new URL('pdfjs/', document.baseURI).href)) return rendererFetch(input, options);
  let m = url.match(/^\/api\/browse\/locations\/([0-9a-f]{32})\/items/);
  if (m) { const l = locations.get(m[1]); if (!l) return respond({ detail: 'Unknown folder.' }, 404); return respond({ locationId: m[1], engineEpoch: 'epoch-1', items: Array.from({ length: l.items }, (_, n) => itemOf(m![1], l.serial, n)), cursor: null, foundCount: l.items, discovery: 'complete', inventoryComplete: true }); }
  m = url.match(/^\/api\/browse\/locations\/([0-9a-f]{32})\/availability/);
  if (m) return respond({ locationId: m[1], engineEpoch: 'epoch-1', root: files.away.has(m[1]) ? 'unavailable' : 'available' });
  m = url.match(/^\/api\/browse\/locations\/([0-9a-f]{32})$/);
  if (m) return locations.has(m[1]) ? respond(stateOf(m[1])) : respond({ detail: 'Unknown folder.' }, 404);
  const cover = coverFetch(url);
  if (cover) return cover;
  const evidence = await sourceFetch(url, options?.signal);
  if (evidence) return evidence;
  if (/^\/api\/browse\/items\/.+\/preview/.test(url)) return new Response(decodeURIComponent(art('preview', '#cfdfdf').replace('data:image/svg+xml,', '')), { headers: { 'Content-Type': 'image/svg+xml' } });
  if (/^\/api\/browse\/workspaces/.test(url)) return respond({ workspaces: [], nextOffset: null });
  const path = url.replace(/^\/api\//, '');
  if (path === 'recordings') return respond([]);
  if (path === 'status' || path.startsWith('status?')) return respond({ recordings: 0, indexed: 0, coverage: { total: 0, searchable: 0, omitted: 0, pending: 0, failed: 0, ineligible: 0, media_kind: null, mode: 'combined' }, errors: 0, duration: 0, indexed_duration: 0, passages: 0, visual_passages: 0, silent_recordings: 0, progress: { state: 'idle' } });
  if (path === 'desktop/state') return respond({ version: 'synthetic-engine', models: [], settings: { inference_mode: 'local', remote_url: '', remote_consent: false, remote_token_set: false }, processing_ready: false, pending_recordings: 0, job: { state: 'idle', queued: 0, completed: 0 }, role_destinations: {}, history: [] });
  if (path === 'research/results') return respond([]);
  return respond({ detail: `Unimplemented synthetic fixture: ${path}` }, 404);
}) as typeof fetch;

// ---- Files: a fake `archiveDesktop.tasks`, installed only for the Files scenes and section ----
// The vault My pics, with one folder, Pictures; paths are the folder's id and the name, as the engine names them.
const PICS = 4, PICS_FOLDER = hex(PICS * 1000), PICS_KEY = hex(PICS * 10 + 500);
const PICS_NAMES = ['Canal-01.jpg', 'Street-02.jpg', 'Interview-01.wav', 'Notes.pdf', 'Canal-02.jpg', 'Workshop.pptx'];
const PICS_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  wav: 'audio/wav',
  pdf: 'application/pdf',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const picsPath = (name: string) => `${PICS_FOLDER}/${name}`;
const recordHolds = new Map<string, Promise<void>>();
const recordRequests: { vault: string; path: string }[] = [];
const reviewRequests: { vault: string; taskId: string }[] = [];
const files = { away: new Set<string>(), running: false, failed: false, canalSucceeded: false, legacyWaiting: false, items: PICS_NAMES.length, records: {} as Record<string, ItemRecord>, calls: [] as string[] };
const bare = (path: string): ItemRecord => ({ path, kind: 'image', original: 'available', accepted: [], pending: 0, tags: { person: [], machine: [] }, notes: '', revision: null });
const described = (path: string): ItemRecord => ({ ...bare(path), revision: 'f'.repeat(64), fingerprint: 'a'.repeat(64), pending: 1, pendingTasks: [{ taskId: 'describe-pictures', count: 1 }],
  accepted: [{ field: 'description', text: 'A footbridge crosses a canal. Writing is too small to read.', model: 'Qwen2.5-VL 3B', provider: null, instructionVersion: 'describe-pictures.1', generatedAt: '2026-11-10T09:00:00Z' },
    { field: 'tags', text: 'bridge, canal', model: 'Qwen2.5-VL 3B', provider: null, instructionVersion: 'list-topics.1', generatedAt: '2026-11-10T09:01:00Z' }],
  tags: { person: ['my walk'], machine: ['bridge', 'canal'] }, notes: 'Taken on the towpath.' });
const picsSpec = (items = PICS_NAMES.length): Spec => ({ id: PICS, name: 'My pics', used: 0, folders: [{ name: 'Pictures', path: '~/Pictures/My pics', disk: null, items, names: PICS_NAMES }], record: { name: 'My pics record', path: '~/Pictures/My pics record', disk: null } });
const runningTask = { id: 'describe-pictures', name: 'Describe pictures', instruction: 'Describe it.', scope: { type: 'kind', kinds: ['image'] }, schedule: 'manual', review: true, created_at: '2026-11-10', version: 1,
  model: { source: 'multiwell', id: 'generation' }, output: { kind: 'description', field: 'description' },
  lastRun: { runId: 'run1', taskId: 'describe-pictures', mode: 'run', state: 'running', reason: null, review: true, total: 65, done: 12, skipped: 0, failed: 0, remaining: 53, sent: null, createdAt: '2026-11-10', finishedAt: null } };
// A finished run of the same task that failed on two pictures, one with a reason and one without (ticket 05).
const failedTask = { ...runningTask, lastRun: { ...runningTask.lastRun, runId: 'run-failed', state: 'finished', total: 2, done: 0, failed: 2, remaining: 0, finishedAt: '2026-11-10T10:00:00Z' }, outstandingFailed: 2 };
const FAILED = [{ path: picsPath('Canal-01.jpg'), kind: 'image', reason: 'The model could not read this one.' }, { path: picsPath('Street-02.jpg'), kind: 'image', reason: null }];
const outstanding = () => files.canalSucceeded ? FAILED.slice(1) : FAILED;
const noSearch = () => ({ kinds: {}, total: { items: files.items, embedded: 0, changed: 0, waiting: files.items, places: 0, words: 0 }, removed: 0, compatible: true });
const namesWalk = { holding: false, started: false, request: undefined as string | undefined, cancelled: [] as string[], finish: () => {} };
const tasksFake = {
  list: async () => files.running ? [runningTask] : files.failed ? [failedTask] : files.legacyWaiting ? [{ ...runningTask, lastRun: null }] : [],
  failures: async (_vault: string, _run: string, offset = 0, reason?: string | null | (string | null)[]) => ({ failures: offset ? [] : FAILED.filter(row => reason === undefined || (Array.isArray(reason) ? reason : [reason]).includes(row.reason)) }),
  failureReasons: async () => [{ reason: 'The model could not read this one.', count: 1 }, { reason: null, count: 1 }],
  outstandingFailures: async (_vault: string, _task: string, offset = 0) => { files.calls.push('outstandingFailures'); return { failures: offset ? [] : outstanding() }; },
  outstandingReasons: async () => outstanding().map(({ reason }) => ({ reason, count: 1 })),
  retryItems: async (_vault: string, task: string, run: string, paths: string[]) => { files.calls.push(`retryItems:${task}:${run}:${paths.map(path => path.split('/').pop()).join('+')}`); return { ...failedTask.lastRun, runId: 'run-retry', state: 'starting', total: paths.length, failed: 0 }; },
  coverage: async () => ({ kinds: { image: { items: 2, recorded: 0, fields: {}, waiting: Number(files.legacyWaiting), waitingBy: files.legacyWaiting ? { 'describe-pictures': 1 } : {} } }, unreadable_records: 0 }),
  models: async () => ({ models: [], states: {} }),
  searchCoverage: async () => noSearch(),
  searchPlan: async () => ({ blocked: null, model: { name: 'Recording search', status: 'ready', sizeBytes: 0, downloadBytes: 0 }, items: 6, toDo: {}, coverage: noSearch(), time: { measured: false, items: 6 }, runs: 'this-mac', leaves: false, rebuild: { needed: false, vectors: 0, cost: '' } }),
  searchReadiness: async () => ({ blocked: null, model: { name: 'Recording search', status: 'ready', sizeBytes: 0, downloadBytes: 0 } }),
  // As the engine answers once main sends the stored folders: an away folder's record is read, its original is not reached.
  itemRecord: async (vault: string, path: string, page?: number) => {
    recordRequests.push({ vault, path });
    files.calls.push(`itemRecord:${path.split('/').pop()}${page == null ? '' : '#' + page}`);
    const record = files.records[path] ?? bare(path);
    const found = { ...record, accepted: record.accepted.filter(entry => !entry.recognition?.page || entry.recognition.page === page) };
    const held = recordHolds.get(path);
    if (held) await held;
    return files.away.size ? { ...found, original: 'away', checked: false } : { ...found, checked: true }; },
  // Triage asks for the queue of one task: the fake answers an empty page and remembers which task it was.
  reviewItems: async (vault: string, taskId: string) => { reviewRequests.push({ vault, taskId }); files.calls.push(`reviewItems:${taskId}`); return { items: [], nextOffset: null, unreadable: 0 }; },
  find: async (vaults: string[], request: { query?: string; method?: string; searchId?: string }) => {
    files.calls.push(`find:${request.query}:${request.method ?? 'meaning'}`);
    if (request.method === 'names' && namesWalk.holding) {
      namesWalk.request = request.searchId;
      await new Promise<void>(resolve => { namesWalk.finish = resolve; namesWalk.started = true; });
    }
    return sourceHits(vaults, request.method);
  },
  cancelFind: async (id: string) => { namesWalk.cancelled.push(id); },
  recordStates: async (_vault: string, paths: string[]) => {
    files.calls.push(`recordStates:${paths.length}`);
    return Object.fromEntries(paths.map(path => [path, files.records[path] ? { fields: files.records[path].accepted.map(entry => entry.field), pending: files.records[path].pending } : { fields: [], pending: 0 }]));
  },
} as unknown as TaskBridge;
const withTasks = (on: boolean) => { const desk = window.archiveDesktop as unknown as { tasks?: TaskBridge }; if (on) desk.tasks = tasksFake; else delete desk.tasks; };
const resetFiles = () => { files.away.clear(); files.running = false; files.failed = false; files.canalSucceeded = false; files.legacyWaiting = false; recordRequests.length = 0; reviewRequests.length = 0; files.items = PICS_NAMES.length; files.records = {}; files.calls.length = 0; Object.assign(org, { entries: [], revision: null, n: 0 }); org.saves.length = 0; forgetShared(); };

// ---- Playlists and links (ticket 15): the vault's saved organisation, answered as the engine answers it ----
const org = { entries: [] as Organisation[], revision: null as string | null, n: 0, saves: [] as { entry: OrganisationDraft; revision: string | null }[] };
const STALE_ORG = 'Your saved organisation changed since it was shown, so nothing was saved. Reload it and try again.';
const orgRefused = (verb: string, why: string) => new Error(`Error invoking remote method 'mediawell:task-${verb}': BrowseRefused: ${why}`);
Object.assign(tasksFake, {
  organisations: async () => {
    files.calls.push('organisations');
    const selection_states = Object.fromEntries(org.entries.filter(entry => entry.type === 'selection')
      .map(entry => [entry.id, entry.items?.map(() => 'available')]));
    return { entries: structuredClone(org.entries), revision: org.revision, selection_states };
  },
  saveOrganisation: async (_vault: string, entry: OrganisationDraft, revision: string | null) => {
    org.saves.push({ entry: structuredClone(entry), revision }); await delay(20);
    if (revision !== org.revision) throw orgRefused('saveOrganisation', STALE_ORG);
    // As the engine does: an item without a fingerprint takes its record's; one with no record is refused.
    const items = entry.items?.map(item => {
      if (item.fingerprint) return item;
      const fingerprint = files.records[item.path]?.fingerprint;
      if (!fingerprint) throw orgRefused('saveOrganisation', `${item.path.split('/').pop()} has no record yet, so it cannot be kept here.`);
      return { path: item.path, fingerprint, ...(item.place ? { place: item.place } : {}) };
    });
    if (entry.type === 'link' && items?.length !== 2) throw orgRefused('saveOrganisation', 'A link joins two places in the sources.');
    const at = entry.id ? org.entries.findIndex(old => old.id === entry.id) : -1;
    const made = { ...entry, ...(items ? { items } : {}), id: entry.id ?? hex(org.entries.length + 1, 16), created_at: at >= 0 ? org.entries[at].created_at : '2026-11-11T09:00:00Z', updated_at: `2026-11-11T09:${String(org.n).padStart(2, '0')}:00Z` } as Organisation;
    if (at >= 0) org.entries[at] = made; else org.entries.push(made);
    org.revision = `r${++org.n}`;
    return { entries: structuredClone(org.entries), revision: org.revision, entry: structuredClone(made) };
  },
  removeOrganisation: async (_vault: string, id: string, revision: string | null) => {
    if (revision !== org.revision) throw orgRefused('removeOrganisation', STALE_ORG);
    org.entries = org.entries.filter(entry => entry.id !== id); org.revision = `r${++org.n}`;
    return { entries: structuredClone(org.entries), revision: org.revision };
  },
});
const intoPics = async (items = PICS_NAMES.length) => { withTasks(true); files.items = items; specs.push(picsSpec(items)); await refreshHome(); await home(); await until(() => byText('.vs-card b', 'My pics'), 'My pics card'); await click('.vs-card', 'My pics', false); await until(() => q('.vf-namebtn'), 'the vault screen'); };
const tile = (name: string) => byText('.mw-tile strong', name)?.closest('button') as HTMLElement | undefined;
/** Command-click: selects without opening the original, so the inspector shows it. */
const pick = async (name: string) => { (await until(() => tile(name), name)).dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })); await until(() => q('.fr-inspector'), 'the Files inspector'); };
const selectInFiles = async (name: string) => {
  const close = q('.fr-inspector button[aria-label="Close inspector"]');
  if (close) {
    close.click();
    await until(() => !q('.fr-inspector'), 'the previous Files selection clears');
  }
  await pick(name);
  await until(() => text('.fr-inspector h3') === name, `${name} is the single selected original`);
};
/** Choose files with five originals of My pics, from the Files inspector. */
const SCOPE_NAMES = ['Canal-01.jpg', 'Canal-02.jpg', 'Street-02.jpg', 'Interview-01.wav', 'Notes.pdf'];
const intoScope = async () => {
  await intoPics();
  for (const name of SCOPE_NAMES) await pick(name);
  await click('.fr-actions button', 'Process selected files');
  await until(() => q('[data-scope]'), 'Choose files');
};
/** Failed items of My pics with both rows checked. */
const checkFailedRows = async () => {
  files.failed = true;
  await intoPics();
  await click('.vf-places button', 'Process and triage');
  (await until(() => { const b = byText('.pt-row button', 'See 2 failures') as HTMLButtonElement | undefined; return b && !b.disabled && b; }, 'See 2 failures')).click();
  await until(() => all('[data-failure-row]').length === 2, 'the failed items');
  for (const box of all('[data-failure-row] input')) { (box as HTMLInputElement).click(); await delay(30); }
};
const intoRetry = async () => {
  await checkFailedRows();
  await click('[data-retry-confirm]', 'Review selected retry');
  await until(() => q('[data-scope]'), 'Choose files for the retry');
};
const scopeBox = (name: string) => all('[data-scope-item]').find(row => row.querySelector('label span')?.textContent === name);
const scopeTick = async (name: string) => { (scopeBox(name)!.querySelector('input') as HTMLInputElement).click(); await delay(30); };

// ---- Opening an item (ticket 16): a real PDF and a silent recording for the viewers, and Explore results with anchors ----
// Notes.pdf is five made-up pages; Interview-01.wav plays a silent tone from memory, so the moment 12:40 can be reached.
const MOMENT = 760, PAGE = 3;
const makePdf = (first = '', pages = 5) => {
  const objects = ['<</Type/Catalog/Pages 2 0 R>>', `<</Type/Pages/Kids[${Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(' ')}]/Count ${pages}>>`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>'];
  for (let page = 1; page <= pages; page++) {
    const words = (page === 1 ? first : '') + `BT /F1 26 Tf 72 760 Td (Field notes) Tj ET BT /F1 14 Tf 72 720 Td (Made-up words on page ${page} of five.) Tj ET`;
    objects.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F1 3 0 R>>>>/Contents ${4 + (page - 1) * 2 + 1} 0 R>>`, `<</Length ${words.length}>>\nstream\n${words}\nendstream`);
  }
  let out = '%PDF-1.7\n';
  const offsets = objects.map((body, index) => { const at = out.length; out += `${index + 1} 0 obj\n${body}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
};
const madePdf = makePdf();
const coverPdfs = new Map([
  ['Red.pdf', makePdf('1 0 0 rg 0 0 595 842 re f 0 g\n', 2)],
  ['Blue.pdf', makePdf('0 0 1 rg 0 0 595 842 re f 0 g\n', 3)],
  ['Broken.pdf', '%PDF-1.7\nNo pages here.'],
  ['Missing.pdf', madePdf],
]);
const coverReads = new Set<string>();
let coverChanged = false;
function coverFetch(url: string) {
  const path = url.match(/^\/api\/browse\/items\/([0-9a-f]{32})\/([0-9a-f]{32})(\/read)?\?/);
  const folder = path && locations.get(path[1]);
  if (!path || !folder || folder.name !== 'Cover samples') return null;
  const index = Number(BigInt('0x' + path[2]) - BigInt(folder.serial * 1000));
  const row = itemOf(path[1], folder.serial, index);
  const bytes = coverPdfs.get(row.name);
  if (!bytes) return null;
  const availability = row.name === 'Missing.pdf' ? 'missing' : row.name === 'Red.pdf' && coverChanged ? 'changed' : 'available';
  if (!path[3]) return respond({ ...row, availability });
  coverReads.add(row.name);
  if (availability !== 'available') return respond({ detail: 'The source is no longer available.' }, 409);
  const query = new URLSearchParams(url.split('?')[1]), offset = Number(query.get('offset'));
  const part = bytes.slice(offset, offset + Number(query.get('length')));
  return respond({ ...row, mime: 'application/pdf', offset, length: part.length, sizeBytes: bytes.length, eof: offset + part.length >= bytes.length, data: btoa(part) });
}
let silence: string | null = null;
const silentWav = () => {
  if (silence) return silence;
  const rate = 8000, samples = 1700 * rate, bytes = new ArrayBuffer(44 + samples), view = new DataView(bytes);
  const tag = (at: number, word: string) => [...word].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  tag(0, 'RIFF'); view.setUint32(4, 36 + samples, true); tag(8, 'WAVE'); tag(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true); tag(36, 'data'); view.setUint32(40, samples, true);
  new Uint8Array(bytes, 44).fill(128);
  return silence = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
};
// The player asks the engine's content route; here that address plays the silent recording instead.
const mediaSrc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!;
Object.defineProperty(HTMLMediaElement.prototype, 'src', { configurable: true, get() { return mediaSrc.get!.call(this); }, set(value: string) { mediaSrc.set!.call(this, /\/api\/browse\/items\/.+\/content/.test(value) ? silentWav() : value); } });
const picsItem = (url: string) => {
  const match = url.match(/^\/api\/browse\/items\/([0-9a-f]{32})\/([0-9a-f]{32})[/?]/);
  const location = locations.get(PICS_KEY);
  if (match?.[1] !== PICS_KEY || !location) return null;
  const index = Number(BigInt('0x' + match[2]) - BigInt(location.serial * 1000));
  return index >= 0 && index < location.items ? itemOf(PICS_KEY, location.serial, index) : null;
};
let linkInterviewTranscript = true;
const TRANSCRIPT = '[12:20] Interviewer: Where was the footbridge?\n[12:40] Speaker: Near the second lock, I think, but I am not sure.\n[13:05] Interviewer: And the boats?';
/** A made-up picture of a canal and a footbridge, as the JPEG the engine's preview route sends. */
let canal: Promise<Blob> | null = null;
const canalJpeg = () => canal ??= new Promise<Blob>(resolve => {
  const board = document.createElement('canvas'); board.width = 960; board.height = 640;
  const pen = board.getContext('2d')!;
  pen.fillStyle = '#dbe8dd'; pen.fillRect(0, 0, 960, 640);
  pen.fillStyle = '#90afa3'; pen.beginPath(); pen.moveTo(0, 330); pen.lineTo(160, 200); pen.lineTo(340, 300); pen.lineTo(520, 130); pen.lineTo(960, 280); pen.lineTo(960, 640); pen.lineTo(0, 640); pen.fill();
  pen.fillStyle = '#7fa6b5'; pen.beginPath(); pen.moveTo(280, 640); pen.lineTo(480, 330); pen.lineTo(700, 640); pen.fill();
  pen.lineCap = 'round'; pen.strokeStyle = '#59645c'; pen.lineWidth = 46; pen.beginPath(); pen.moveTo(150, 470); pen.quadraticCurveTo(480, 150, 820, 460); pen.stroke();
  pen.strokeStyle = '#e4cc9d'; pen.lineWidth = 22; pen.beginPath(); pen.moveTo(160, 410); pen.quadraticCurveTo(480, 100, 820, 400); pen.stroke();
  board.toBlob(blob => resolve(blob!), 'image/jpeg', 0.85);
});
let pdfReads = 0;
let holdSelectionInspection: ((name: string, signal: AbortSignal) => Promise<void>) | null = null;
async function sourceFetch(url: string, signal?: AbortSignal | null): Promise<Response | null> {
  const item = picsItem(url);
  if (!item) return null;
  if (/\/preview/.test(url) && /\.jpg$/.test(item.name)) return new Response(await canalJpeg(), { headers: { 'Content-Type': 'image/jpeg' } });
  const ref = { locationId: item.locationId, itemId: item.itemId, revision: item.revision };
  if (/^\/api\/browse\/items\/[^/]+\/[^/?]+\?revision=/.test(url)) {
    const sourceStamp = FP[picsPath(item.name)];
    if (holdSelectionInspection && signal) {
      const hold = holdSelectionInspection;
      holdSelectionInspection = null;
      await hold(item.name, signal);
    }
    return respond({ ...item, mime: PICS_MIME[item.name.split('.').pop()!], sourceStamp });
  }
  if (/\/read\?/.test(url) && item.name === 'Notes.pdf') {
    pdfReads++;
    const query = new URLSearchParams(url.split('?')[1]), offset = Number(query.get('offset')), part = madePdf.slice(offset, offset + Number(query.get('length')));
    return respond({ ...ref, mime: 'application/pdf', offset, length: part.length, sizeBytes: madePdf.length, eof: offset + part.length >= madePdf.length, data: btoa(part) });
  }
  const link = { target: ref, text: { locationId: item.locationId, itemId: hex(1, 32), revision: hex(1, 64), name: 'Interview-01 transcript.txt', folder: null, locationName: 'Pictures' }, origin: 'associated-source-text', confirmedBy: 'person', remembered: true, linkedAt: '2026-11-10T09:00:00Z', availability: 'available' };
  if (/\/association\?/.test(url)) return respond({ target: ref, association: item.name === 'Interview-01.wav' && linkInterviewTranscript ? link : null });
  if (/\/associated-text\?/.test(url) && item.name === 'Interview-01.wav') return respond({ association: link, mime: 'text/plain', text: TRANSCRIPT });
  return null;
}
let recognisedPage: ItemRecord['accepted'][number] | null = null;
const sourceHits = (vaults: string[], method?: string) => ({ ...(method === 'words' ? { method: 'words', terms: ['canal', 'lock'] } : {}),
  vaults: vaults.map(vault_id => ({ vault_id, searched: true, kinds: { pdf: { items: 1, places: 5 }, audio: { items: 1, places: 3 } }, ...(method === 'words' ? { words: { records: 3, fields: { 'record:description': 1 }, places: 5, passages: 3 } } : {}) })),
  hits: [{ id: 'h1', vault_id: hex(PICS), path: picsPath('Notes.pdf'), name: 'Notes.pdf', kind: 'pdf', text: method === 'words' && recognisedPage ? recognisedPage.text : 'Made-up words on page 3 of five.', place: { page: PAGE }, score: 0.8,
      ...(method === 'words' && recognisedPage ? { match: { source: 'record:read_text', offsets: [[0, 4]], readingRevision: recognisedPage.recognition?.record_entry } } : {}) },
    { id: 'h2', vault_id: hex(PICS), path: picsPath('Interview-01.wav'), name: 'Interview-01.wav', kind: 'audio', text: 'Near the second lock, I think, but I am not sure.', place: { start: MOMENT, end: MOMENT + 20 }, score: 0.7 }] });
const audioRecord = (path: string): ItemRecord => ({ ...bare(path), kind: 'audio', revision: 'e'.repeat(64), fingerprint: 'c'.repeat(64),
  accepted: [{ field: 'summary', text: 'Two people talk about a canal walk and where a footbridge was.', model: 'Gemma 3 4B', provider: null, instructionVersion: 'summarise-recordings.2', generatedAt: '2026-11-09T15:00:00Z' }],
  tags: { person: ['oral history'], machine: ['canal', 'interview'] }, notes: '' });
const docRecord = (path: string): ItemRecord => ({ ...bare(path), kind: 'pdf', revision: 'd'.repeat(64), fingerprint: 'b'.repeat(64), pending: 2, pendingTasks: [{ taskId: 'read-scans', count: 2 }],
  accepted: [{ field: 'scanned-text', text: 'Field notes. Made-up words on five pages.', model: 'GPT-4.1 mini', provider: 'OpenAI', instructionVersion: 'read-scans.1', generatedAt: '2026-11-08T12:00:00Z' }],
  tags: { person: [], machine: ['notes'] }, notes: 'Page 3 has the lock numbers.' });
const plantSources = () => {
  files.records[picsPath('Canal-01.jpg')] = described(picsPath('Canal-01.jpg'));
  files.records[picsPath('Notes.pdf')] = docRecord(picsPath('Notes.pdf'));
  files.records[picsPath('Interview-01.wav')] = audioRecord(picsPath('Interview-01.wav'));
};
/** Opens a picture with a plain click, as a person does in Files. */
const openTile = async (name: string) => { (await until(() => tile(name), name)).click(); await delay(40); };
/** The built page sits in src/, PDF.js's worker and data one folder up (vite.pdfjs.ts), where the app's own page finds them
 *  beside it. Before the first PDF opens, a base element points the reader there; the fixture's own requests are absolute. */
const pdfjsBeside = () => { if (!document.querySelector('base')) { const base = document.createElement('base'); base.href = new URL('../', location.href).href; document.head.prepend(base); } };
/** Explore, a search (by meaning, or the method named), and the result at its anchor. */
const openHit = async (name: string, method?: string) => {
  pdfjsBeside();
  await click('.vf-places button', 'Explore');
  const input = await until(() => q('.mx-ex-find input[aria-label=Find]') as HTMLInputElement | null, 'the Explore find box');
  await typeInto(input, 'canal lock');
  input.form!.requestSubmit();
  if (method) { await until(() => q('.mx-hit'), 'the results'); await click('button[aria-pressed]', method); await until(() => q(`button[aria-pressed=true]`) && byText('button[aria-pressed=true]', method) && q('.mx-hit'), `results found by ${method}`); }
  const hit = await until(() => all('.mx-hit').find(row => row.querySelector('.mx-hit-body b')?.textContent!.startsWith(name))?.querySelector<HTMLElement>('[data-anchor]'), `the ${name} result`);
  hit.click(); await delay(40);
};

// ---- Playlists and links (ticket 15): a saved playlist, link and gallery, and the ways into them ----
const INTERVIEW = picsPath('Interview-01.wav'), NOTES = picsPath('Notes.pdf'), CANAL = picsPath('Canal-01.jpg');
const FP = { [CANAL]: 'a'.repeat(64), [NOTES]: 'b'.repeat(64), [INTERVIEW]: 'c'.repeat(64) };
const savedAt = { created_at: '2026-11-10T10:00:00Z', updated_at: '2026-11-10T10:00:00Z' };
const seedPlaylist = () => {
  org.entries = [
    { id: hex(1, 16), type: 'playlist', name: 'Voices about the canal', ...savedAt, items: [{ path: INTERVIEW, fingerprint: FP[INTERVIEW], place: { start: MOMENT, end: MOMENT + 45 } }, { path: NOTES, fingerprint: FP[NOTES], place: { page: PAGE } }, { path: CANAL, fingerprint: FP[CANAL] }] },
    { id: hex(2, 16), type: 'link', name: 'Bridge in the interview', ...savedAt, items: [{ path: CANAL, fingerprint: FP[CANAL] }, { path: INTERVIEW, fingerprint: FP[INTERVIEW], place: { start: MOMENT, end: MOMENT } }] },
    { id: hex(3, 16), type: 'gallery', name: 'Canals and bridges', ...savedAt, filter: { category: 'canal', kinds: ['image'] }, layout: 'gallery' },
  ];
  org.revision = 'r0';
};
/** From a viewer back to the gallery of Files. */
const leaveViewer = async () => { if (!q('.vf-places')) { q('.aw-back')!.click(); await until(() => q('.vf-places'), 'the gallery'); await delay(40); } };
/** Explore, Organise, the Playlist tab. */
const intoPlaylists = async () => {
  await leaveViewer();
  await click('.vf-places button', 'Explore');
  await click('button', 'Organise accepted records');
  await until(() => text().includes('Organise — reusable ways into the archive'), 'Organise');
  (await until(() => all('[role=tab]').find(tab => tab.textContent === 'Playlist'), 'the Playlist tab')).click();
  await until(() => q('[data-state=playlist]'), 'the Playlist tab');
};
const moments = () => all('.pl-items li').map(li => `${li.querySelector('.pl-it b')?.textContent} ${li.querySelector('.pl-it .mx-mut')?.textContent}`);
const momentButton = (index: number, label: string) => [...all('.pl-items li')[index]?.querySelectorAll<HTMLButtonElement>('button') ?? []].find(button => button.textContent === label);

// ---- Driving the real app ----
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(test: () => T | null | undefined | false, what: string, ms = 4000): Promise<T> {
  result.dataset.wait = what;
  const end = Date.now() + ms;
  try {
    for (;;) {
      const found = test();
      if (found) return found;
      if (Date.now() > end) throw new Error(`Timed out waiting for ${what}\n${fixtureState()}`);
      await delay(25);
    }
  } finally {
    delete result.dataset.wait;
  }
}
const q = (selector: string) => document.querySelector<HTMLElement>(selector);
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const text = (selector = '.mw-app') => q(selector)?.innerText ?? '';
const fixtureState = () => JSON.stringify({
  vault: text('.vf-namebtn'),
  screen: text('.vf-places button[aria-pressed=true]'),
  pdfReads,
  pdfCaption: text('.do-cap'),
  pdfError: text('.do-broken').slice(0, 180),
  textLayers: all('.textLayer').length,
  vaultCalls: calls.slice(-6),
  fileCalls: files.calls.slice(-6),
});
const byText = (selector: string, wanted: string, exact = true) => all(selector).find(el => exact ? el.textContent!.trim() === wanted : el.textContent!.includes(wanted));
const click = async (selector: string, wanted: string, exact = true) => { (await until(() => byText(selector, wanted, exact), `${wanted} (${selector})`)).click(); await delay(30); };
const typeInto = async (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await delay(30);
};
const home = async () => until(() => q('.vs-name')?.textContent === 'Your vaults', 'Your vaults');
const intoVault = async (name: string) => { await home(); await until(() => byText('.vs-card b', name), `${name} card`); await click('.vs-card', name, false); await until(() => q('.vf-namebtn'), 'the vault screen'); await until(() => all('.mw-tile').length, 'items'); };
const openSwitcher = async () => { await click('.vf-namebtn', text('.vf-namebtn').trim(), false); await until(() => q('.vf-pop'), 'the switcher'); };

async function fillNewVault(kind: 'empty' | 'ready' | 'changed' | 'inside' | 'taken') {
  await home(); await click('.vs-btn', 'New vault…'); await until(() => q('.nv-card'), 'New vault');
  if (kind === 'empty') return;
  nextFolderChoice = [issue('Interviews', '/Volumes/example/private-path Disk/Interviews', 'Archive Disk'), issue('Papers', '/Volumes/example/private-path Disk/Papers', 'Archive Disk')];
  await click('.vs-btn', 'Add a folder…');
  await typeInto(q('input[aria-label=Name]') as HTMLInputElement, kind === 'taken' ? 'AI talks 2026' : 'Carer study');
  await until(() => q('.nv-rec .path')?.textContent?.includes('record'), 'the suggested record folder', 3000);
  if (kind === 'changed') { nextRecordChoice = issue('Carer study record', '/Volumes/example/private-path Disk/Carer study record', 'Backup Disk'); await click('.vs-btn', 'Change…'); await until(() => q('.nv-rec .path')?.textContent?.includes('Backup Disk'), 'the chosen record folder'); }
  if (kind === 'inside') { nextRecordChoice = issue('record', '/Volumes/example/private-path Disk/Interviews/record', 'Archive Disk'); await click('.vs-btn', 'Change…'); await until(() => q('.nv-rec.bad'), 'the refused record folder'); }
}

const copyScene = async (space: 'fits' | 'full', working = false) => {
  await intoVault('AI talks 2026');
  copyMode = space;
  await click('.vf-folderpop button', 'Talks', false);
  await click('button[aria-label="Folder menu"]', '', false);
  await click('[role=menuitem]', 'Keep a copy…');
  await until(() => q('[data-part=space]'), 'the space panel');
  if (working) {
    await click('[data-keep-copy] button', 'Keep a copy');
    await until(() => q('[data-keep-copy] progress'), 'copy progress');
  }
};

const scenes: Record<string, () => Promise<void>> = {
  'copy-fits': () => copyScene('fits'),
  'copy-full': () => copyScene('full'),
  'copy-working': () => copyScene('fits', true),
  'copy-paused': async () => { await copyScene('fits', true); await click('[data-keep-copy] button', 'Pause'); await until(() => byText('[data-keep-copy] button', 'Resume'), 'Resume'); },
  first: async () => { specs = []; await home(); await until(() => q('.vs-first'), 'the first-time card'); },
  normal: async () => { await home(); await until(() => all('.vs-card').length === 3, 'three cards'); },
  missing: async () => { family().folders[0].away = 'not-connected'; await refreshHome(); await until(() => all('.vs-card').length === 3, 'three cards'); },
  'newvault-empty': () => fillNewVault('empty'), 'newvault-ready': () => fillNewVault('ready'), 'newvault-changed': () => fillNewVault('changed'),
  'newvault-inside': () => fillNewVault('inside'), 'newvault-taken': () => fillNewVault('taken'),
  'vault-all': () => intoVault('Lecture archive'),
  'vault-one': async () => { await intoVault('Lecture archive'); await click('.vf-folderpop button', 'Lectures 2025', false); await delay(100); },
  'vault-missing': async () => { specs[0].folders[2].away = 'not-connected'; await intoVault('Lecture archive'); },
  'vault-recordaway': async () => { specs[0].record = { ...specs[0].record, path: '/Volumes/example/private-path Disk/Lecture archive record', disk: 'Archive Disk', away: 'not-connected' }; await intoVault('Lecture archive'); },
  'vault-busy': async () => { faults.busyGrant = true; await intoVault('Lecture archive'); },
  switcher: async () => { await intoVault('Lecture archive'); await openSwitcher(); },
  'switcher-few': async () => { specs = [specs[0]]; await intoVault('Lecture archive'); await openSwitcher(); },
  'switcher-missing': async () => { family().folders[0].away = 'not-connected'; await intoVault('Lecture archive'); await openSwitcher(); },
  'files-raw': async () => { await intoPics(); await until(() => text('.mw-tile').includes('no accepted description'), 'record captions'); await pick('Canal-01.jpg'); await until(() => text('.fr-inspector').includes('No model result has been added.'), 'the record state'); },
  'files-away': async () => {
    files.records[picsPath('Canal-01.jpg')] = described(picsPath('Canal-01.jpg'));
    await intoPics(); await pick('Canal-01.jpg'); await until(() => text('.fr-inspector').includes('A footbridge'), 'the accepted description');
    files.away.add(PICS_KEY); await until(() => q('.fr-notice[data-state=away]'), 'the disconnected notice', 20000);
  },
  'files-empty': async () => { await intoPics(0); await until(() => q('.fr-empty'), 'the empty gallery'); },
  'source-picture': async () => { plantSources(); await intoPics(); await openTile('Canal-01.jpg'); await until(() => text('.sr').includes('A footbridge') && q('.ph-pic img'), 'the picture beside its record'); },
  'source-document': async () => { plantSources(); await intoPics(); await openHit('Notes.pdf'); await until(() => text('.do-cap') === `Notes.pdf, page ${PAGE} of 5` && text('.sr').includes('Field notes'), 'the page beside its record', 20000); await delay(400); },
  'source-audio': async () => { plantSources(); await intoPics(); await openHit('Interview-01.wav'); await until(() => text('.rc-time').startsWith('12:40') && text('.sr').includes('canal walk'), 'the moment beside its record', 20000); },
  'source-away': async () => {
    plantSources(); await intoPics(); await openTile('Canal-01.jpg'); await until(() => text('.sr').includes('A footbridge'), 'the record');
    files.away.add(PICS_KEY); await until(() => q('.sr-away'), 'the disconnected notice', 20000);
  },
  'playlist-add': async () => {
    plantSources(); seedPlaylist(); await intoPics(); await openHit('Interview-01.wav');
    await until(() => text('.rc-time').startsWith('12:40') && text('.sr').includes('canal walk'), 'the moment', 20000);
    await click('.rc-acts button', 'Add to playlist…'); await until(() => q('[data-part=add-to-playlist] .pl-choice'), 'the playlists');
  },
  'organise-playlist': async () => { plantSources(); seedPlaylist(); await intoPics(); await intoPlaylists(); await until(() => moments().length === 3, 'the moments'); },
  'playlist-playing': async () => {
    plantSources(); seedPlaylist(); await intoPics(); await intoPlaylists(); await until(() => moments().length === 3, 'the moments');
    await click('button', 'Play in order'); await until(() => text('.rc-time').startsWith('12:40') && q('[data-part=playing]') && text('.sr').includes('canal walk'), 'the first moment playing in order', 20000);
  },
  'playlist-changed': async () => {
    plantSources(); seedPlaylist(); files.records[CANAL] = { ...files.records[CANAL], original: 'changed' };
    await intoPics(); await intoPlaylists(); await until(() => moments().length === 3, 'the moments');
    momentButton(2, 'Open')!.click(); await until(() => q('[data-part=anchor-notice]'), 'the changed notice');
  },
  'source-links': async () => { plantSources(); seedPlaylist(); await intoPics(); await openTile('Canal-01.jpg'); await until(() => q('[data-part=organisation] [data-link]') && q('.ph-pic img'), 'the picture with what includes it'); },
  'scope-selected': () => intoScope(),
  'scope-retry': () => intoRetry(),
  'scope-changed': async () => { await intoScope(); files.away.add(PICS_KEY); await until(() => q('[data-state=changed]'), 'the changed notice', 20000); },
};

// ---- Assertions ----
const failures: string[] = [];
let passed = 0;
const check = (ok: unknown, what: string) => {
  if (ok) passed++;
  else failures.push(`${result.dataset.section ?? 'pure checks'}: ${what}\n${fixtureState()}`);
};
const same = (got: unknown, want: unknown, what: string) => check(JSON.stringify(got) === JSON.stringify(want), `${what}: got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
const toHome = async () => { if (q('.vf-modal')) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); const back = q('.aw-back'); if (back && !q('.vs-name')) { back.click(); await delay(50); } };
// The app reads the vault list each time Your vaults is shown, so a changed fake store is shown by leaving and returning.
const refreshHome = async () => { if (!q('.vs-name')) return; byText('.vs-btn', 'New vault…')?.click(); await until(() => q('.nv-card'), 'New vault'); q('.aw-back')!.click(); await home(); await delay(80); };
const section = async (name: string, run: () => Promise<void>) => {
  result.dataset.section = name;
  pdfReads = 0;
  try {
    await toHome();
    reset();
    await refreshHome();
    calls.length = 0;
    Object.assign(faults, { busyGrant: false, refuseCreate: '', openFails: false, listFails: false, relocateTo: '' });
    await run();
  } catch (error) {
    failures.push(`${name}: ${error instanceof Error ? error.stack ?? error.message : error}`);
  } finally {
    delete result.dataset.section;
  }
};

function defer<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function exploreFixture(method: 'words' | 'meaning', bridge: { find: TaskBridge['find']; searchCoverage?: TaskBridge['searchCoverage'] }) {
  specs.push(picsSpec());
  const requests: FindRequest[] = [], viewerOpens: unknown[] = [];
  const desk = window.archiveDesktop!;
  const previousTasks = desk.tasks;
  desk.tasks = {
    ...tasksFake,
    ...bridge,
    find: (vaults, request) => { requests.push(request); return bridge.find(vaults, request); },
  };
  const noop = () => {};
  function ExploreFixture() {
    const browse = useBrowse([]);
    const session = useVaultSession(browse);
    const heading = useRef<HTMLHeadingElement>(null);
    const findInput = useRef<HTMLInputElement>(null);
    useEffect(() => { void session.enter(hex(PICS)); }, []);
    if (!session.current || !browse.state.collections[PICS_KEY]?.items.length) return null;
    return <FindScreen session={session} browse={browse} shell={{ heading, findInput, bindings: {}, onPalette: noop, onCheat: noop, onSettings: noop }}
      initial="canal lock" initialMethod={method} onVaults={noop} onNew={noop} onSwitch={noop} onFiles={noop} onModels={noop} onMakeSearchable={noop}
      onOpenHere={(item, hit, searched) => viewerOpens.push({ item: item.name, place: hit?.place, searched })}
      onOpenElsewhere={(vault, hit) => viewerOpens.push({ vault, hit })} />;
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  root.render(<ExploreFixture />);
  const actions = () => [...host.querySelectorAll<HTMLButtonElement>('.mx-hit button[data-anchor]:enabled')];
  return {
    requests, viewerOpens, actions,
    busy: () => q('.mx-res[aria-busy=true]'),
    visible: () => ({
      scope: text('[data-part=searchscope]'),
      coverage: text('[data-part=summary]'),
      rows: all('.mx-hit').map(row => row.querySelector('b')?.getAttribute('title')),
      actions: actions().map(button => button.textContent),
      viewerOpens: [...viewerOpens],
    }),
    submit: async (query: string) => {
      const input = await until(() => host.querySelector<HTMLInputElement>('input[aria-label=Find]'), 'the Explore Find input');
      await typeInto(input, query);
      input.form!.requestSubmit();
    },
    dispose: () => { root.unmount(); host.remove(); desk.tasks = previousTasks; },
  };
}

async function exploreSearchChecks() {
  await section('Explore Exact words keeps pending replacements separate from completed results', async () => {
    const held = defer<FindAnswer>();
    const refusal = defer<FindAnswer>();
    const first = sourceHits([hex(PICS)], 'words') as FindAnswer;
    const next: FindAnswer = { ...first, terms: ['lighthouse'],
      vaults: [{ vault_id: hex(PICS), searched: true, words: { records: 1, fields: { note: 1 }, places: 0, passages: 0 } }],
      hits: [{ ...first.hits[0], id: 'lighthouse-page', place: { page: 4 }, text: 'A lighthouse keeper.',
        match: { source: 'note', offsets: [[2, 12]] } }] };
    const fixture = exploreFixture('words', { find: async (_vaults, request) => {
      switch (request.query) {
        case 'canal lock': return first;
        case 'lighthouse': return held.promise;
        case 'unreadable': return refusal.promise;
        case 'unmatched': return { ...next, terms: ['unmatched'], hits: [] };
        default: throw Error(`Unexpected Explore request: ${request.query}`);
      }
    } });
    const { requests, viewerOpens, actions, visible, busy, submit } = fixture;
    const empty = { scope: 'Exact words · My pics · all media', coverage: '', rows: [], actions: [], viewerOpens: [] };
    try {
      await until(() => actions().length === first.hits.length, 'the first answer and its open actions');
      check(text('[data-part=summary]').includes('descriptions of 3 records'), 'the first answer shows its coverage');
      actions()[0].click();
      const firstOpen = { item: 'Notes.pdf', place: { page: PAGE }, searched: { query: 'canal lock', method: 'words' } };
      same(viewerOpens.splice(0), [firstOpen], 'the original answer opens at its own page and term');

      await submit('lighthouse');
      await until(() => requests.some(request => request.method === 'words' && request.query === 'lighthouse') && busy(), 'the replacement is pending');
      actions()[0]?.click();
      same(visible(), empty, 'the pending term has no previous coverage, rows, or viewer opens');
      viewerOpens.length = 0;

      held.resolve(next);
      const nextAction = await until(() => actions().find(button => button.textContent === 'Open page 4'), 'the replacement at its fixture page');
      check(text('[data-part=summary]').includes('notes of 1 record') && text('.mx-hit mark') === 'lighthouse', 'the replacement shows its own coverage and highlighted match');
      nextAction.click();
      same(viewerOpens.splice(0), [{ item: 'Notes.pdf', place: { page: 4 }, searched: { query: 'lighthouse', method: 'words' } }],
        'the replacement opens at its own page with its own term and method');

      await submit('unreadable');
      await until(() => requests.some(request => request.query === 'unreadable') && busy(), 'the search that will be refused is pending');
      refusal.reject(refuse('The fixture record could not be read.'));
      await until(() => text('.mx-ex-main [role=alert]').includes('The fixture record could not be read.') && !busy(), 'the current refusal is visible');
      same(visible(), empty, 'a refused search leaves no actionable old matches or coverage');
      check(!q('[data-part=none]'), 'a refusal is not an empty answer');

      await submit('unmatched');
      await until(() => q('[data-part=none]'), 'the completed empty answer');
      check(text('[data-part=none]').includes('No exact match in notes of 1 record.') && !actions().length,
        'a completed empty answer explains its actual coverage');
    } finally {
      fixture.dispose();
      held.resolve(next);
      refusal.resolve(next);
    }
  });

  await section('Explore By meaning keeps coverage with the media search that produced it', async () => {
    const late = defer<EmbedCover>(), filtered = defer<EmbedCover>();
    const kind = (items: number) => ({ items, embedded: items, changed: 0, waiting: 0, places: items, words: items });
    const cover = (pictures: number, documents: number): EmbedCover => ({
      kinds: { image: kind(pictures), pdf: kind(documents) }, total: kind(pictures + documents), removed: 0, compatible: true,
    });
    const first = sourceHits([hex(PICS)]) as FindAnswer;
    const picture: FindAnswer = {
      ...first, hits: [{ id: 'lighthouse-picture', vault_id: hex(PICS), name: 'Canal-02.jpg', path: picsPath('Canal-02.jpg'),
        kind: 'image', text: 'View of a lighthouse.', place: {}, score: 0.9 }],
    };
    let coverageReads = 0;
    const fixture = exploreFixture('meaning', {
      find: async (_vaults, request) => request.kinds?.includes('image') ? picture : first,
      searchCoverage: async () => {
        coverageReads++;
        if (coverageReads === 1) return cover(2, 1);
        return coverageReads === 2 ? late.promise : filtered.promise;
      },
    });
    const { requests, viewerOpens, actions, visible, busy, submit } = fixture;
    const scope = 'By meaning · My pics · pictures';
    try {
      await until(() => actions().length === first.hits.length, 'the first Meaning answer');
      check(text('[data-part=summary]') === 'Searched 3 items of 3 in My pics.', 'all-media coverage is visible for the completed answer');

      await submit('lighthouse');
      await until(() => coverageReads === 2 && busy(), 'the replacement coverage read is in flight');
      const media = document.querySelector<HTMLSelectElement>('select[aria-label=Media]')!;
      media.value = 'picture';
      media.dispatchEvent(new Event('change', { bubbles: true }));
      await until(() => coverageReads === 3 && busy(), 'the new Pictures coverage read is in flight');
      same(requests.map(({ query, kinds }) => [query, kinds]), [['canal lock', undefined], ['lighthouse', undefined], ['lighthouse', ['image']]],
        'changing Media starts a Pictures search for the pending term');
      same(visible(), { scope, coverage: '', rows: [], actions: [], viewerOpens: [] },
        'the pending Pictures search shows no old all-media coverage or actions');

      filtered.resolve(cover(2, 1));
      await until(() => !busy() && actions().some(button => button.textContent === 'Open picture'), 'the current Pictures answer is published');
      const pictureView = { scope, coverage: 'Searched 2 pictures of 2 in My pics.', rows: ['Canal-02.jpg'], actions: ['Open picture'], viewerOpens: [] };
      same(visible(), pictureView, 'the current Pictures coverage and row are published together');
      check(text('.mx-hit mark') === 'lighthouse', 'Meaning highlighting uses the completed query');

      late.resolve(cover(21, 1));
      await late.promise;
      // Give the already returned bridge promise and any resulting React render a frame to commit.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      same(visible(), pictureView, 'late all-media coverage cannot overwrite the current Pictures answer');
      actions()[0].click();
      same(viewerOpens, [{ item: 'Canal-02.jpg', place: {}, searched: { query: 'lighthouse', method: 'meaning' } }],
        'the Meaning result opens its own item with the completed term and method');
    } finally {
      fixture.dispose();
      late.resolve(cover(21, 1));
      filtered.resolve(cover(2, 1));
    }
  });
}

async function checks() {
  // A successful source inspection can start a PDF cover before any document opens.
  pdfjsBeside();

  // pure words
  check(usedWords(ago(0)) === 'Used today' && usedWords(ago(1)) === 'Used yesterday' && usedWords(ago(3)) === 'Used 3 days ago' && usedWords(ago(14)) === 'Used 2 weeks ago' && usedWords(null) === 'Not opened yet', 'usedWords');
  same(newVaultHint({ name: '', folders: 0, taken: false, record: false, inside: false }).hint, 'Give it a name and add a folder.', 'empty hint');
  same(newVaultHint({ name: 'x', folders: 0, taken: false, record: false, inside: false }).hint, 'Add a folder.', 'folder hint');
  same(newVaultHint({ name: 'x', folders: 1, taken: false, record: true, inside: true }).problem, 'inside', 'inside outranks');
  check(awayWords('Photos', { name: 'Photos', displayPath: '', disk: null, reason: 'try-again' }) === 'MultiWell was busy and could not open Photos. Try again.', 'try-again words');
  check(!/not connected|unreadable/i.test(awayWords('Photos', { name: 'Photos', displayPath: '', disk: null, reason: 'try-again' })), 'try-again is not called unreadable or away');
  const sample = view(specs[0]);
  check(vaultAwayLine(sample) === null, 'a vault with nothing away has no away line');

  await section('first launch', async () => {
    specs = [];
    await home();
    await until(() => q('.vs-first'), 'first-time card');
    check(text('.vs-first').includes('Make your first vault'), 'Make your first vault is shown');
    check(text('.vs-first').includes('A vault is a project: some folders, plus what MultiWell finds in them. Your files stay where they are.'), 'one line says what a vault is');
    check(!!byText('.vs-first button', 'New vault…'), 'New vault… is offered');
    check(!q('.aw-find'), 'no search box on Your vaults');
    check(!q('.vs-cards'), 'no cards when there are no vaults');
  });

  await section('returning person', async () => {
    await home();
    await until(() => all('.vs-card').length === 3, 'cards');
    same(all('.vs-card b').map(b => b.textContent), ['Lecture archive', 'AI talks 2026', 'Family photos'], 'most recently used first');
    check(text('.vs-cards').includes('3 folders') && text('.vs-cards').includes('Used today') && text('.vs-cards').includes('Used yesterday') && text('.vs-cards').includes('Used 2 weeks ago'), 'folders and use are on the cards');
    check(!/searchable|items\b/.test(text('.vs-cards')), 'no invented item counts or searchable shares on cards');
    await click('.vs-card', 'AI talks 2026', false);
    await until(() => q('.vf-namebtn'), 'vault screen');
    check(calls.filter(c => c.startsWith('open:')).length === 1 && !calls.includes('chooseFolders'), 'one click opens the vault and no folder is chosen again');
    check(text('.vf-namebtn') === 'AI talks 2026', 'the vault name is in the window location');
    await until(() => text().includes('let go of the folder access of Family photos'), 'the released note');
  });

  await section('disk away on the card and in the vault', async () => {
    family().folders[0].away = 'not-connected';
    await refreshHome();
    await until(() => all('.vs-card').length === 3, 'cards');
    const card = all('.vs-card').find(c => c.textContent!.includes('Family photos'))!;
    check(card.textContent!.includes('Disk not connected: Photo Disk. Connect it or choose where it moved.'), 'the card names the disk');
    check(!(card as HTMLButtonElement).disabled, 'the card still opens');
    card.click();
    await until(() => q('.vf-namebtn'), 'vault');
    await until(() => text('.vf-note').includes('Photos is on Photo Disk, which is not connected.'), 'the folder note');
    check(text('.vf-note').includes('Its items are not shown.'), 'the note says what is left out');
    check(!!byText('.vf-note button', 'choose where it moved…'), 'the way to put it right is offered');
    check(!!byText('.vf-folderpop span', 'Photos · away'), 'the folder list marks the folder away');
    check(!q('.fo-primary'), 'no stray Choose another folder button inside a vault');
  });

  await section('busy engine is try again, not unreadable', async () => {
    faults.busyGrant = true;
    await intoVault('Lecture archive');
    check(text('.vf-note').includes('MultiWell was busy and could not open Lectures 2024. Try again.'), 'says try again');
    faults.busyGrant = false;
    await click('.vf-note button', 'Try again');
    await until(() => !q('.vf-note.warn') || !text('.vf-note').includes('busy'), 'opened again');
  });

  await section('vault home: chips, counts, record', async () => {
    await intoVault('Lecture archive');
    await until(() => all('.vf-folderpop button').length === 4, 'four chips');
    check(!!byText('.vf-folderpop button', 'All folders', false), 'All chip');
    check(text('.aw-loc').startsWith('Lecture archive') && /\b32 items$/.test(text('.aw-loc')), 'location is the vault name and its real item count');
    check(text('.vf-record').includes('Record folder') && text('.vf-record').includes('~/Documents/Teaching/Lecture archive record'), 'the record folder is named with its place');
    check(!text('.vf-record').includes('up to date'), 'no claim the record is up to date without data');
    check(!byText('button', 'Browse by tag') && !byText('button', 'Works'), 'no tag or works controls without data');
    check(!!byText('.vf-places button', 'Files') && !!byText('.vf-places button', 'Process and triage') && q('.vf-places button[aria-pressed=true]')?.textContent === 'Files', 'Files and Models are two equal places, Files chosen');
    await click('.vf-places button', 'Process and triage');
    await until(() => byText('.fo-seg button', 'Process and triage') && text('.pt-stage').includes('Process and triage'), 'the Models place opens beside Files');
    check(text('.aw-loc').startsWith('Lecture archive') && text('.aw-back') === 'Your vaults', 'Models keeps the vault name and Back to Your vaults');
    await click('.vf-places button', 'Files');
    await until(() => all('.vf-folderpop button').length === 4, 'Files brings the vault back with its chips');
    check(q('.aw-find input')?.getAttribute('aria-label') === 'Find in this vault', 'one search box: Find in this vault');
    const before = all('.mw-tile').length;
    await click('.vf-folderpop button', 'Lectures 2025', false);
    await delay(100);
    check(all('.mw-tile').length < before && text('.aw-loc').includes('Lectures 2025'), 'a folder chip narrows the grid and the location');
    await click('.vf-folderpop button', 'All', false);
    check(all('.mw-tile').length === before, 'All shows the whole vault again');
  });

  await section('record disk away', async () => {
    specs[0].record = { ...specs[0].record, path: '/Volumes/example/private-path Disk/rec', disk: 'Archive Disk', away: 'not-connected' };
    await intoVault('Lecture archive');
    check(text('.vf-record').includes('Record folder not connected') && text('.vf-record').includes('on Archive Disk'), 'the bar names the disk');
    check(text('.vf-note.banner').includes('Items still open, but tags and transcripts cannot be read or saved until it is.'), 'the note says what still works');
    nextRecordChoice = issue('rec', '/Volumes/example/private-path', 'Backup');
    await click('.vf-record button', 'Choose where it moved…');
    await until(() => calls.includes('setRecordFolder'), 'record chosen');
    await until(() => text('.vf-record').includes('/Volumes/example/private-path'), 'record now available');
  });

  await section('switcher', async () => {
    await intoVault('Lecture archive');
    await openSwitcher();
    check(text('.vf-cap').toLowerCase() === 'switch vault', 'headed Switch vault');
    check(text('.vf-row.cur').includes('Lecture archive') && text('.vf-row.cur').includes('current vault'), 'the current vault is ticked and named');
    same(all('.vf-row:not(.cur):not(.plain) b').map(b => b.textContent), ['AI talks 2026', 'Family photos'], 'the other vaults');
    check(!!byText('.vf-row.plain', 'Your vaults') && !!byText('.vf-row.plain', 'New vault…'), 'Your vaults and New vault… are in the list');
    await click('.vf-row', 'AI talks 2026', false);
    await until(() => text('.vf-namebtn') === 'AI talks 2026', 'switched');
    check(!q('.vf-pop'), 'the list closes after choosing');
    await openSwitcher();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await until(() => !q('.vf-pop'), 'Escape closes the list');
  });

  await section('switcher with few vaults and an away disk', async () => {
    specs = [specs[0]];
    await intoVault('Lecture archive');
    await openSwitcher();
    check(text('.vf-pop').includes('No other vaults yet.'), 'says there are no other vaults');
    reset();
    family().folders[0].away = 'not-connected';
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await delay(50);
    await openSwitcher();
    await until(() => text('.vf-pop').includes('Disk not connected: Photo Disk'), 'away disk marked in the list');
    check(!byText('.vf-row', 'Family photos', false)!.hasAttribute('disabled'), 'an away vault can still be chosen');
  });

  await section('new vault', async () => {
    await fillNewVault('empty');
    check(text('.nv-folders').includes('No folders yet. Add one or more.'), 'empty folder list says so');
    check(text('.nv-card').includes('Add a folder first. The record folder is suggested from it.'), 'empty record says add a folder first');
    check(text('.nv-acts').includes('Give it a name and add a folder.'), 'the hint says what is missing');
    check((byText('.nv-acts button', 'Create vault') as HTMLButtonElement).disabled, 'Create vault is unavailable');
    check(text('.nv-card').includes('Your files stay where they are. Nothing is copied, changed or uploaded. You can add more folders later.'), 'the promise is on the screen');
    check(text('[data-part=firsttasks]').includes('Add a folder first. Starter tasks are offered for the kinds of file in it.'), 'the models step waits for a folder');
    nextFolderChoice = [issue('Interviews', '/Volumes/example/private-path Disk/Interviews', 'Archive Disk'), issue('Papers', '/Volumes/example/private-path Disk/Papers', 'Archive Disk')];
    await click('.vs-btn', 'Add a folder…');
    await typeInto(q('input[aria-label=Name]') as HTMLInputElement, 'Carer study');
    await until(() => q('.nv-rec .path')?.textContent === '/Volumes/example/private-path Disk/Carer study record', 'suggested record folder');
    check(text('.nv-card').includes('Suggested: on the same disk as your first folder, outside it.'), 'says it is suggested');
    check(text('.nv-card').includes('The record is where MultiWell keeps what it and you know about each item'), 'first-time words about the record');
    check(!(byText('.nv-acts button', 'Create vault') as HTMLButtonElement).disabled, 'Create vault is available when ready');
    const first = text('[data-part=firsttasks]');
    check(first.toLowerCase().includes('what should models do first?') && first.toLowerCase().includes('optional') && ['Transcribe speech', 'Describe pictures', 'Read text on pictures and scanned pages', 'List topics', 'Find faces'].every(name => first.includes(name)), 'the first step offers the five starters');
    check(first.includes('Needs a face model that MultiWell does not have yet') && (byText('[data-part=firsttasks] button', 'Find faces', false) as HTMLButtonElement).disabled, 'Find faces is shown as unavailable and says why');
    check(first.includes('Runs on this Mac.') && first.includes('not measured on this Mac yet'), 'the summary promises no time it has not measured');
    await click('[data-part=skipfirst]', 'Skip this step');
    check(text('[data-part=firsttasks]').includes('Skipping. Choose later in Process and triage') && text('[data-part=firstsummary]').includes('Nothing will run.') && !(byText('.nv-acts button', 'Create vault') as HTMLButtonElement).disabled, 'skipping says nothing will run and loses nothing else');
    await click('[data-part=skipfirst]', 'Skipping. Choose later in Process and triage');
    // removing the first folder re-suggests from the next
    (q('[aria-label="Remove Interviews from the list"]') as HTMLElement).click();
    await delay(600);
    check(calls.some(c => c === 'suggest:Carer study:1'), 'the suggestion follows the folders');
    // changed record folder: another disk warns
    nextRecordChoice = issue('Carer study record', '/Volumes/example/private-path Disk/Carer study record', 'Backup Disk');
    await click('.vs-btn', 'Change…');
    await until(() => text('.nv-card').includes('Chosen by you.'), 'chosen');
    check(text('.vs-note.warn').includes('This is not the disk your folders are on. If it is not connected, the record is not available.'), 'other-disk warning');
    check(!(byText('.nv-acts button', 'Create vault') as HTMLButtonElement).disabled, 'still creatable on another disk');
    // inside a folder
    nextRecordChoice = issue('record', '/Volumes/example/private-path Disk/Papers/record', 'Archive Disk');
    await click('.vs-btn', 'Change…');
    await until(() => q('.nv-rec.bad'), 'inside marked');
    check(text('.vs-note.bad').includes('The record folder cannot be inside one of your folders. Choose another place.'), 'inside message');
    check((byText('.nv-acts button', 'Create vault') as HTMLButtonElement).disabled, 'Create vault unavailable when inside');
    nextRecordChoice = issue('Carer study record', '/Volumes/example/private-path Disk/Carer study record', 'Archive Disk');
    await click('.vs-btn', 'Change…');
    await until(() => !q('.nv-rec.bad'), 'inside cleared');
    // create
    (byText('.nv-acts button', 'Create vault') as HTMLButtonElement).click();
    await until(() => q('.vf-namebtn'), 'the vault opens');
    check(calls.some(c => c === 'create:Carer study:1:/Volumes/example/private-path Disk/Carer study record'), 'create sent the folders and the record');
    check(text().includes('could not confirm that it reached the disk'), 'unconfirmed durability is said in words');
    check(text('.vf-namebtn') === 'Carer study', 'the new vault is open');
  });

  await section('new vault, name taken and refusals', async () => {
    await fillNewVault('taken');
    check(text('.nv-err').includes('You already have a vault called AI talks 2026. Choose another name.'), 'taken name is named');
    check((byText('.nv-acts button', 'Create vault') as HTMLButtonElement).disabled, 'Create vault unavailable when taken');
    await typeInto(q('input[aria-label=Name]') as HTMLInputElement, 'Fresh');
    faults.refuseCreate = 'The record folder cannot be inside one of your folders. Choose another place.';
    await until(() => !(byText('.nv-acts button', 'Create vault') as HTMLButtonElement).disabled, 'create enabled');
    (byText('.nv-acts button', 'Create vault') as HTMLButtonElement).click();
    await until(() => text('.nv-card').includes('cannot be inside one of your folders'), 'the refusal text shows');
    check(!!q('.nv-card'), 'stays on New vault after a refusal');
    await click('.nv-acts button', 'Cancel');
    await home();
  });

  await section('menu: add, rename, remove', async () => {
    await intoVault('AI talks 2026');
    (q('[aria-label="Folder menu"]') as HTMLElement).click();
    await until(() => q('.fo-pop'), 'menu');
    same(all('.fo-pop [role=menuitem]').map(e => e.textContent), ['Add a folder…', 'Keep a copy of Talks…', 'Keep a copy of Slides…', 'Rename vault…', 'Remove vault…'], 'the folder menu holds exactly the contract items');
    nextFolderChoice = [issue('More', '~/More', null)];
    await click('.fo-pop [role=menuitem]', 'Add a folder…');
    await until(() => calls.includes('addFolders:1'), 'added');
    await until(() => all('.vf-folderpop button').length === 4, 'the new folder is a chip');
    (q('[aria-label="Folder menu"]') as HTMLElement).click();
    await click('.fo-pop [role=menuitem]', 'Rename vault…');
    const input = await until(() => q('.vf-dialog input') as HTMLInputElement, 'rename dialog');
    await typeInto(input, 'Family photos');
    check(text('.vf-dialog').includes('You already have a vault called Family photos. Choose another name.'), 'rename refuses a taken name');
    await typeInto(input, 'AI talks');
    await click('.vf-dialog button', 'Rename');
    await until(() => text('.vf-namebtn') === 'AI talks', 'renamed');
    (q('[aria-label="Folder menu"]') as HTMLElement).click();
    await click('.fo-pop [role=menuitem]', 'Remove vault…');
    check(text('.vf-dialog').includes('Your files are not touched. Only this vault is forgotten'), 'Remove vault says the files are not touched first');
    check(!calls.includes('remove'), 'nothing removed before it is confirmed');
    await click('.vf-dialog button', 'Remove vault');
    await home();
    await until(() => all('.vs-card').length === 2, 'two cards left');
    check(text().includes('could not confirm that it let go of the folder access'), 'accessReleased false is said in words');
  });

  await section('refusals while opening', async () => {
    faults.openFails = true;
    await home();
    await until(() => all('.vs-card').length === 3, 'cards');
    await click('.vs-card', 'Lecture archive', false);
    await until(() => text().includes('Start MultiWell and prepare its engine before opening a vault.'), 'refusal text');
    check(!q('.vf-namebtn'), 'stays on Your vaults');
    faults.listFails = true;
    await click('.mw-banner button', 'Dismiss').catch(() => {});
  });

  await section('back to Your vaults', async () => {
    await intoVault('Lecture archive');
    check(text('.aw-back') === 'Your vaults', 'Back says Your vaults');
    q('.aw-back')!.click();
    await home();
    check(!q('.vf-namebtn'), 'left the vault');
  });

  // Files (contracts: files raw, working, away, empty). The record is read through the fake tasks bridge.
  const filesSection = (name: string, run: () => Promise<void>) => section(name, async () => { resetFiles(); try { await run(); } finally { withTasks(false); } });
  same(vaultPath({ folders: [{ folderId: PICS_FOLDER, location: { locationId: PICS_KEY } }] }, { locationId: PICS_KEY, folder: 'trip', name: 'Canal-01.jpg' }), `${PICS_FOLDER}/trip/Canal-01.jpg`, 'vaultPath is the folder id, then the path inside it');
  same(vaultPath({ folders: [{ folderId: PICS_FOLDER, location: null }] }, { locationId: PICS_KEY, folder: '', name: 'Canal-01.jpg' }), null, 'an item of no listed folder has no vault path');

  await filesSection('files: raw archive', async () => {
    files.records[picsPath('Street-02.jpg')] = described(picsPath('Street-02.jpg'));
    await intoPics();
    await until(() => text('.mw-tile').includes('Original · no accepted description'), 'record captions');
    check(files.calls.some(call => /^recordStates:[1-9]/.test(call)) && files.calls.filter(call => call.startsWith('recordStates:')).every(call => Number(call.split(':')[1]) <= 120), 'captions are read at most 120 paths a call');
    same(tile('Canal-01.jpg')?.querySelector(':scope > small')?.textContent, 'Original · no accepted description', 'a tile without a record says so');
    same(tile('Street-02.jpg')?.querySelector(':scope > small')?.textContent, 'Original · description and tags accepted · 1 result waiting for review', 'a tile says what its record accepted and what waits');
    check(!q('.fr-inspector'), 'no inspector before anything is selected');
    check(!byText('.fo-bar button', 'Process selection…'), 'the catalogue task is no longer a toolbar button in a vault');
    await pick('Canal-01.jpg');
    const raw = text('.fr-inspector');
    check(raw.includes('Canal-01.jpg') && raw.includes('Picture · original kept in place') && raw.includes('Nothing has been accepted for this picture yet.'), 'the inspector names the original and its empty record');

    same(all('.fr-actions button').map(button => button.textContent), ['Open original', 'Process selected files', 'See what needs work'], 'the inspector offers the way into work');
    check(!q('.fr-notice'), 'no working or away notice without a job or a disconnected folder');
    check(!q('.vf-note.banner') && all('.aw-bar').length === 1, 'no third bar');
    await pick('Canal-01.jpg');   // command-click again deselects
    await pick('Street-02.jpg');
    await until(() => text('.fr-inspector').includes('A footbridge crosses a canal.'), 'the accepted description');
    const kept = text('.fr-inspector');
    check(kept.includes('Accepted · Qwen2.5-VL 3B · instruction describe-pictures.1 · 10 Nov 2026'), 'an accepted entry carries its provenance');
    check(kept.includes('1 result waiting for review'), 'waiting results are counted apart from accepted entries');
    check(text('.fr-tags').includes('Model tags bridge, canal') && text('.fr-person').includes('Your tags my walk') && text('.fr-person').includes('Your notes Taken on the towpath.') && !text('.fr-person').includes('bridge'), 'the person\'s tags and notes stay apart from the models\' tags');
    await click('.fr-actions button', 'Process selected files');
    await until(() => q('[data-scope]') && q('.vf-places button[aria-pressed=true]')?.textContent === 'Files', 'Process selected files opens Choose files in Files');
    await click('[data-scope] .vs-btn', 'Cancel');
    await until(() => q('.fr-inspector'), 'the selection is kept on the way back');
    await click('.fr-actions button', 'See what needs work');
    await until(() => q('.vf-places button[aria-pressed=true]')?.textContent === 'Process and triage', 'See what needs work goes to Process and triage');
  });

  await filesSection('files: work continues', async () => {
    files.running = true;
    await intoPics();
    await pick('Canal-01.jpg');
    await until(() => q('.fr-notice[data-state=working]'), 'the working notice');
    check(text('.fr-notice[data-state=working]').includes('Describe pictures · 12 of 65 complete.'), 'the job is named with its progress');
    check(all('.mw-tile').length === PICS_NAMES.length, 'browsing stays available during work');
    await click('.fr-notice button', 'Show job');
    await until(() => q('.vf-places button[aria-pressed=true]')?.textContent === 'Process and triage', 'Show job goes to the work');
  });

  await filesSection('files: folder unavailable', async () => {
    files.records[picsPath('Canal-01.jpg')] = described(picsPath('Canal-01.jpg'));
    await intoPics();
    await pick('Canal-01.jpg');
    await until(() => text('.fr-inspector').includes('A footbridge'), 'the record');
    files.away.add(PICS_KEY);
    await until(() => q('.fr-notice[data-state=away]'), 'the disconnected notice', 20000);
    check(text('.fr-notice[data-state=away]').includes('Pictures folder is disconnected.'), 'the notice names the folder');
    check(text('.fr-inspector').includes('A footbridge crosses a canal.') && text('.fr-inspector').includes('original in a disconnected folder'), 'the record already read stays readable');
    // A record not read before the folder went away is read now, from the record folder.
    files.records[picsPath('Street-02.jpg')] = described(picsPath('Street-02.jpg'));
    await pick('Canal-01.jpg');   // deselect
    await pick('Street-02.jpg');
    await until(() => text('.fr-inspector').includes('Street-02.jpg') && text('.fr-inspector').includes('A footbridge'), 'an uncached record after disconnection');
    check(text('.fr-inspector').includes('original in a disconnected folder') && !text('.fr-inspector').includes('read again when'), 'the record is read while the folder is away, with no fallback words');
    // Leaving Files and coming back: the inspector is new, and still reads the record.
    await click('.vf-places button', 'Process and triage');
    await until(() => q('.vf-places button[aria-pressed=true]')?.textContent === 'Process and triage', 'Process and triage');
    await click('.vf-places button', 'Files');
    await until(() => q('.fr-inspector') && text('.fr-inspector').includes('A footbridge'), 'the record after leaving and returning to Files');
    check(!q('.vf-note.banner') && !all('.mw-banner').some(banner => banner.textContent!.includes('Folder unavailable')), 'the notice is in the inspector, not a banner');
    check(text('.aw-status').includes('Pictures folder is disconnected.') && (byText('.fr-actions button', 'Open original', false) as HTMLButtonElement).disabled, 'the bottom status says so too, and the original cannot be opened while away');
    await click('.fr-notice button', 'Reconnect source');
    await until(() => calls.includes('relocateFolder'), 'Reconnect source asks where the folder is');
  });

  // Choose files (contract scope: selected, changed, confirmed).
  const unlisted = scopeEntries({ purpose: 'task', items: [], paths: [picsPath('Gone.jpg')], from: 'process' }, { folders: [] }, () => null)[0];
  check(unlisted.name === 'Gone.jpg' && unlisted.path === picsPath('Gone.jpg') && !!unlisted.reason?.startsWith('Not listed in a connected folder of this vault now.'), 'a path of a saved selection that no folder lists stays, with its own reason');
  await filesSection('scope: selected', async () => {
    await intoScope();
    same(all('[data-scope-item] label span').map(el => el.textContent), SCOPE_NAMES, 'the captured names are listed, in the order they were chosen');
    same(text('[data-scope-count]'), '5 originals selected', 'the count');
    check(text('[data-consequence]') === `Uses these 5 originals where they are. Nothing is copied, renamed or changed. Results go to My pics record as proposals for review. Confirming starts no model.`, `the consequence before the button: ${text('[data-consequence]')}`);
    const confirm = () => q('[data-scope-confirm]') as HTMLButtonElement;
    check(confirm() && !confirm().disabled && q('[data-consequence]')!.compareDocumentPosition(confirm()) & Node.DOCUMENT_POSITION_FOLLOWING, 'the consequence precedes an enabled confirmation');
    const outside = () => { const box = q('.mw-app')!.cloneNode(true) as HTMLElement; box.querySelectorAll('details').forEach(d => d.remove()); return box.textContent ?? ''; };
    check(!/Operation|CLI|[0-9a-f]{32}/.test(outside()), 'no operation, CLI or hash text outside Details');
    check(q('[data-scope] details') && !(q('[data-scope] details') as HTMLDetailsElement).open && /[0-9a-f]{64}/.test(q('[data-scope] details')!.textContent!), 'the identifiers are in a collapsed Details');
    check(!q('.vf-note.banner') && all('.aw-bar').length === 1, 'no third bar');
    await scopeTick('Canal-02.jpg');
    same(text('[data-scope-count]'), '4 originals selected', 'unticking changes the count');
    check(text('[data-consequence]').startsWith('Uses these 4 originals'), 'the consequence follows the count');
    for (const name of SCOPE_NAMES.filter(name => name !== 'Canal-02.jpg')) await scopeTick(name);
    same(text('[data-scope-count]'), '0 originals selected', 'none ticked');
    check(confirm().disabled && !text('[data-consequence]').includes('Uses these'), 'zero blocks continuing');
    for (const name of SCOPE_NAMES.filter(name => name !== 'Canal-02.jpg')) await scopeTick(name);
    check(!confirm().disabled, 'ticking again allows continuing');
    // Confirmed: the task view opens with the selection scope, unsaved; nothing has run.
    confirm().click();
    await until(() => q('.pt-task') && q('[data-eligible]'), 'the task view');
    check(text('[data-eligible]').startsWith('4 captured originals'), `the task works on the four chosen: ${text('[data-eligible]')}`);
    check(text('.pt-task').includes('Works on 4 chosen originals. Not saved; nothing has run.'), 'confirmed: nothing has run');
    const area = q('textarea[name=instruction]') as HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, 'Describe the canal.');
    area.dispatchEvent(new Event('input', { bubbles: true })); await delay(30);
    // Change scope of a selection goes back to Choose files with these four, and Cancel returns with what was typed.
    await click('.pt-task-scope button', 'Change scope');
    await until(() => q('[data-scope]'), 'Choose files again');
    same(text('[data-scope-count]'), '4 originals selected', 'Change scope shows the chosen four');
    await click('[data-scope] .vs-btn', 'Cancel');
    await until(() => q('.pt-task'), 'back to the task view');
    same((q('textarea[name=instruction]') as HTMLTextAreaElement).value, 'Describe the canal.', 'what was typed is kept');
  });

  await filesSection('scope: changed', async () => {
    await intoScope();
    files.away.add(PICS_KEY);
    await until(() => q('[data-state=changed]'), 'the changed notice', 20000);
    const confirm = () => q('[data-scope-confirm]') as HTMLButtonElement;
    check(confirm().disabled, 'a changed selection cannot be confirmed');
    check(text('[data-state=changed]').includes('5 originals changed'), `the change is named: ${text('[data-state=changed]')}`);
    await click('[data-state=changed] button', 'Refresh selection');
    check(!q('[data-state=changed]') && !confirm().disabled, 'Refresh makes it confirmable');
    check(text('[data-scope]').includes('Its folder is disconnected.'), 'each original says why after Refresh');
    files.away.delete(PICS_KEY);
    await click('[data-scope] .vs-btn', 'Cancel');
    await until(() => q('.fr-inspector'), 'Cancel returns to Files');
  });

  await filesSection('scope: retry of failed items', async () => {
    await intoRetry();
    check(q('.vf-places button[aria-pressed=true]')?.textContent === 'Files', 'the retry is reviewed in Choose files, a view of Files');
    same(all('[data-scope-item] label span').map(el => el.textContent), ['Canal-01.jpg', 'Street-02.jpg'], 'the review lists the two checked failed items by name');
    same(text('[data-consequence]'), retryWords(2), 'the consequence of a retry');
    check(text('[data-consequence]').startsWith('Retries only these 2; other results are kept.'), `the retry copy: ${text('[data-consequence]')}`);
    const confirm = () => q('[data-scope-confirm]') as HTMLButtonElement;
    same(confirm().textContent, 'Retry selected originals', 'the confirmation says it retries');
    check(!files.calls.some(call => call.startsWith('retryItems')), 'nothing is retried before it is confirmed');
    await scopeTick('Street-02.jpg');
    check(text('[data-consequence]').startsWith('Retries only this one; other results are kept.'), 'unticking narrows the retry');
    confirm().click();
    await until(() => files.calls.some(call => call.startsWith('retryItems')), 'the retry');
    same(files.calls.filter(call => call.startsWith('retryItems')), ['retryItems:describe-pictures:null:Canal-01.jpg'], 'only the confirmed item of the task\'s outstanding failures is retried');
    check(files.calls.includes('outstandingFailures'), 'See 2 failures read the task\'s outstanding failures');
    await until(() => q('.pt-row') && text().includes('retrying one item. Other results are kept.'), 'the worklist says the retry started');
  });

  await filesSection('scope: retry after a failed original succeeds elsewhere', async () => {
    await checkFailedRows();
    await until(() => text('[data-retry-count]') === '2 displayed items selected for retry', 'both original retry checks');
    files.canalSucceeded = true;
    await click('[data-failures] button:not(:disabled)', 'Refresh failure reasons');
    await until(() => all('[data-failure-row]').length === 1 && text('[data-retry-count]') === '1 displayed item selected for retry',
      'the refreshed unfiltered rows and surviving check');
    await click('[data-retry-confirm]', 'Review selected retry');
    await until(() => q('[data-scope]'), 'Choose files for the refreshed selection');
    same(all('[data-scope-item] label span').map(el => el.textContent), ['Street-02.jpg'],
      'the app review lists only the checked original still on the refreshed page');
    check(!files.calls.some(call => call.startsWith('retryItems')), 'refresh and opening the review start no retry');
    await click('[data-scope] .vs-btn', 'Cancel');
    await until(() => q('[data-failures]'), 'Cancel returns to Failed items');
  });

  await filesSection('scope: catalogue route', async () => {
    await intoPics();
    await pick('Interview-01.wav');
    await click('.vf-places button', 'Process and triage');
    await click('.vs-btn', 'Process 1 selected sources…');
    await until(() => q('[data-scope]'), 'Choose files before the catalogue route');
    check(text('[data-consequence]').includes("Results stay in MultiWell's own library, not in My pics record") && text('[data-consequence]').includes('Confirming starts no model.'), 'the catalogue route says where its results go');
    (q('[data-scope-confirm]') as HTMLButtonElement).click();
    await until(() => q('.mw-selected-task'), 'the existing task panel');
    check(text('.mw-selected-task').includes('explicitly confirm registration'), 'the panel keeps its registration gate');
    await click('.mw-selected-task button', 'Close task');
  });

  await filesSection('files: empty vault', async () => {
    await intoPics(0);
    await until(() => q('.fr-empty'), 'the empty gallery');
    check(text('.fr-empty').includes('No originals here yet') && text('.fr-empty').includes('Choose files to browse them in place.'), 'the empty gallery says what to do');
    await click('.fr-empty button', 'Choose files');
    await until(() => calls.includes('chooseFolders'), 'Choose files chooses folders for this vault');
  });

  // ---- Opening an item: the evidence beside its readable record (ticket 16) ----
  /** Back out of a viewer, Explore or Process to Your vaults, whatever the section left open. */
  const outToHome = async () => { for (let step = 0; step < 4 && !q('.vs-name'); step++) { if (!q('.vf-places') && !q('.aw-back')) break; if (q('.vf-places button[aria-pressed=true]')?.textContent !== 'Files' && q('.vf-places')) byText('.vf-places button', 'Files')?.click(); else q('.aw-back')?.click(); await delay(80); } };
  const sourceSection = (name: string, run: () => Promise<void>) => filesSection(name, async () => { plantSources(); try { await run(); } finally { await outToHome(); } });

  await sourceSection('waiting results in Files and the original viewer', async () => {
    const street = picsPath('Street-02.jpg');
    files.records[street] = { ...bare(street), pending: 2, pendingTasks: [{ taskId: 'scan-street', count: 2, reading: true }] };
    const empty = picsPath('Canal-02.jpg');
    files.records[empty] = { ...bare(empty), notes: 'No proposals for this original.' };
    await intoPics();
    for (const { name, count, action, taskId } of [
      { name: 'Canal-01.jpg', count: '1 result waiting for review.', action: 'Review proposal', taskId: 'describe-pictures' },
      { name: 'Street-02.jpg', count: '2 results waiting for review.', action: 'Review reading', taskId: 'scan-street' },
    ]) {
      await selectInFiles(name);
      await until(() => text('.fr-inspector h3') === name && byText('.fr-inspector .fr-line', count), `${name} waiting count in Files`);
      check(recordRequests.some(request => request.vault === hex(PICS) && request.path === picsPath(name)), `${name}: Files reads the selected path in its vault`);
      const inFiles = byText('.fr-inspector button', action);
      check(inFiles, `${name}: Files offers ${action} beside the waiting count`);
      if (inFiles) {
        const requests = reviewRequests.length;
        inFiles.click();
        const request = await until(() => reviewRequests[requests], `${name} Files reaches Review`);
        same(request, { vault: hex(PICS), taskId }, `${name}: Files reviews the selected record's task in its vault`);
        await click('.vf-places button', 'Files');
      }
      await click('.fr-actions button', 'Open original');
      const requests = reviewRequests.length;
      await click('[data-part=pending] button', action);
      const request = await until(() => reviewRequests[requests], `${name} viewer reaches Review`);
      same(request, { vault: hex(PICS), taskId }, `${name}: viewer reviews the record's task in its vault`);
      await click('.vf-places button', 'Files');
      await leaveViewer();
    }
    await selectInFiles('Canal-02.jpg');
    await until(() => text('.fr-person').includes('No proposals for this original.'), 'the no-proposals control in Files');
    check(!byText('.fr-inspector button', 'Review', false), 'zero waiting has no Review action in Files');
    await click('.fr-actions button', 'Open original');
    await until(() => text('[data-part=note]').includes('No proposals for this original.'), 'the no-proposals control in the viewer');
    check(!q('[data-part=pending]'), 'zero waiting has no Review action in the viewer');
  });

  await sourceSection('legacy waiting results use the viewer fallback', async () => {
    files.legacyWaiting = true;
    const path = picsPath('Street-02.jpg');
    files.records[path] = { ...bare(path), pending: 1 };
    await intoPics();
    await selectInFiles('Street-02.jpg');
    await until(() => byText('.fr-inspector .fr-line', '1 result waiting for review.'), 'the legacy waiting count');
    for (const action of ['.fr-inspector button', '[data-part=pending] button']) {
      const requests = reviewRequests.length;
      await click(action, 'Review proposal');
      same(await until(() => reviewRequests[requests], 'the only task waiting in this vault'),
        { vault: hex(PICS), taskId: 'describe-pictures' }, 'a legacy record falls back to the only task waiting in this vault');
      await click('.vf-places button', 'Files');
      if (action.startsWith('.fr-inspector')) await click('.fr-actions button', 'Open original');
    }
  });

  await sourceSection('a staged PAGE XML reading keeps its viewer review', async () => {
    const path = picsPath('Street-02.jpg');
    const staged: NonNullable<ItemRecord['pageXmlProposal']> = {
      id: 'imported-reading', text: 'Invented imported text.', details: null, activeChanged: false,
      recognition: { model_name: 'Fixture import', model_id: 'page-xml', model_version: null, engine: 'PAGE XML',
        instruction_revision: '1', completed_at: '2026-11-10T09:00:00Z', destination: 'record', method: 'page_xml_import' },
    };
    files.records[path] = { ...bare(path), pending: 1, pageXmlProposal: staged };
    const mixed = picsPath('Canal-01.jpg');
    files.records[mixed] = { ...described(mixed), pending: 2, pageXmlProposal: staged };
    await intoPics();
    await selectInFiles('Street-02.jpg');
    await until(() => byText('.fr-inspector .fr-line', '1 result waiting for review.'), 'the staged reading is counted');
    check(!byText('.fr-inspector button', 'Review', false), 'a staged reading alone offers no task Review');
    await click('.fr-actions button', 'Open original');
    await until(() => text('.px-review').includes('Invented imported text.'), 'the staged reading remains in the viewer');
    check(!q('[data-part=pending]'), 'the viewer keeps a staged reading out of task Review');
    await leaveViewer();
    await selectInFiles('Canal-01.jpg');
    await until(() => byText('.fr-inspector .fr-line', '2 results waiting for review.'), 'Files counts the staged reading and task proposal');
    const requests = reviewRequests.length;
    await click('.fr-inspector button', 'Review proposal');
    same(await until(() => reviewRequests[requests], 'only the task proposal is routed to Review'),
      { vault: hex(PICS), taskId: 'describe-pictures' }, 'a staged reading beside a task proposal leaves the task Review destination intact');
  });

  await sourceSection('Files Review follows the selection after a late record read', async () => {
    const first = 'Canal-01.jpg';
    const firstPath = picsPath(first);
    const zero = 'Workshop.pptx';
    files.records[picsPath(zero)] = { ...bare(picsPath(zero)), notes: 'A control with zero waiting.' };
    await intoPics();
    const firstTile = await until(() => tile(first), 'the first original');
    const second = firstTile.nextElementSibling?.querySelector('strong')?.textContent;
    if (!second || second === zero) throw new Error('The first original needs a different next tile for this test.');
    const secondPath = picsPath(second);
    const secondTask = 'read-second-original';
    files.records[secondPath] = { ...bare(secondPath), pending: 2, pendingTasks: [{ taskId: secondTask, count: 2, reading: true }] };

    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    recordHolds.set(firstPath, pending);
    try {
      await selectInFiles(first);
      await until(() => recordRequests.some(request => request.vault === hex(PICS) && request.path === firstPath) &&
        text('.fr-inspector [role=status]').includes('Reading its record'), 'the first record stays in flight');
      check(!byText('.fr-inspector button', 'Review', false), 'a record in flight supplies no Review action');
      firstTile.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await until(() => text('.fr-inspector h3') === second &&
        byText('.fr-inspector .fr-line', '2 results waiting for review.'), 'the next original has its own waiting count');
      release();
      await pending;
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      check(!byText('.fr-inspector button', 'Review proposal'), 'the late first record does not show its action on the next original');
      const requests = reviewRequests.length;
      await click('.fr-inspector button', 'Review reading');
      const request = await until(() => reviewRequests[requests], 'Review reads the queue after changing selection');
      same(request, { vault: hex(PICS), taskId: secondTask }, 'after a late read, Files Review opens the current original’s task');

      await click('.pt-actions button', 'Back to worklist');
      await until(() => q('.pt-list') && !q('.tq'), 'Review returns to the existing worklist');
      await click('.vf-places button', 'Files');
      await until(() => text('.fr-inspector h3') === second, 'Files returns with the same original selected');
      await selectInFiles(zero);
      await until(() => text('.fr-person').includes('A control with zero waiting.'), 'the zero-waiting record has arrived');
      check(!byText('.fr-inspector button', 'Review', false), 'the newly selected zero-waiting original has no Review action');
    } finally {
      release();
      recordHolds.delete(firstPath);
    }
  });

  await sourceSection('Folder PDF covers follow the visible, checked source', async () => {
    const names = ['Broken.pdf', 'Missing.pdf', 'Red.pdf', ...Array.from({ length: 120 }, (_, i) => `Fixture ${i}.jpg`), 'Blue.pdf'];
    specs.push({ ...picsSpec(names.length), folders: [{ name: 'Cover samples', path: '/invented/covers', disk: null, items: names.length, names }] });
    pdfjsBeside();
    coverReads.clear();
    coverChanged = false;
    await refreshHome();
    await click('.vs-card', 'My pics', false);
    const image = (name: string) => tile(name)?.querySelector('img');
    const colour = async (name: string) => {
      const img = await until(() => { const found = image(name); return found?.naturalWidth ? found : null; }, `decoded first-page cover of ${name}`, 7000);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d')!;
      context.drawImage(img!, 0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(channel => channel > 200 ? 255 : 0);
    };
    same(await colour('Red.pdf'), [255, 0, 0], 'the first visible document shows its red first page');
    check(coverReads.has('Broken.pdf') && !image('Broken.pdf') && !image('Missing.pdf') && !!tile('Missing.pdf'), 'failed previews leave usable placeholders and the next PDF still draws');
    check(!coverReads.has('Blue.pdf'), 'a PDF below the grid viewport has not been read');
    const grid = q('.mw-gallery-scroll')!;
    grid.scrollTop = grid.scrollHeight;
    same(await colour('Blue.pdf'), [0, 0, 255], 'scrolling to the second document draws its blue first page');
    await openTile('Blue.pdf');
    await until(() => text('.do-cap') === 'Blue.pdf, page 1 of 3', 'the second tile opens its own document', 10000);
    q('.aw-back')!.click();
    await until(() => q('.mw-gallery-scroll'), 'return to Folder');
    q('.mw-gallery-scroll')!.scrollTop = 0;
    await colour('Red.pdf');
    coverChanged = true;
    await until(() => tile('Red.pdf')?.textContent?.includes('Changed since listed') && !image('Red.pdf'), 'same listed revision loses its cached cover when the source changes', 14000);
    check(!!tile('Red.pdf'), 'a changed PDF still has a tile');
  });

  await sourceSection('leaving Explore cancels its pending File names search', async () => {
    await intoPics();
    await click('.vf-places button', 'Explore');
    await click('button[aria-pressed]', 'File names');
    const input = await until(() => q('.mx-ex-find input[aria-label=Find]') as HTMLInputElement | null, 'the Explore find box');
    namesWalk.holding = true;
    try {
      await typeInto(input, 'canal');
      input.form!.requestSubmit();
      await until(() => namesWalk.started, 'the File names request starts');
      await click('.vf-places button', 'Files');
      same(namesWalk.cancelled, [namesWalk.request], 'leaving Explore cancels the pending search');
      check(typeof namesWalk.request === 'string' && !!namesWalk.request, 'the cancellation names the pending search');
    } finally {
      namesWalk.holding = false;
      namesWalk.finish();
    }
  });

  await exploreSearchChecks();

  await sourceSection('source: picture', async () => {
    await intoPics();
    await openTile('Canal-01.jpg');
    await until(() => text('.sr').includes('A footbridge crosses a canal.'), 'the accepted description beside the picture');
    check(q('.ph-row > .ph-stage') && q('.ph-row > .sr'), 'the record is a column beside the picture');
    check(text('.sr-kind') === 'Picture · original kept in place', 'the record says what the original is and that it is kept in place');
    check(all('.sr-entry small').map(el => el.textContent).includes('Qwen2.5-VL 3B · on this Mac · instruction describe-pictures.1 · 10 Nov 2026'), 'accepted content carries model, where it ran, instruction version and day');
    check(text('[data-part=pending]').includes('1 result waiting for review.') && text('[data-part=pending]').includes('not part of the record until you accept it'), 'a waiting result is counted apart from what is accepted');
    check(text('[data-part=note]').includes('Written by you') && text('[data-part=note]').includes('Taken on the towpath.') && !text('[data-part=machine]').includes('towpath'), 'the human note is apart from model content');
    same([text('[data-part=person-categories]'), text('[data-part=machine-categories]')], ['my walk', 'bridge · canal'], 'categories: the person\'s and the models\' are kept apart');
    const details = q('[data-part=details]') as HTMLDetailsElement;
    check(details && !details.open && text('[data-part=details] summary') === 'Details: record structure', 'record structure is in Details, closed');
    check((details?.querySelector('pre')?.textContent ?? '').includes(`path: ${picsPath('Canal-01.jpg')}`) && details!.querySelector('pre')!.textContent!.includes('revision: ' + 'f'.repeat(64)), 'Details holds the record path and revision');
    check(!q('.sr-foot'), 'opened from Files: no way back other than the window\'s Back');
    check(all('.aw-bar').length === 1 && !q('.vf-note.banner'), 'no third bar');
    await click('[data-part=pending] button', 'Review proposal');
    await until(() => q('section[aria-label=Triage]'), 'Review proposal opens triage');
    await until(() => reviewRequests.some(request => request.vault === hex(PICS) && request.taskId === 'describe-pictures'),
      'triage opens at the task the waiting result came from in its vault');
    check(q('.vf-places button[aria-pressed=true]')?.textContent === 'Process and triage', 'triage is in Process and triage');
  });

  await sourceSection('source: document at its page', async () => {
    await intoPics();
    await openHit('Notes.pdf', 'Exact words');
    await until(() => text('.do-cap') === `Notes.pdf, page ${PAGE} of 5`, 'the document at the page of the result', 20000);
    check(q('.do-pgw.sel')?.getAttribute('aria-label') === `Page ${PAGE}`, 'the page of the result is the one shown');
    await until(() => text('.sr').includes('Field notes.'), 'the record beside the page');
    const pageBounds = q('.do-body > [data-part=page]')?.getBoundingClientRect();
    const recordBounds = q('.do-body .sr')?.getBoundingClientRect();
    check(pageBounds && recordBounds && pageBounds.width > 0 && recordBounds.width > 0 &&
      recordBounds.left >= pageBounds.right - 1 && recordBounds.top < pageBounds.bottom && recordBounds.bottom > pageBounds.top,
      'the record is a column beside the page');
    check(all('.sr-entry small').map(el => el.textContent).includes('GPT-4.1 mini · via OpenAI · instruction read-scans.1 · 8 Nov 2026'), 'a provider is named where a model ran elsewhere');
    check(text('[data-part=pending]').includes('2 results waiting for review.'), 'waiting results are counted');
    same([text('[data-part=person-categories]'), text('[data-part=machine-categories]')], ['None', 'notes'], 'no categories of the person are claimed');
    await click('.sr-foot button', 'Back to Explore');
    await until(() => q('.mx-hit'), 'Back to Explore shows the results again');
    same(files.calls.filter(call => call.startsWith('find:')), ['find:canal lock:meaning', 'find:canal lock:words', 'find:canal lock:words'], 'the same words are searched again on the way back, the same way');
    check(byText('button[aria-pressed=true]', 'Exact words'), 'Explore shows the method the results were found with');
  });

  await sourceSection('source: recognised words cite one PDF page and its revision', async () => {
    const path = picsPath('Notes.pdf'), record = files.records[path];
    const revision = '1'.repeat(20);
    recognisedPage = { field: 'read_text', text: 'lock keeper\nLighthouse watch', model: 'Fixture reader', provider: null,
      instructionVersion: 'read-pages.1', generatedAt: '2026-11-08T12:00:00Z',
      recognition: { page: PAGE, record_entry: revision, stale: false, engine: 'Fixture', model_id: 'reader',
        model_version: null, instruction_revision: 'vision-transcription-1', completed_at: '2026-11-08T12:00:00Z', destination: 'This Mac' } };
    files.records[path] = { ...record, accepted: [...record.accepted, recognisedPage] };
    try {
      await intoPics();
      await openHit('Notes.pdf', 'Exact words');
      await until(() => text('.do-cap') === `Notes.pdf, page ${PAGE} of 5`, 'the PDF page cited by recognised text', 20000);
      await until(() => text('.sr').includes('Lighthouse watch'), 'this page’s accepted reading');
      await until(() => q('.textLayer')?.textContent?.includes('Made-up words on page 3') || q('.do-broken'), 'the PDF’s separate embedded words', 20_000);
      check(q('.textLayer')?.textContent?.includes('Made-up words on page 3'), 'the cited page keeps its selectable embedded text beside the reading');
      const heading = q('.sr-head h2');
      check(!!heading && getComputedStyle(heading).fontSize === '11.5px', 'The readable record heading has its compact size');
      const details = document.querySelector<HTMLDetailsElement>('.sr .rp-more');
      check(text('.sr').includes('Recognised text') && text('.sr').includes('Fixture') && details?.open === false &&
        details.querySelector(`dd[title="${revision}"]`)?.textContent === revision.slice(0, 8),
        'recognition shows its origin and keeps the full record revision in the disclosure');
      check(!text('.sr').includes('cited reading is no longer current'), 'the current citation is confirmed');
      (q('button[aria-label="Next page"]') as HTMLButtonElement).click();
      await until(() => text('.do-cap') === 'Notes.pdf, page 4 of 5' && files.calls.includes('itemRecord:Notes.pdf#4'), 'the next page’s record is requested');
      check(!text('.sr').includes('Lighthouse watch'), 'the previous page’s recognised text is not shown on page four');

      const later = { ...recognisedPage, recognition: { ...recognisedPage.recognition!, record_entry: '2'.repeat(20) } };
      files.records[path] = { ...record, accepted: [...record.accepted, later] };
      await click('.sr-foot button', 'Back to Explore');
      await until(() => q('.mx-hit'), 'the earlier literal result');
      const hit = all('.mx-hit').find(row => row.querySelector('.mx-hit-body b')?.textContent?.startsWith('Notes.pdf'));
      (hit?.querySelector('[data-anchor]') as HTMLButtonElement).click();
      await until(() => text('.sr').includes('The cited reading is no longer current.'), 'a replaced reading is reported even when its words are identical');

      const unavailable = { ...recognisedPage, text: '', recognition: { ...recognisedPage.recognition!, unavailable: true } };
      files.records[path] = { ...record, accepted: [...record.accepted, unavailable] };
      await click('.sr-foot button', 'Back to Explore');
      await until(() => q('.mx-hit'), 'the earlier result before opening an unavailable reading');
      const earlier = all('.mx-hit').find(row => row.querySelector('.mx-hit-body b')?.textContent?.startsWith('Notes.pdf'));
      (earlier?.querySelector('[data-anchor]') as HTMLButtonElement).click();
      await until(() => text('.sr').includes('This reading is unavailable.'), 'the page explains that its reading is unavailable');
      check(text('.sr').includes('The cited reading is no longer current.'), 'an unavailable reading does not confirm a cached citation');
      check(!text('.sr').includes('No text found') && text('.sr').includes(record.notes), 'the unavailable reading keeps the note visible and is distinct from an empty result');
    } finally { recognisedPage = null; }
  });

  await sourceSection('source: recording at its moment', async () => {
    await intoPics();
    await openHit('Interview-01.wav');
    await until(() => text('.rc-time').startsWith('12:40'), 'the recording at the moment of the result', 20000);
    check(text('.rc-ln.now').includes('Near the second lock'), 'the transcript line at that moment is the current one');
    await until(() => text('.sr').includes('canal walk'), 'the record beside the recording');
    check(q('.rc-body > .sr') && q('.rc-body > .rc-tr'), 'the record is a column beside the transcript');
    check(text('[data-part=note]').includes('You have not written a note.') && !q('[data-part=pending]'), 'no note and nothing waiting are said plainly');
    check(text('.sr-foot') === 'Back to Explore', 'the way back to Explore is offered');
  });

  await sourceSection('source: vault-generated transcript and timed playback', async () => {
    linkInterviewTranscript = false;
    files.records[INTERVIEW] = { ...audioRecord(INTERVIEW), transcript: {
      model: 'Parakeet', text: 'WEBVTT\n\n00:12:20.840 --> 00:12:22.050\n2020\n\n00:12:40.000 --> 00:12:44.000\nNear the second lock.\n',
    } };
    try {
      await intoPics();
      await openHit('Interview-01.wav');
      await until(() => text('.rc-ln.now').includes('Near the second lock.'), 'the vault transcript is open at the search moment');
      await click('.rc-ln', '2020', false);
      const position = () => Number((q('input[aria-label="Position in the recording"]') as HTMLInputElement)?.value);
      await until(() => Math.abs(position() - 740.8) < .15, 'a transcript cue seeks with its fractional time');
    } finally { linkInterviewTranscript = true; }
  });

  // ---- Playlists of source moments and links across media (ticket 15) ----
  await sourceSection('playlists: add a moment, a page and a picture; link two places', async () => {
    await intoPics();
    await openHit('Interview-01.wav');
    await until(() => text('.rc-time').startsWith('12:40') && text('.sr').includes('canal walk'), 'the recording at its moment', 20000);
    check(!byText('.rc-acts button', 'Add this moment to a selection'), 'in a vault the recording offers Add to playlist… instead of the disabled selection');
    await click('.rc-acts button', 'Add to playlist…');
    await until(() => q('[data-part=add-to-playlist]'), 'the playlist chooser');
    check(text('[data-part=add-to-playlist]').includes('Add Interview-01.wav · at 12:40') && text('[data-part=add-to-playlist]').includes('No playlist yet.'), 'the chooser says which moment and that there is no playlist yet');
    await typeInto(q('[data-part=add-to-playlist] input[aria-label="New playlist name"]') as HTMLInputElement, 'Voices about the canal');
    await click('[data-part=add-to-playlist] button', 'Create and add');
    await until(() => text('.rc-acts .pl-said') === 'Added to Voices about the canal.', 'the moment is added');
    same(org.saves[0], { entry: { type: 'playlist', name: 'Voices about the canal', items: [{ path: INTERVIEW, place: { start: MOMENT, end: MOMENT } }] }, revision: null }, 'a recording moment: a new playlist with the position now, no fingerprint from the window');
    check(org.entries[0].items![0].fingerprint === FP[INTERVIEW], 'the engine keeps the record\'s fingerprint with the moment');

    await leaveViewer(); await openHit('Notes.pdf');
    await until(() => text('.do-cap') === `Notes.pdf, page ${PAGE} of 5`, 'the document at its page', 20000);
    await click('.do-acts button', 'Add to playlist…');
    await click('[data-part=add-to-playlist] .pl-choice', 'Voices about the canal1 moment');
    await until(() => org.saves.length === 2 && text('.do-acts .pl-said').startsWith('Added'), 'the page is added');
    same(org.saves[1], { entry: { id: org.entries[0].id, type: 'playlist', name: 'Voices about the canal', items: [{ path: INTERVIEW, fingerprint: FP[INTERVIEW], place: { start: MOMENT, end: MOMENT } }, { path: NOTES, place: { page: PAGE } }] }, revision: 'r1' },
      'a document page: appended to the chosen playlist, earlier anchors keep their fingerprint, the revision shown is named');

    await leaveViewer(); await openTile('Canal-01.jpg');
    await until(() => text('.sr').includes('A footbridge'), 'the picture');
    await click('.ph-acts button', 'Add to playlist…');
    await click('[data-part=add-to-playlist] .pl-choice', 'Voices about the canal2 moments');
    await until(() => org.saves.length === 3, 'the picture is added');
    same(org.saves[2].entry.items![2], { path: CANAL }, 'a picture: the whole item, with no place');
    same(org.saves[2].revision, 'r2', 'the picture is added with the revision shown');
    await click('.ph-acts button', 'Add to playlist…');
    await click('[data-part=add-to-playlist] .pl-choice', 'Voices about the canal3 moments');
    check(await until(() => text('[data-part=add-to-playlist] .pl-warn').includes('Canal-01.jpg is already in Voices about the canal.'), 'the refusal') && org.saves.length === 3, 'the same place twice is said, not saved');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); await delay(30);

    // Link to…: this picture is held; at the interview's moment, Link here saves the pair.
    await click('.ph-acts button', 'Link to…');
    await until(() => text('[data-part=linking]').includes('Linking from Canal-01.jpg. Open the other place and choose Link here.'), 'the bottom status says a link waits for its other place');
    check(q('.aw-status [data-part=linking]') && all('.aw-bar').length === 1, 'the waiting link is in the bottom status, not another bar');
    check(byText('.ph-acts button', 'Linking from here')?.getAttribute('aria-pressed') === 'true', 'the place held is marked');
    await leaveViewer(); await openHit('Interview-01.wav');
    await until(() => text('.rc-time').startsWith('12:40'), 'the moment', 20000);
    await click('.rc-acts button', 'Link here');
    const linkName = await until(() => q('[data-part=link-here] input') as HTMLInputElement | null, 'the link name');
    check(linkName.value === 'Canal-01.jpg and Interview-01.wav · at 12:40', `the link is named after both places (${linkName.value})`);
    await click('[data-part=link-here] button', 'Save link');
    await until(() => org.saves.length === 4 && !q('[data-part=linking]'), 'the link is saved');
    same(org.saves[3], { entry: { type: 'link', name: 'Canal-01.jpg and Interview-01.wav · at 12:40', items: [{ path: CANAL }, { path: INTERVIEW, place: { start: MOMENT, end: MOMENT } }] }, revision: 'r3' }, 'Link to saves a type:link pair of anchors');

    // The record panel lists what includes this item, and each opens there.
    await until(() => q('[data-part=organisation] [data-link]'), 'the record lists the link');
    check(text('[data-part=organisation] [data-playlist]').includes('Voices about the canal') && text('[data-part=organisation] [data-playlist]').includes('Playlist · 1 of 3, at 12:40'), 'the record panel names the playlist and the place of this item in it');
    check(text('[data-part=organisation] [data-link]').includes('Canal-01.jpg') && text('[data-part=organisation] [data-link]').includes('linked to this recording'), 'the record panel lists its link with the other place');
    await click('[data-part=organisation] [data-link] button', 'Open Canal-01.jpg');
    await until(() => q('.ph-pic') && text('.sr').includes('A footbridge'), 'the link opens the picture');
    await until(() => text('[data-part=organisation] [data-link]').includes('Interview-01.wav · at 12:40') && text('[data-part=organisation] [data-link]').includes('linked to this picture'), 'the picture\'s record lists the same link from its side');
    await click('[data-part=organisation] [data-link] button', 'Open at 12:40');
    await until(() => text('.rc-time').startsWith('12:40'), 'the link opens the recording at its moment', 20000);
    await click('[data-part=organisation] [data-playlist] button', 'Open playlist');
    await until(() => q('[data-state=playlist]') && moments().length === 3, 'Open playlist shows it in Organise');
  });

  await sourceSection('playlists: reorder, play in order, a changed original', async () => {
    seedPlaylist();
    await intoPics();
    await intoPlaylists();
    await until(() => moments().length === 3, 'the moments');
    same(moments(), ['Interview-01.wav 12:40–13:25', `Notes.pdf page ${PAGE}`, 'Canal-01.jpg whole item'], 'the Playlist tab lists the moments in their saved order');
    check(momentButton(0, 'Move up')?.disabled && momentButton(2, 'Move down')?.disabled, 'the first cannot move up nor the last down');
    momentButton(0, 'Move down')!.click();
    await until(() => moments()[0].startsWith('Notes.pdf'), 'the order after Move down');
    same(org.saves.map(save => [save.revision, save.entry.items!.map(item => item.path.split('/').pop())]), [['r0', ['Notes.pdf', 'Interview-01.wav', 'Canal-01.jpg']]], 'Move down: one save, the new order, the revision shown');
    same(org.entries[0].items!.map(item => item.fingerprint), [FP[NOTES], FP[INTERVIEW], FP[CANAL]], 'each moment keeps its fingerprint when it moves');
    // Changed elsewhere since it was shown: refused in words, nothing reordered, Reload, then the move is saved.
    org.revision = 'r-elsewhere';
    momentButton(1, 'Move up')!.click();
    await until(() => text('[data-org-status]').includes(STALE_ORG), 'the conflict is said');
    check(byText('button', 'Reload saved organisation') && moments()[0].startsWith('Notes.pdf'), 'a conflict offers Reload and changes nothing');
    await click('button', 'Reload saved organisation');
    await until(() => files.calls.filter(call => call === 'organisations').length >= 2, 'the saved organisation is read again');
    await delay(60);
    momentButton(1, 'Move up')!.click();
    await until(() => moments()[0].startsWith('Interview-01.wav'), 'the order after Move up');
    same(org.saves.map(save => save.revision), ['r0', 'r1', 'r-elsewhere'], 'Move up: one save per move, the last with the revision read again');

    // Play in order: the first moment opens at its start, Next the page, and a changed original is said, not opened.
    files.records[CANAL] = { ...files.records[CANAL], original: 'changed' };
    await click('button', 'Play in order');
    await until(() => text('.rc-time').startsWith('12:40'), 'Play in order opens the first moment at its start', 20000);
    check(text('[data-part=playing]').startsWith('Playing Voices about the canal in order · 1 of 3') && q('.aw-status [data-part=playing]'), 'the bottom status says which playlist plays and where');
    await click('[data-part=playing] button', 'Next');
    await until(() => text('.do-cap') === `Notes.pdf, page ${PAGE} of 5`, 'Next opens the page', 20000);
    await click('[data-part=playing] button', 'Next');
    await until(() => q('[data-part=anchor-notice]'), 'the changed original is reported');
    check(text('[data-part=anchor-notice]').includes('Canal-01.jpg has changed since this was saved.') && text('.do-cap').startsWith('Notes.pdf'), 'a changed original is reported and not opened');
    await click('[data-part=anchor-notice] button', 'Open anyway');
    await until(() => q('.ph-pic') && text('.sr').includes('A footbridge'), 'Open anyway opens it');
    check(text('[data-part=playing]').includes('3 of 3') && byText('[data-part=playing] button', 'Next')?.hasAttribute('disabled'), 'the last moment has no Next');
    await click('[data-part=playing] button', 'Stop');
    check(!q('[data-part=playlist-status]'), 'Stop ends playing in order');
  });

  await selectionChecks();

  await sourceSection('source: original unavailable', async () => {
    await intoPics();
    await openTile('Canal-01.jpg');
    await until(() => text('.sr').includes('A footbridge'), 'the record');
    files.away.add(PICS_KEY);
    await until(() => q('.sr-away'), 'the disconnected notice', 20000);
    check(text('.sr-away').includes('Original not connected; record remains readable.') && text('.sr-away').includes('Pictures folder is disconnected.'), 'the evidence area says the original is not connected');
    check(!q('.ph-pic img') && !q('.mw-picture-figure') && !q('.mw-picture-cached'), 'no preview stands in for the original');
    check(text('.sr').includes('A footbridge crosses a canal.') && text('.sr-kind').includes('original in a disconnected folder'), 'the record stays readable');
    await click('.sr-away button', 'Reconnect');
    await until(() => calls.includes('relocateFolder'), 'Reconnect asks where the folder is');
    // A document of the same folder: the page area says so, and no page is drawn.
    q('.aw-back')!.click();
    await until(() => tile('Notes.pdf'), 'the gallery');
    await openTile('Notes.pdf');
    await until(() => q('.do .sr-away'), 'the document notice');
    check(!q('.do-sheet') && text('.sr').includes('Field notes.'), 'a document away shows its record and no page');
  });

  await section('kept copy', async () => {
    await intoVault('AI talks 2026');
    copyMode = 'full';
    await click('.vf-folderpop button', 'Talks', false);
    await click('button[aria-label="Folder menu"]', '', false);
    await click('[role=menuitem]', 'Keep a copy…');
    await until(() => text('[data-keep-copy]').includes('4 KB is free'), 'copy space');
    await click('[data-keep-copy] button', 'Change in Settings');
    check(calls.includes('settings:storage'), 'Change in Settings opens Storage');
    check((byText('[data-keep-copy] button', 'Keep a copy') as HTMLButtonElement).disabled, 'short space prevents keeping a copy');
    await click('[data-keep-copy] button', 'Not now');
    copyMode = 'fits';
    await click('button[aria-label="Folder menu"]', '', false);
    await click('[role=menuitem]', 'Keep a copy…');
    await click('[data-keep-copy] button', 'Keep a copy');
    await until(() => text('[data-keep-copy]').includes('files copied and verified'), 'verified progress');
    check(calls.includes('keepCopy:library') && q('[data-keep-copy] progress'), 'working reports the default vault and verified file progress');
    await click('[data-keep-copy] button', 'Pause');
    check(calls.includes('pauseCopy'), 'Pause reaches the copy');
    await click('[data-keep-copy] button', 'Resume');
    await until(() => q('[data-keep-copy] progress'), 'restarted progress');
    check(calls.filter(call => call === 'keepCopy:library').length === 2, 'Resume starts a fresh copy after cleanup');
    await click('[data-keep-copy] button', 'Back to the folder');
    check(!q('.mw-keep-window:not([hidden])'), 'Back leaves Working while the copy runs');
  });

  await filesSection('manage a kept copy with the disk away', async () => {
    withTasks(true);
    specs[0].folders.push({ name: 'Kept Photos', path: '~/MultiWell/Photos', disk: null, items: 4, keptAt: ago(2) });
    family().folders[0].away = 'not-connected';
    specs[0].record.away = 'not-connected';
    const copiedPicture = 'Kept Photos picture 1.jpg';
    const copiedPath = `${hex(1003)}/${copiedPicture}`;
    files.records[copiedPath] = described(copiedPath);
    await intoVault('Family photos');
    check(text('.vf-namebtn').includes('Lecture archive'), 'opens the destination vault');
    check(all('.mw-tile').length === 4, 'focuses the kept folder');
    check(text('.mw-banner').includes('Disk not connected: Photo Disk. Opened from the kept copy.'), 'the window names the disconnected disk and the copy');
    check(text('.vf-note.banner').includes('Records beside the kept copies can still be read.'), 'the record banner recognises the sidecars');
    await until(() => tile(copiedPicture)?.textContent?.includes('description and tags accepted'), 'a kept sidecar caption with the record folder away');
    await click('button[aria-label="Folder menu"]', '', false);
    await click('[role=menuitem]', 'Kept copy of Kept Photos…');
    await until(() => text('[data-keep-copy]').includes('2 new or changed files'), 'the change count');
    check(text('[data-keep-copy]').includes('A copy was kept on'), 'the stored date is shown');
    q('[data-keep-copy] input[type=checkbox]')!.click();
    await click('[data-keep-copy] button', 'Update the copy');
    await until(() => text('[data-keep-copy]').includes('files copied and verified'), 'update progress');
    check(calls.includes('updateCopy'), 'Update uses the kept copy verb');
    await until(() => byText('[data-keep-copy] li', 'Kept Photos picture 1 (edited copy).jpg'), 'the preserved edit in the result');
    check(text('[data-keep-copy]').includes('kept earlier versions'), 'the result tells the person where their edit went');
    check(text('[data-keep-copy]').includes('Checked every file.'), 'the result states which check ran');
    await click('[data-keep-copy] button', 'Open the vault');
  });

  await section('remove a kept copy', async () => {
    specs[0].folders.push({ name: 'Kept Photos', path: '~/MultiWell/Photos', disk: null, items: 4, keptAt: ago(2) });
    await intoVault('Lecture archive');
    await click('button[aria-label="Folder menu"]', '', false);
    await click('[role=menuitem]', 'Kept copy of Kept Photos…');
    await click('[data-keep-copy] button', 'Remove the copy');
    await until(() => !q('[data-keep-copy]') && q('.vf-namebtn'), 'the vault without the copy');
    check(calls.includes('removeCopy') && !text().includes('Kept Photos'), 'Remove returns to the vault without the copy');
  });


  await section('detach an unavailable kept copy', async () => {
    specs[0].folders.push({ name: 'Away copy', path: '~/MultiWell/Away', disk: null, items: 4, keptAt: ago(2), away: 'replaced' });
    await intoVault('Lecture archive');
    await click('button[aria-label="Folder menu"]', '', false);
    await click('[role=menuitem]', 'Kept copy of Away copy…');
    await click('[data-keep-copy] button', 'Remove the copy');
    await until(() => text('.mw-banner').includes('No files were deleted.'), 'the detachment notice');
    check(calls.includes('removeCopy'), 'an unavailable copy can be detached from the vault');
  });

}

async function selectionChecks() {
  const captionA = '[aria-label="Choose source for A"]';
  const captionB = '[aria-label="Choose source for B"]';
  const activeA = () => q(`${captionA}[aria-pressed=true]`) && text('.se-pick[aria-pressed=true]').startsWith('Notes.pdf');
  const openOriginal = () => click('[data-part=actions] button:enabled', 'Open original');
  const openComparison = async () => {
    await click('[aria-label="Folder menu"]', '', false);
    await click('[aria-label=Selections] button', 'Canal notes and interview');
    await click('[data-part=compare]:enabled', 'Compare');
    await until(() => q('[aria-label="Comparison A"] .se-document') &&
      q('[aria-label="Comparison B"] .se-transport input:enabled'), 'both checked comparison previews');
  };
  const selectionSection = (name: string, run: () => Promise<void>) => section(name, async () => {
    resetFiles();
    pdfjsBeside();
    org.entries = [{ id: hex(1, 16), type: 'selection', name: 'Canal notes and interview', ...savedAt, items: [
      { path: NOTES, source_stamp: FP[NOTES], place: { page: PAGE } },
      { path: INTERVIEW, source_stamp: FP[INTERVIEW], place: { start: MOMENT, end: MOMENT + 45 } },
    ] }];
    try {
      await intoPics();
      await openComparison();
      await run();
    } finally {
      if (q('.aw-back') && !q('.vf-places')) await leaveViewer();
      await toHome();
      withTasks(false);
    }
  });

  function holdInspection() {
    let inspection: { name: string; signal: AbortSignal } | undefined;
    let respond!: () => void;
    const promise = new Promise<void>(resolve => { respond = resolve; });
    holdSelectionInspection = (name, signal) => {
      inspection = { name, signal };
      return promise;
    };
    return {
      pending: () => until(() => inspection, 'the pending Open original source check'),
      release() { holdSelectionInspection = null; respond(); },
    };
  }

  async function checkSwitch(activate: () => Promise<void>) {
    const held = holdInspection();
    try {
      await openOriginal();
      const pending = await held.pending();
      same(pending.name, 'Interview-01.wav', 'the check is for the previous pane');
      await activate();
      await until(activeA, 'the Notes.pdf row is selected via its pane caption');
      held.release();
      await until(() => pending.signal.aborted || q('.rc-time'), 'the check is aborted or the stale original opens');
      check(pending.signal.aborted && !q('.rc-time') && activeA(), 'the original from the previous pane does not open');
    } finally {
      held.release();
    }
  }

  await selectionSection('selection: switching comparison captions cancels Open original',
    () => checkSwitch(() => click(captionA, 'A', false)));

  await selectionSection('selection: Enter on the other caption cancels Open original', () => checkSwitch(async () => {
    q(captionA)!.focus();
    result.dataset.comparisonEnter = 'waiting';
    try {
      await until(activeA, 'Enter activates the focused comparison caption');
    } finally {
      delete result.dataset.comparisonEnter;
    }
  }));

  await selectionSection('selection: a completed check opens the saved place', async () => {
    const held = holdInspection();
    try {
      await openOriginal();
      const completed = await held.pending();
      // Re-selecting the active pane leaves the pending check in place.
      await click(captionB, 'B', false);
      check(!completed.signal.aborted, 'the active caption keeps its pending check');
      held.release();
      await until(() => text('.rc-time').startsWith('12:40'), 'the recording opens at its saved moment');
      await leaveViewer();
      await openComparison();
      await click(captionA, 'A', false);
      await until(activeA, 'the PDF pane is now active');
      check(!completed.signal.aborted, 'changing panes leaves the already dispatched check completed');
      await openOriginal();
      await until(() => text('.do-cap') === `Notes.pdf, page ${PAGE} of 5`, 'the PDF opens at its saved page');
      check(!q('.rc-time'), 'the PDF remains open after the recording was viewed');
    } finally {
      held.release();
    }
  });
}

const route = location.hash.slice(1);
const result = document.getElementById('result')!;
createRoot(document.getElementById('root')!).render(<App />);
reset();
(async () => {
  result.dataset.state = 'running';
  try {
    if (route === 'check' || route === 'check-selection' || route === 'check-explore') {
      await (route === 'check' ? checks() : route === 'check-selection' ? selectionChecks() : exploreSearchChecks());
      result.textContent = failures.length ? `FAIL ${failures.length} (passed ${passed})\n${failures.join('\n')}` : `PASS ${passed}`;
    } else if (scenes[route]) { await scenes[route](); result.textContent = `SCENE ${route}`; }
  } catch (error) { result.textContent = `ERROR ${error instanceof Error ? error.stack ?? error.message : error}\n${failures.join('\n')}`; }
  result.dataset.state = 'done';
})();
