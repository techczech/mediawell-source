// Synthetic renderer fixture for the Process views `running` and `recovery` and the global work line (ticket 07),
// with a fake `archiveDesktop.tasks`. Never imported by the application entry. Open with a hash:
//   #check            runs every assertion below and writes PASS or the failures into #result
//   #<scene>          draws one state and stops, for a screenshot
// Run from the repo root with `~/.local/bin/agent-run -- npm run test:renderer`.
// Scenes: running-active running-queued running-done running-blocking running-search
//         recovery-paused recovery-interrupted recovery-changed recovery-away recovery-blocking recovery-unchecked blocker-pause recovery-changed-unnamed recovery-task-edited
//         recovery-incompatible recovery-summary-fails recovery-stale running-interrupt-later   (review fixes, 6239381)
//         recovery-retry   (ticket 05: a paused retry of two failed items resumes as itself)
// Names, counts and files are the walkthrough's synthetic My pics example.
import { createRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ModelsScreen } from './models-screen';
import { useModelWork } from './models-session';
import { VaultStatus, type ProcessView } from './process-worklist';
import type { VaultSession } from './vault-session';
import { scopeEntries } from './files-scope-review';
import { itemWords, type ChangedFilesAsk } from './process-running';
import type { Blocker, Coverage, EmbedCover, RunItem, RunSummary, RunView, SearchPlan, TaskRow } from './tasks-api';
import './session-styles.css';
import './archive-desktop.css';
import './mediawell-views.css';

const respond = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const hex = (n: number) => n.toString(16).padStart(32, '0');
const calls: string[] = [];

type World = { tasks: TaskRow[]; cover: Coverage; emb: EmbedCover; plan: SearchPlan; items: RunItem[]; summary: RunSummary | null; away: boolean;
  resumedRetry?: RunView;
  /** Review fixes: what the next summaries do after the first one (`hang`: never answer; `slow`: answer after 6 s). */
  later?: { summary?: RunSummary; run?: TaskRow['lastRun']; reply?: 'hang' | 'slow' } };
const run = (state: string, done: number, remaining: number, over: Record<string, unknown> = {}) => ({ runId: 'run-pics', taskId: 'describe-pictures', mode: 'run' as const, state, reason: null, review: true,
  total: done + remaining, done, skipped: 0, failed: 0, remaining, sent: null, createdAt: '2026-11-11', finishedAt: null, ...over });
const task = (name: string, id: string, over: Partial<TaskRow> = {}): TaskRow => ({ id, name, instruction: 'Describe this picture.', scope: { type: 'kind', kinds: ['image'] } as TaskRow['scope'], schedule: 'manual', review: true,
  created_at: '2026-11-10', version: 1, model: { source: 'multiwell', id: 'generation' }, output: { kind: 'description', field: 'description' }, lastRun: null, ...over });
const narrowTask = 'Describe people, buildings, street signs, objects, activities and the visible surroundings in these photographs';
const FILES = ['Canal-01.jpg', 'Street-02.jpg', 'Canal-03.jpg', 'Market-04.jpg', 'Harbour-05.jpg'];
const job: Blocker = { operation: 'task', vaultId: hex(4), vaultName: 'Research archive', taskName: 'Read scanned text', updatedAt: null, state: 'processing', phase: 'task', completed: 18, queued: 120 };

function world(name: string): World {
  const emb: EmbedCover = { kinds: { image: { items: 65, embedded: 0, changed: 0, waiting: 65, places: 0, words: 0 }, document: { items: 5, embedded: 0, changed: 0, waiting: 5, places: 0, words: 0 } },
    total: { items: 70, embedded: 0, changed: 0, waiting: 70, places: 0, words: 0 }, removed: 0, compatible: true };
  const cover: Coverage = { kinds: { image: { items: 65, recorded: 12, fields: {}, waiting: 12, waitingBy: { 'describe-pictures': 12 } }, document: { items: 5, recorded: 0, fields: {}, waiting: 0 } }, unreadable_records: 0 };
  const plan: SearchPlan = { items: 70, toDo: { image: 65, document: 5 }, coverage: emb, blocked: null, blocker: null, queueable: false, searchRun: null, model: { name: 'EmbeddingGemma 2', status: 'ready', sizeBytes: 1.5e9, downloadBytes: 0 },
    time: { measured: false, items: 70 }, runs: 'this-mac', leaves: false, rebuild: { needed: false, vectors: 0, cost: '' } };
  const items: RunItem[] = FILES.map((file, n) => ({ path: `${hex(10)}/${file}`, state: n < 2 ? 'done' : 'pending', reason: null }));
  const w: World = { tasks: [task('Describe pictures', 'describe-pictures', { lastRun: run('running', 12, 53) })], cover, emb, plan, items, summary: null, away: false };
  const summary = (over: Partial<RunSummary>): RunSummary => ({ kept: 12, pending: 53, failed: 0, pausedBy: null, disconnected: 0, changedProposals: 0, changedPaths: [], compatible: true, ...over });
  if (name.startsWith('running-read-')) {
    const variant = name.slice('running-read-'.length);
    const done = variant === 'finished' || variant === 'failed' ? 1 : 0;
    const single = variant === 'one-page' || variant === 'one-picture';
    w.tasks[0].name = 'Read pages';
    w.tasks[0].output = { kind: 'read_text', field: 'read_text' };
    w.tasks[0].scope = { type: 'kind', kinds: [variant === 'one-picture' ? 'image' : 'pdf'] };
    if (variant === 'one-picture') w.cover.kinds.image = { items: 1, recorded: 1, fields: {}, waiting: 0 };
    w.cover.kinds.pdf = { items: 3, recorded: 0, fields: {}, waiting: done, waitingBy: { 'describe-pictures': done } };
    w.tasks[0].lastRun = run(variant === 'active' ? 'running' : 'finished', done, variant === 'active' ? 3 : 0, {
      total: single ? 1 : 3, skipped: single || variant === 'one-skipped' ? 1 : variant === 'nothing-new' ? 3 : 0, failed: variant === 'failed' ? 2 : 0,
    });
  }
  if (name === 'running-active' || name === 'running-narrow') w.summary = summary({});
  if (name === 'running-narrow') {
    w.tasks[0].name = narrowTask;
    w.tasks[0].pausedRetry = run('paused', 0, 2, { runId: 'run-narrow-retry' });
  }
  if (name === 'running-interrupt-later') { w.summary = summary({}); w.later = { summary: summary({ pausedBy: 'interrupted' }), reply: 'slow' }; }
  if (name === 'running-queued' || name === 'running-blocking' || name === 'blocker-pause') {
    const search = task('Make searchable', 'make-searchable', { scope: { type: 'vault' }, review: false, model: { source: 'multiwell', id: 'embedding' }, output: { kind: 'embedding', field: 'embedding' },
      lastRun: run('queued', 0, 70, { runId: 'run-search', taskId: 'make-searchable', review: false, reason: 'Another task is running. This one starts next.' }) });
    w.tasks = name === 'running-queued' ? [search] : [task('Describe pictures', 'describe-pictures', { lastRun: run('paused', 12, 53) })];
    w.plan = { ...plan, blocked: 'Read scanned text in another vault is running.', blocker: job, queueable: true, searchRun: name === 'running-queued' ? { taskId: 'make-searchable', runId: 'run-search', state: 'queued' } : null };
    if (name === 'running-queued') { w.items = Array.from({ length: 3 }, (_, n) => ({ path: `${hex(10)}/${FILES[n]}`, state: 'pending', reason: null })); w.summary = summary({ kept: 0, pending: 70 }); }
    else w.summary = summary({ pausedBy: 'person' });
  }
  if (name === 'running-search') {
    w.tasks = [task('Make searchable', 'make-searchable', { scope: { type: 'vault' }, review: false, model: { source: 'multiwell', id: 'embedding' }, output: { kind: 'embedding', field: 'embedding' },
      lastRun: run('running', 0, 70, { runId: 'run-search', taskId: 'make-searchable', review: false }) })];
    w.items = items.map(item => ({ ...item, state: 'pending' }));
    w.summary = summary({ kept: 0, pending: 70 });
  }
  if (name === 'running-done') {
    w.tasks[0].lastRun = run('stopped', 12, 53, { failed: 1, finishedAt: '2026-11-11T10:00:00Z' });
    w.items[2] = { ...w.items[2], state: 'failed', reason: 'The model could not take this item. The file may be damaged, or in a form the model does not read.' };
    w.summary = summary({ failed: 1 });
  }
  if (name.startsWith('recovery-')) {
    w.tasks[0].lastRun = run(name === 'recovery-interrupted' ? 'running' : 'paused', 12, 53, name === 'recovery-interrupted' ? {} : {});
    w.summary = summary({ pausedBy: name === 'recovery-interrupted' ? 'interrupted' : 'person' });
    if (name === 'recovery-changed') { w.summary!.changedProposals = 2; w.summary!.changedPaths = [`${hex(10)}/Canal-01.jpg`, `${hex(10)}/Street-02.jpg`]; }
    if (name === 'recovery-changed-unnamed') { w.summary!.changedProposals = 2; w.summary!.changedPaths = null; }
    if (name === 'recovery-retry') { w.tasks[0].lastRun = run('paused', 0, 2, { runId: 'run-retry' }); w.summary = summary({ kept: 0, pending: 2, pausedBy: 'person' }); w.items = w.items.slice(2, 4).map(item => ({ ...item, state: 'pending' })); }
    if (name === 'recovery-older-retry') {
      w.tasks[0].lastRun = run('running', 12, 53, { runId: 'run-newer' });
      w.tasks[0].pausedRetry = run('paused', 0, 2, { runId: 'run-retry' });
      w.summary = summary({ kept: 0, pending: 2, pausedBy: 'person' });
      w.items = w.items.slice(2, 4).map(item => ({ ...item, state: 'pending' }));
    }
    if (name === 'recovery-unchecked') { w.summary!.changedProposals = null; w.summary!.changedPaths = null; }
    if (name === 'recovery-incompatible') w.summary!.compatible = false;
    if (name === 'recovery-summary-fails') w.summary = null;
    if (name === 'recovery-stale') { w.tasks[0].lastRun = run('running', 12, 53); w.summary!.pausedBy = 'interrupted'; w.later = { run: run('finished', 65, 0, { finishedAt: '2026-11-11T11:00:00Z' }), reply: 'hang' }; }
    if (name === 'recovery-away') { w.summary!.disconnected = 53; w.away = true; }
    if (name === 'recovery-blocking') { w.tasks = []; w.summary = null; }
  }
  return w;
}
let W = world('running-active');
let summariesAsked = 0, inFlight = 0, maxInFlight = 0, movedOn = false;

window.archiveDesktop = {
  version: 'synthetic-renderer',
  tasks: {
    list: async () => { calls.push('list'); return structuredClone(W.tasks); }, coverage: async () => structuredClone(W.cover),
    searchPlan: async () => structuredClone(W.plan), searchReadiness: async () => structuredClone(W.plan), searchCoverage: async () => structuredClone(W.emb),
    models: async () => ({ models: [], states: { lmstudio: 'not-running' } }),
    runItems: async (_vault: string, id: string, offset = 0) => { calls.push(`runItems:${id}:${offset}`); return { items: structuredClone(W.items.slice(offset, offset + 200)) }; },
    runSummary: async (_vault: string, id: string) => {
      calls.push(`runSummary:${id}`);
      if (!W.summary) throw new Error('This run no longer exists.');
      const answer = structuredClone(W.summary), later = W.later;
      // Answers are as drawn for the first second after the first ask; then the world moves on, without the run's
      // numbers moving, and later summaries hang or are slow.
      if (later && !summariesAsked++) setTimeout(() => { if (W.later !== later) return; movedOn = true; if (later.summary) W.summary = later.summary; if (later.run) W.tasks[0].lastRun = later.run; }, 1000);
      if (!later || !movedOn) return answer;
      if (later.reply === 'hang') return new Promise<RunSummary>(() => {});
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      try { if (later?.reply === 'slow') await delay(6000); return answer; } finally { inFlight--; }
    },
    pause: async (_vault: string, id: string) => { calls.push(`pause:${id}`); W.tasks[0].lastRun = run('paused', 12, 53); W.summary = { ...W.summary!, pausedBy: 'person' }; return W.tasks[0].lastRun; },
    run: async (_vault: string, id: string, runId?: string) => {
      calls.push(runId === undefined ? `run:${id}` : `run:${id}:${runId}`);
      if (runId === W.tasks[0].pausedRetry?.runId && runId) {
        W.tasks[0].pausedRetry = null;
        W.summary = { ...W.summary!, pausedBy: null };
        return W.resumedRetry = run('running', 0, 2, { runId });
      }
      W.tasks[0].lastRun = runId === 'run-retry' ? run('running', 0, 2, { runId }) : run('running', 12, 53);
      return W.tasks[0].lastRun;
    },
    stop: async (_vault: string, id: string) => { calls.push(`stop:${id}`); return run('stopped', 12, 53); },
    failures: async () => ({ failures: [] }), reviewItems: async () => ({ items: [], nextOffset: null, unreadable: 0 }), archiveItems: async () => ({ items: [], categories: [], nextOffset: null, unreadable: 0 }),
    // The worker is free after the pause, so the next read has no blocker.
    pauseBlocking: async () => { calls.push('pauseBlocking'); W.plan = { ...W.plan, blocker: null, blocked: null, queueable: false }; return { paused: true, vaultName: 'Research archive', state: 'paused' }; },
    status: async (_vault: string, id: string) => { calls.push(`status:${id}`); return W.resumedRetry?.runId === id ? W.resumedRetry : run('running', 12, 53); },
    makeSearchable: async () => ({ state: 'queued' }),
  },
} as unknown as typeof window.archiveDesktop;
window.fetch = (async (input: RequestInfo | URL) => {
  const path = String(input).replace(/^\/api\//, '');
  if (path === 'desktop/state') return respond({ version: 's', models: [{ id: 'generation', name: 'Grounded answers', size_bytes: 3.1e9, status: 'ready', packages_ready: true }, { id: 'embedding', name: 'Recording search', size_bytes: 1.5e9, status: 'ready', packages_ready: true }], settings: {}, job: { state: 'idle', queued: 0, completed: 0 } });
  return respond({ detail: `Unimplemented synthetic fixture: ${path}` }, 404);
}) as typeof fetch;

const here = (away: boolean) => ({ vaultId: hex(1), name: 'My pics', createdAt: '2026-10-01', lastOpenedAt: null, localOnly: true, record: { name: 'My pics record', displayPath: '~/r', disk: null, state: 'available' as const },
  folders: [{ folderId: hex(10), name: 'Phone pictures', displayPath: '~/Phone', disk: null, state: 'available' as const, location: { locationId: hex(11) } },
    away ? { folderId: hex(20), name: 'Pictures', displayPath: '/Volumes/example/private-path', disk: 'Archive', state: 'away' as const, reason: 'not-connected' as const, location: null }
      : { folderId: hex(20), name: 'Pictures', displayPath: '~/Pictures', disk: null, state: 'available' as const, location: { locationId: hex(21) } }] });
const sessionOf = (): VaultSession => ({ available: true, vaults: [here(W.away)], listError: '', reload: async () => null, current: { view: here(W.away), searchable: true }, opening: null, error: '', clearError() {}, notes: [], say() {}, dismiss() {},
  enter: async (id: string) => { calls.push(`enter:${id.slice(-1)}`); W.away = false; W.summary = W.summary && { ...W.summary, disconnected: 0 }; return true; }, leave() {}, addFolder: async () => {}, relocate: async () => {}, chooseRecord: async () => {},
  rename: async () => true, removeVault: async () => true, setLocalOnly: async () => true }) as unknown as VaultSession;
const shellOf = () => ({ bindings: { palette: '⌘⇧P', cheat: '⌘/' }, onPalette() {}, onCheat() {}, onSettings() {}, heading: createRef<HTMLHeadingElement>(), findInput: createRef<HTMLInputElement>() });

const START: Record<string, ProcessView> = {
  'running-active': { at: 'running', taskId: 'describe-pictures', runId: 'run-pics' }, 'running-done': { at: 'running', taskId: 'describe-pictures', runId: 'run-pics' },
  'running-queued': { at: 'running', taskId: 'make-searchable', runId: 'run-search' }, 'running-search': { at: 'running', taskId: 'make-searchable', runId: 'run-search' },
  'running-blocking': { at: 'running', taskId: 'describe-pictures', runId: 'run-pics' }, 'blocker-pause': { at: 'blocker' },
  'running-interrupt-later': { at: 'running', taskId: 'describe-pictures', runId: 'run-pics' },
  'recovery-retry': { at: 'recovery', taskId: 'describe-pictures', runId: 'run-retry' },
  'recovery-older-retry': { at: 'worklist' },
  'recovery-blocking': { at: 'recovery', job: { name: 'Read scanned text', vaultName: 'Research archive', completed: 18, queued: 120, paused: true } },
};
function Harness({ start }: { start: ProcessView }) {
  const work = useModelWork(hex(1));
  const [view, setView] = useState<ProcessView>(start);
  // Choose files, as the app opens it (mediawell-app.tsx chooseFiles): the rows come from ticket 04's own scopeEntries.
  const [asked, setAsked] = useState<ChangedFilesAsk | null>(null);
  const session = sessionOf();
  const go = (next: ProcessView) => { calls.push(`view:${next.at}`); setView(next); };
  if (asked) return <section aria-label="Choose files" data-choose-files>{scopeEntries(asked, here(W.away), () => null).map(entry => <p key={entry.key} data-scope-path={entry.path}>{entry.name}</p>)}</section>;
  return <ModelsScreen session={session} onChooseFiles={ask => { calls.push(`choose:${JSON.stringify(ask)}`); setAsked(ask); }} shell={shellOf()} work={work} view={view} onView={go} itemsLine="70 items"
    status={<VaultStatus session={session} work={work} onWork={go} onOpenVault={id => { calls.push(`openProcess:${id.slice(-1)}`); }} />} onVaults={() => {}} onNew={() => {}} onSwitch={() => {}}
    onOpenProcess={id => { calls.push(`openProcess:${id.slice(-1)}`); }} onFiles={() => { calls.push('files'); }} onShelf={() => {}} onProcessing={() => {}} onExplore={() => { calls.push('explore'); }} />;
}
let root: ReturnType<typeof createRoot> | null = null;
function draw(scene: string) {
  W = world(scene);
  summariesAsked = 0; inFlight = 0; maxInFlight = 0; movedOn = false;
  root?.unmount();
  document.getElementById('root')!.innerHTML = '';
  root = createRoot(document.getElementById('root')!);
  const start = START[scene] ?? (scene.startsWith('running-read-') ? START['running-active'] : undefined) ?? { at: 'recovery', taskId: 'describe-pictures', runId: 'run-pics' };
  root.render(<div className="mw-app mw-view-folder" style={{ height: '100vh', width: scene === 'running-narrow' ? 900 : undefined, maxWidth: '100%' }}><Harness start={start} /></div>);
}

// ---- checks ----
const text = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');
const status = () => (document.querySelector('.aw-status-l')?.textContent ?? '').replace(/\s+/g, ' ');
const buttons = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].filter(b => (b.textContent ?? '').trim() === label || b.getAttribute('aria-label') === label);
const enabled = (label: string) => buttons(label).some(b => !b.disabled);
const click = async (label: string) => { const b = buttons(label).find(entry => !entry.disabled); if (!b) throw new Error(`no button ${label}`); b.click(); await delay(80); };
const until = async (test: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (test()) return true; await delay(40); } return test(); };
const failures: string[] = [];
const check = (ok: boolean, what: string) => { if (!ok) failures.push(what); };
const runningState = () => document.querySelector('[data-running-state]')?.getAttribute('data-running-state');
const recoveryState = () => document.querySelector('[data-recovery-state]')?.getAttribute('data-recovery-state');

async function checks() {
  {
    const reading = { task: { output: { kind: 'read_text' } } } as Pick<Parameters<typeof itemWords>[1], 'task'> as Parameters<typeof itemWords>[1];
    const words = (reason: string | null) => itemWords({ path: 'a/b.png', state: 'done', reason }, reading, false);
    check(words('Sample reading kept. The page was not sent again.') === 'Sample reading kept · not sent again', 'a kept sample row says it was not sent again');
    check(words('Sample reading kept. The page was not read again.') === 'Sample reading kept · not read again', 'a kept local sample row says it was not read again');
    check(words(null) === 'Read · waits for review' && words('Something else.') === 'Read · waits for review', 'other read rows are unchanged');
  }
  const scene = async (name: string, ready: () => boolean, what: string) => { calls.length = 0; draw(name); check(await until(ready), `${name}: ${what}`); };
  const twoBars = (name: string) => check(document.querySelectorAll('.aw-bar').length === 1 && document.querySelectorAll('.mx-fbar').length === 1 && !document.querySelector('.mx-ban,.mw-banner'), `${name}: two top bars, no banner`);
  for (const [variant, heading, notice, primary] of [
    ['active', 'Reading 3 pages', '', 'Continue in Files'],
    ['finished', 'Finished: 1 page read', '1 reading waits for your review. Nothing is in the record until you accept it.', 'Review 1 reading'],
    ['failed', 'Finished: 1 page read, 2 could not be read', '2 pages could not be read. 1 reading waits for your review.', 'See the 2 pages that failed'],
    ['nothing-new', 'Nothing new to read', 'All 3 pages already have a reading from this model. No page was read again.', 'Back to worklist'],
    ['one-skipped', 'Nothing new to read', '1 page already has a reading from this model. No page was read again.', 'Back to worklist'],
    ['one-page', 'Nothing new to read', 'This page already has a reading from this model. It was not read again.', 'Back to worklist'],
    ['one-picture', 'Nothing new to read', 'This picture already has a reading from this model. It was not read again.', 'Back to worklist'],
  ]) {
    await scene(`running-read-${variant}`, () => document.querySelector('.pt-running h2')?.textContent === heading, heading);
    check(!notice || document.querySelector('.pt-running [role="status"]')?.textContent === notice, `${variant}: notice`);
    check(document.querySelector('.pt-running aside .pri')?.textContent === primary, `${variant}: primary action`);
  }
  // Running: rows say ready apart from waiting, complete is not accepted, Files stays reachable.
  await scene('running-active', () => runningState() === 'active' && !!document.querySelector('.pt-items li'), 'the run and its items are read');
  check(text().includes('Describe pictures · My pics') && text().includes('12 of 65 complete') && !!document.querySelector('progress[value="12"][max="65"]'), 'running: the named job with its progress');
  check(text().includes('Qwen2.5-VL 3B · this Mac · duration not measured'), 'running: model, where it runs, and no promised time');
  const rows = [...document.querySelectorAll('.pt-items li')].map(li => (li.textContent ?? '').replace(/\s+/g, ' '));
  check(rows[0] === 'Canal-01.jpgProposal ready' && rows[1] === 'Street-02.jpgProposal ready' && rows[2] === 'Canal-03.jpgWaiting', `running: rows distinguish proposals ready from waiting (${rows.slice(0, 3).join(' | ')})`);
  check(text().includes('Complete is not accepted: 12 proposals wait for your review before they enter the record.'), 'running: complete is not accepted is visible');
  check(enabled('Continue in Files') && enabled('Review 12 proposals') && enabled('Pause this work'), 'running: Continue in Files, Review proposals and Pause are offered');
  check(enabled('Files, opens the vault'), 'running: the Files place stays reachable from the toolbar during a run');
  check(status().includes('My pics · 0 of 70 searchable by meaning · Records: My pics record · Describe pictures · 12 of 65 complete'), `running: the global work line names the job (${status()})`);
  check(calls.includes('runItems:run-pics:0') && calls.includes('runSummary:run-pics'), 'running: reads the run items and summary of this run');
  twoBars('running');
  await click('Continue in Files');
  check(calls.includes('files'), 'running: Continue in Files goes to Files while the run goes on');
  await click('Files, opens the vault');
  check(calls.filter(c => c === 'files').length === 2, 'running: the toolbar Files is not blocked by the run');
  await click('Review 12 proposals');
  check(calls.includes('view:triage'), 'running: Review proposals opens the triage queue');
  await scene('running-active', () => runningState() === 'active', 'drawn again');
  await click('Pause this work');
  check(calls.includes('pause:run-pics') && await until(() => recoveryState() === 'paused'), 'running: Pause leads to retained-progress recovery');
  // Queued is not running, and names the job it waits behind.
  await scene('running-queued', () => runningState() === 'queued', 'the queued run is shown');
  check(text().includes('Queued, not running') && text().includes('Make searchable · My pics · 70 items') && text().includes('Waits for Read scanned text in Research archive.'), 'queued: says not running and names the job it waits behind');
  check(!text().includes('0 of 70 complete'), 'queued: no progress that suggests it is running');
  check(status().includes('Make searchable · queued, not running · behind Read scanned text · Research archive · 18 of 120 complete · Show job'), `queued: the work line says queued, not running (${status()})`);
  // The bottom status keeps Show job in view at any window width: the rest of the line gives way first.
  const showJobInView = () => { const act = document.querySelector<HTMLElement>('[data-work=elsewhere] .pt-work-act')?.getBoundingClientRect(), bar = document.querySelector('.pt-status')?.getBoundingClientRect();
    return !!act && !!bar && act.width > 20 && act.left >= bar.left && act.right <= bar.right + .5; };
  check(buttons('Show job').length === 1 && showJobInView(), "queued: the work line names another vault's job, with Show job in view");
  for (const width of [1000, 760, 560]) {
    document.getElementById('root')!.style.width = `${width}px`; await delay(60);
    check(showJobInView(), `queued: Show job stays in view at ${width} px`);
  }
  document.getElementById('root')!.style.width = '';
  await click('Show blocking job');
  check(calls.includes('openProcess:4'), "queued: Show blocking job opens the other vault's Process");
  await click('Show job');
  check(calls.filter(c => c === 'openProcess:4').length === 2, "work line: Show job opens the other vault's Process");
  // Stopped with results kept.
  await scene('running-done', () => runningState() === 'done' && !!document.querySelector('.pt-items li[data-item=failed]'), 'the stopped run is shown');
  check(text().includes('Stopped with results kept: 12 complete, 53 remaining; kept output is not accepted output.'), 'done: kept output is not accepted output');
  check(text().includes('The model could not take this item.') && enabled('Review failures'), 'done: a failed row gives its reason, with Review failures');
  await click('Review failures');
  check(calls.includes('view:failures'), 'done: Review failures opens the failed items');
  // Blocking: another vault's job holds the worker while this vault's run is paused.
  await scene('running-blocking', () => !!document.querySelector('[data-elsewhere]'), "another vault's job is shown");
  check(text().includes('Read scanned text · Research archive') && text().includes('18 of 120 complete') && !/run-search|\.pdf/.test(document.querySelector('[data-elsewhere]')?.textContent ?? ''), 'blocking: the job by task, vault and counts only');
  await scene('running-search', () => runningState() === 'active', 'the search run is shown');
  check(text().includes('Make searchable · My pics') && text().includes('0 of 70 complete') && text().includes('Checking supported content. No completion time is known.') && text().includes('Searchable is not accepted'), 'search: a distinct job, no completion time promised');
  // Recovery: one next action per state.
  await scene('recovery-paused', () => recoveryState() === 'paused', 'paused state');
  check(text().includes('12 proposed descriptions kept') && text().includes('53 items remain in Describe pictures') && text().includes('You paused this run.') && text().includes('Kept is not accepted'), 'paused: kept and remaining are counted, kept is not accepted');
  check(enabled('Resume unchanged work') && enabled('Keep paused and browse') && !buttons('Review changed files').length && !buttons('Reconnect and recheck').length, 'paused: resume or keep browsing');
  twoBars('recovery');
  await click('Resume unchanged work');
  check(calls.includes('run:describe-pictures:run-pics') && await until(() => runningState() === 'active'), 'paused: Resume carries on this run through the existing Run and returns to running');
  // Ticket 05: a paused retry resumes as itself; Resume never asks for a run of the whole scope.
  await scene('recovery-retry', () => recoveryState() === 'paused' && enabled('Resume unchanged work'), 'paused retry, resumable');
  await click('Resume unchanged work');
  check(calls.includes('run:describe-pictures:run-retry') && !calls.includes('run:describe-pictures') && await until(() => runningState() === 'active'), `retry: Resume names the retry run, not the task's whole scope (${calls.filter(c => c.startsWith('run:')).join(',')})`);
  await scene('recovery-older-retry', () => status().includes('12 of 65 complete'), 'newer full run is going');
  const olderRetry = 'Describe pictures · retry paused · 0 of 2 kept';
  check(enabled(olderRetry), 'older retry: the work line still links to it while the newer run is going');
  if (enabled(olderRetry)) {
    await click(olderRetry);
    check(await until(() => recoveryState() === 'paused') && calls.includes('runSummary:run-retry') && !calls.includes('runSummary:run-newer'),
      'older retry: Recovery reads the retry and shows its remaining work');
    W.tasks[0].lastRun = run('finished', 65, 0, { runId: 'run-newer' });
    window.dispatchEvent(new Event('focus'));
    await click('Resume unchanged work');
    check(await until(() => runningState() === 'active' && calls.includes('runItems:run-retry:0')) &&
      calls.includes('run:describe-pictures:run-retry') && calls.includes('status:run-retry') && text().includes('0 of 2 complete'),
    'older retry: Resume and the running view follow the retry after it leaves pausedRetry');
  }
  await scene('recovery-interrupted', () => recoveryState() === 'interrupted', 'interrupted state');
  check(text().includes('Work was interrupted') && text().includes('Resume checks the remaining 53 against their originals before reading them; the 12 kept are not redone.') && enabled('Resume unchanged work'), 'interrupted: explains and resumes only the remaining work');
  await scene('recovery-changed', () => recoveryState() === 'changed', 'changed state');
  check(text().includes('2 originals changed. Their previous proposals cannot be accepted.') && enabled('Review changed files') && !buttons('Resume unchanged work').length, 'changed: stale work cannot resume; review the changed files');
  await click('Review changed files');
  const chosen = JSON.parse(calls.find(c => c.startsWith('choose:'))?.slice(7) ?? 'null');
  check(JSON.stringify(chosen) === JSON.stringify({ purpose: 'task', items: [], paths: [`${hex(10)}/Canal-01.jpg`, `${hex(10)}/Street-02.jpg`], from: 'process', route: { at: 'task', taskId: 'describe-pictures' } }), `changed: Choose files is asked for exactly the changed paths, back to the task (${JSON.stringify(chosen)})`);
  check(JSON.stringify([...document.querySelectorAll('[data-choose-files] [data-scope-path]')].map(row => row.getAttribute('data-scope-path'))) === JSON.stringify([`${hex(10)}/Canal-01.jpg`, `${hex(10)}/Street-02.jpg`]), 'changed: Choose files lists exactly those originals');
  await scene('recovery-changed-unnamed', () => recoveryState() === 'changed', 'changed, paths not named');
  check(enabled('Review the task') && !buttons('Review changed files').length, 'changed without named paths: Review the task');
  await click('Review the task');
  check(calls.includes('view:task') && !calls.some(c => c.startsWith('choose:')), 'changed without named paths: opens the task view, not Choose files');
  await scene('recovery-away', () => recoveryState() === 'away', 'away state');
  check(text().includes('Pictures is not connected. 53 waiting items are in it. Records remain readable.') && enabled('Reconnect and recheck') && !buttons('Resume unchanged work').length, 'away: names the folder; reconnect before resume');
  await click('Reconnect and recheck');
  check(calls.includes('enter:1') && await until(() => recoveryState() === 'paused') && enabled('Resume unchanged work'), 'away: reconnect returns to a reviewable continuation');
  await scene('recovery-unchecked', () => recoveryState() === 'paused', 'unchecked state');
  check(text().includes('Changed originals: not checked.'), 'unchecked: more results than are checked says not checked');
  // Review fixes (6239381). P1: a run that no longer matches its saved task is never resumed.
  await scene('recovery-incompatible', () => recoveryState() === 'incompatible', 'a changed task is its own state');
  check(text().includes('The task changed since this run — review before running.') && !buttons('Resume unchanged work').length && enabled('Review the task'), 'incompatible: no Resume; the task is reviewed first');
  await click('Review the task');
  check(calls.includes('view:task') && !calls.some(c => c.startsWith('run:')), 'incompatible: Review the task opens the task view and runs nothing');
  // P2: no current summary, no Resume.
  await scene('recovery-summary-fails', () => recoveryState() === 'unknown', 'a failed summary is unknown');
  check(!enabled('Resume unchanged work') && text().includes('MultiWell could not read what this run kept.'), 'summary fails: Resume is not offered');
  await scene('recovery-stale', () => recoveryState() === 'interrupted', 'first summary says interrupted');
  check(await until(() => recoveryState() !== 'interrupted', 6000) && !enabled('Resume unchanged work'), `stale: a finished run is not shown with its old interrupted summary (${recoveryState()})`);
  // P2: an interruption after the first summary is found while the ledger says active, one summary at a time.
  await scene('running-interrupt-later', () => runningState() === 'active', 'starts as running');
  check(await until(() => runningState() === 'interrupted', 20000), 'interrupt later: the running view rereads the summary and says interrupted');
  await delay(13000);
  check(maxInFlight <= 1, `interrupt later: summaries never overlap (${maxInFlight} at once)`);
  // Follow-up 1: a paused run whose task is edited elsewhere is read again; Resume does not stay offered.
  await scene('recovery-task-edited', () => recoveryState() === 'paused' && enabled('Resume unchanged work'), 'paused, resumable');
  W.tasks[0] = { ...W.tasks[0], version: 2, instruction: 'Describe this picture differently.' };
  W.summary = { ...W.summary!, compatible: false };
  window.dispatchEvent(new Event('focus'));     // the task list is read again, as after an edit in the task view
  check(await until(() => recoveryState() === 'incompatible', 6000) && !buttons('Resume unchanged work').length, `task edited: the summary is read again and Resume is withdrawn (${recoveryState()})`);
  await scene('blocker-pause', () => enabled('Pause job'), 'the blocker offers Pause job');
  await click('Pause job');
  check(calls.includes('pauseBlocking') && await until(() => enabled('See what is kept')), 'blocker: after the pause, the way to what is kept stays though the worker is free');
  await click('See what is kept');
  check(await until(() => recoveryState() === 'blocking') && text().includes('18 of 120 retained. This job is paused; My pics has not started.'), 'blocker: See what is kept opens recovery for that exact job');
  await scene('recovery-blocking', () => recoveryState() === 'blocking', 'blocking state');
  check(text().includes('Read scanned text · Research archive') && text().includes('18 of 120 retained. This job is paused; My pics has not started.') && enabled('Return to My pics task'), 'blocking: the paused job and this vault\'s waiting work');
  check(!calls.some(c => c.startsWith('runSummary')), 'blocking: another vault\'s run is never read from here');
  await click('Return to My pics task');
  check(calls.includes('view:searchable'), 'blocking: Return to the task opens Make searchable');
  // Electron's minimum content width is 900 px. Constrain this scene without resizing the other fixtures.
  await scene('running-narrow', () => !!document.querySelector('[data-work="running"] button'), 'the work entry is shown at 900 px');
  const narrowed = document.querySelector<HTMLButtonElement>('[data-work="running"] button');
  const label = narrowed?.querySelector('span');
  const fullName = `${narrowTask} · 12 of 65 complete`;
  check(!!label && getComputedStyle(label).textOverflow === 'ellipsis' && label.scrollWidth > label.clientWidth,
    'narrow work line: the overflowing button label ends with an ellipsis');
  check(!!narrowed && (narrowed.getAttribute('aria-label') ?? narrowed.textContent) === fullName &&
    narrowed.title === fullName && !label?.closest('[aria-hidden="true"]'), 'narrow work line: the full button name remains available');
  if (narrowed) {
    const bounds = narrowed.getBoundingClientRect();
    const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
    check(!!hit && narrowed.contains(hit) && !narrowed.disabled, 'narrow work line: the button is reachable');
    await click(fullName);
    check(calls.includes('view:running'), 'narrow work line: clicking opens the running job');
  }
  document.getElementById('result')!.textContent = failures.length ? `FAIL\n${failures.join('\n')}` : 'PASS';
}

const scene = location.hash.slice(1);
if (!scene || scene === 'check') void checks().catch(error => { document.getElementById('result')!.textContent = `FAIL\n${String(error)}\n${failures.join('\n')}`; });
else draw(scene);
