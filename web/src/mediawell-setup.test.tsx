// Deterministic synthetic renderer fixture for Processing setup. Never imported by the app entry.
// The bridge below is a scripted stand-in for the backend contract in
// desktop/mediawell-runtime-setup.d.mts; it runs no download, install or engine.
import { createRoot } from 'react-dom/client';
import App from './session-app';
import type { SettingsState } from '@app-patterns/settings';
import type { DesktopState } from './archive-desktop-api';
import type { Recording } from './session-types';
import type { JobProgress, JobState, PlanView, RuntimeSetupBridge, SetupState } from './mediawell-setup-model';
import './session-styles.css';
import './archive-desktop.css';

const flag = new URLSearchParams(location.search).get('s') || '';
const hex = (n: number, width: number) => n.toString(16).padStart(width, '0');
const rows: Recording[] = [
  { id: 'audio', title: 'Synthetic radio discussion', media_kind: 'audio', duration: 8, width: null, height: null, mime_type: 'audio/wav', has_video: false, status: 'indexed', passages: 2, has_audio: true, transcript_source: 'Synthetic transcript', source_available: true },
  { id: 'image', title: 'Synthetic artwork photograph', media_kind: 'image', duration: null, width: 480, height: 320, mime_type: 'image/svg+xml', has_video: false, status: 'pending', passages: 0, has_audio: false, transcript_source: null, source_available: true },
];
const model = (id: string, status: 'ready' | 'absent', size: number) => ({ id, name: `Synthetic ${id} model`, purpose: id, status, size_bytes: size, licence: id === 'embedding' ? undefined : 'Synthetic licence' });
const desktop: DesktopState = { version: 'synthetic-engine', models: [model('embedding', 'ready', 1_530_000_000), model('transcription', 'absent', 2_510_000_000), model('generation', 'absent', 3_090_000_000)], settings: { inference_mode: 'local', remote_url: '', remote_consent: false, remote_token_set: false }, processing_ready: false, pending_recordings: 1, job: { state: 'idle', queued: 0, completed: 0 },
  role_destinations: { embedding: { provider: 'local', transfers: [] }, transcription: { provider: 'local', transfers: [] }, generation: { provider: 'ollama', model: 'synthetic:fixture', url: 'http://127.0.0.1:11434', consent: true, transfers: ['text'] } }, history: [] };

type Kind = 'unknown' | 'blocked' | 'nothing' | 'remote' | 'covered';
const fx = {
  calls: [] as string[], args: [] as unknown[][], native: [] as string[], listeners: new Set<(s: SetupState) => void>(),
  kind: 'unknown' as Kind, revision: 1, changeOnRecheck: false, stable: false, begin: '' as '' | 'planChanged' | 'blocked', activation: 'activated', holdState: null as null | (() => void), stateDelay: 0, recordingReads: 0, readTimes: [] as number[], activatedAt: 0, desktopReads: 0, desktopRoute: '' as string,
  state: { active: { kind: 'bundled-base', groups: ['base'], identity: null }, running: null, jobs: [], lastOutcome: null, receipts: [], pendingActivation: false } as SetupState,
};
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const emit = () => fx.listeners.forEach(listener => listener(clone(fx.state)));
const JOB = hex(0xabc, 32);
const components = (state: 'verified' | 'missing') => [{ name: 'synthetic-search-lib', version: '1.2.0', bytes: 86_123_456, state, source: state === 'verified' ? 'downloaded' as const : null }, { name: 'synthetic-speech-lib', version: '4.5.1', bytes: 412_345_678, state, source: state === 'verified' ? 'reused' as const : null }];
function job(state: JobState, extra: Partial<JobProgress> = {}): JobProgress {
  const verified = state === 'verified' || state === 'active';
  return { job: JOB, state, phase: state, code: null, reason: null, groups: ['base', 'local_search', 'local_speech'], planId: hex(1, 64), identity: hex(2, 64), packages: { total: 2, verified: verified ? 2 : 1, bytes: 498_469_134, verifiedBytes: verified ? 498_469_134 : 86_123_456 }, components: components(verified ? 'verified' : 'missing'),
    measured: verified ? { expandedBytes: { exact: 1_200_000_000, scope: 'wheels' }, files: 4200, blockSize: 4096, allocationBytes: { conservativeBound: 1_300_000_000, scope: 'x' }, peakBytes: { conservativeBound: 1_900_000_000, scope: 'x' }, unmeasured: [], freeBytes: 30e9, measuredAt: '2026-10-28T10:00:00Z' } : null,
    installed: verified ? { regularBytes: { exact: 1_200_000_000, scope: 'environment' }, files: 4200 } : null, health: verified ? { ok: true } : null, retained: [], updatedAt: '2026-10-28T10:00:00Z', ...extra };
}
function setJob(state: JobState | null, extra: Partial<JobProgress> = {}) {
  fx.state.jobs = state ? [job(state, extra)] : [];
  fx.state.running = state && ['queued', 'checking', 'downloading', 'measuring', 'installing', 'testing', 'recording'].includes(state) ? JOB : null;
  emit();
}
function plan(): PlanView {
  const component = (name: string, version: string, purpose: string, bytes: number, reused = false) => ({ name, version, purpose, bytes, state: reused ? 'compatible' : 'absent', reused });
  const local = fx.kind === 'unknown' || fx.kind === 'blocked';
  const reasons: PlanView['reasons'] = fx.kind === 'unknown' ? [
    { code: 'memory-unqualified', severity: 'uncertainty', detail: 'x', role: 'embedding' }, { code: 'memory-unqualified', severity: 'uncertainty', detail: 'x', role: 'transcription' },
    { code: 'model-manifest-unknown', severity: 'uncertainty', detail: 'x', role: 'transcription' }, { code: 'installed-size-unknown', severity: 'uncertainty', detail: 'x' }, { code: 'peak-size-unknown', severity: 'uncertainty', detail: 'x' },
    ...(fx.changeOnRecheck && fx.calls.includes('recheck') ? [{ code: 'synthetic-new-uncertainty', severity: 'uncertainty' as const, detail: 'A synthetic fact is not established.' }] : []),
  ] : fx.kind === 'blocked' ? [{ code: 'disk-insufficient', severity: 'blocking', detail: 'x' }, { code: 'unsupported-client', severity: 'blocking', detail: 'x' }] : [];
  const roles = local ? { embedding: { provider: 'local', state: 'requires-preparation', group: 'local_search' as const }, transcription: { provider: 'local', state: 'requires-preparation', group: 'local_speech' as const } }
    : { embedding: { provider: 'worker', state: 'settings-destination', note: 'n' }, transcription: { provider: 'ollama', state: 'settings-destination', note: 'n' } };
  return { plan: hex(fx.calls.length + 1, 32), review: hex(fx.revision, 64), state: fx.kind === 'blocked' ? 'blocked' : fx.kind === 'unknown' ? 'unqualified' : 'planned', ready: false, canBegin: fx.kind === 'unknown', nothingToPrepare: fx.kind === 'nothing' || fx.kind === 'remote', alreadyActive: fx.kind === 'covered',
    groups: local ? ['base', 'local_search', 'local_speech'] : ['base'], active: { kind: 'bundled-base', groups: ['base'] }, roles,
    packages: { count: local ? 2 : 0, downloadBytes: local ? 412_345_678 : 0, reusedBytes: local ? 86_123_456 : 0, archiveBytes: { exact: local ? 498_469_134 : 0, knownLowerBound: 0 }, installedBytes: { exact: null, knownLowerBound: 700_000_000 },
      components: local ? [component('synthetic-search-lib', '1.2.0', 'Runs the search model on this Mac', 86_123_456, true), component('synthetic-speech-lib', '4.5.1', 'Transcribes speech on this Mac', 412_345_678)] : [] },
    models: local ? { embedding: { repo: 'synthetic/embedding', revision: 'r1', format: 'safetensors', licence: 'Synthetic licence', catalogueEstimateBytes: 1_530_000_000, requiredFiles: ['a'], state: 'compatible', preparation: 'p' }, transcription: { repo: 'synthetic/speech', revision: 'r2', format: 'mlx', licence: null, catalogueEstimateBytes: 2_510_000_000, requiredFiles: ['b'], state: 'absent', preparation: 'p' } } : {},
    totals: { networkBytes: { exact: null, knownLowerBound: 412_345_678 }, additionalInstalledBytes: { exact: null, knownLowerBound: 700_000_000 }, peakAdditionalBytes: { exact: null, knownLowerBound: 1_100_000_000 } },
    destination: { label: 'MultiWell application support', writable: true }, memory: { physicalBytes: 17_179_869_184, pressure: null, qualification: local ? 'unknown' : 'no-local-inference-selected' }, reasons,
    acknowledge: [...new Set(reasons.filter(r => r.severity !== 'blocking').map(r => r.code))].sort() };
}
const refused = (code: string, message: string, extra: object = {}) => ({ refused: { code, message, ...extra } });
const later = async <T,>(value: T) => { if (fx.stateDelay) await new Promise(resolve => setTimeout(resolve, fx.stateDelay)); return value; };
const bridge: RuntimeSetupBridge = {
  state: async () => {
    fx.calls.push('state'); const snapshot = clone(fx.state);
    if (flag === 'rejects') throw new Error('Runtime preparation is unavailable.');
    if (flag === 'slow' && !fx.holdState) await new Promise<void>(resolve => { fx.holdState = resolve; });
    return snapshot;
  },
  inspect: async roles => { fx.calls.push('inspect'); fx.args.push([roles]); return later(plan()); },
  recheck: async handle => { fx.calls.push('recheck'); fx.args.push([handle]); if (fx.kind === 'covered' && fx.changeOnRecheck) return refused('planUnknown', 'This plan is no longer available. Check again to review a current plan.'); const before = fx.revision; if (fx.changeOnRecheck && !fx.stable) fx.revision++; return { ...plan(), changed: fx.revision !== before }; },
  begin: async (handle, review, acknowledge) => {
    fx.calls.push('begin'); fx.args.push([handle, review, acknowledge]);
    if (fx.begin === 'planChanged') { fx.revision++; return refused('planChanged', 'Something changed since this plan was reviewed. Review the new plan before continuing.', { plan: plan() }); }
    setJob('downloading'); return job('downloading');
  },
  pause: async () => { fx.calls.push('pause'); setJob('paused', { reason: 'You paused this preparation. Resume continues with the packages already verified.' }); return job('paused'); },
  resume: async () => { fx.calls.push('resume'); setJob('downloading'); return job('downloading'); },
  cancel: async () => { fx.calls.push('cancel'); setJob(null); return { removed: true, retained: [] }; },
  discard: async () => { fx.calls.push('discard'); const keep = fx.state.jobs[0]?.retained ?? []; if (!keep.length) setJob(null); return { removed: !keep.length, retained: keep }; },
  activate: async () => {
    fx.calls.push('activate');
    if (fx.activation.startsWith('refuse:')) { const code = fx.activation.slice(7); return refused(code, code === 'busy' ? 'MultiWell is switching its library or runtime. Try again when it finishes.' : 'MultiWell could not confirm that its archive engine stopped, so nothing was switched or removed. Quit MultiWell; if this happens again, restart this Mac.'); }
    fx.activatedAt = Date.now();
    const outcome = fx.activation as 'activated' | 'activated-unrecorded' | 'recovered' | 'failed', ok = outcome === 'activated' || outcome === 'activated-unrecorded';
    const result = { outcome, running: ok ? { kind: 'staged' as const, id: JOB } : { kind: 'bundled-base' as const, id: 'base' }, detail: 'x', at: '2026-10-28T10:05:00Z', job: JOB };
    fx.state.lastOutcome = result;
    if (ok) { fx.state.active = { kind: 'staged', groups: ['base', 'local_search', 'local_speech'], identity: hex(2, 64), environment: JOB }; setJob('active'); }
    else setJob('failed', { reason: 'The prepared runtime did not start. The previous runtime was restored and this one was kept.' });
    return result;
  },
  onChanged: listener => { fx.listeners.add(listener); return () => { fx.listeners.delete(listener); }; },
};
const settings = { settings: {}, keys: {}, changes: [] } as unknown as SettingsState;
const commandListeners = new Set<(id: string) => void>();
window.archiveDesktop = {
  version: 'synthetic-renderer', shellState: async () => settings as SettingsState & { version: string },
  onShellChanged: () => () => { }, onCommand: listener => { commandListeners.add(listener); return () => commandListeners.delete(listener); }, commandContext: async () => { },
  openSettings: async section => { fx.native.push(`settings:${section || ''}`); return true; }, rebindCommand: async () => ({ ok: true }), frameCommand: async () => { },
  chooseSources: async () => [], saveExport: async () => ({ saved: false }),
  ...(flag === 'nobridge' ? {} : { runtimeSetup: bridge }),
};
window.fetch = (async (input: RequestInfo | URL) => {
  const path = String(input).replace(/^\/api\//, '');
  const respond = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  if (path === 'recordings') { fx.recordingReads++; fx.readTimes.push(Date.now()); return respond(rows); }
  if (path === 'status' || path.startsWith('status?')) return respond({ recordings: 2, indexed: 1, coverage: { total: 2, searchable: 1, omitted: 1, pending: 1, failed: 0, ineligible: 0, media_kind: null, mode: 'combined' }, errors: 0, duration: 8, indexed_duration: 8, passages: 2, visual_passages: 0, silent_recordings: 0, progress: { state: 'idle' } });
  if (path === 'desktop/state') { fx.desktopReads++; return respond(desktop); }
  return respond({ detail: `Unimplemented synthetic fixture: ${path}` }, 404);
}) as typeof fetch;
const root = createRoot(document.getElementById('root')!);
root.render(<App />);
// The Folder screen is the opening window. These checks cover the earlier pages, so they open Browse by its command
// as soon as the app has registered its command listener.
const earlierBrowse = (listeners: Set<(id: string) => void>) => {
  const open = () => { if (listeners.size) listeners.forEach(listener => listener('view-browse')); else requestAnimationFrame(open); };
  open();
};
earlierBrowse(commandListeners);
Object.assign(window, { setupFixture: { fx, setJob, emit, desktop, command: (id: string) => commandListeners.forEach(listener => listener(id)), unmount: () => root.unmount(), release: () => fx.holdState?.() } });
