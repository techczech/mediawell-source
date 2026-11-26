// Synthetic renderer fixture for returning later (contract `complete`, ticket 17): the receipts at the top of Process
// and triage, with a fake `archiveDesktop.tasks`. Never imported by the application entry. Open with a hash:
//   #check            runs every assertion below and writes PASS or the failures into #result
//   #<scene>          draws one state and stops, for a screenshot
// Run from the repo root with `~/.local/bin/agent-run -- npm run test:renderer`.
// Scenes: complete-reopen complete-saved complete-done worklist-line (the reopen world, Process shown before this session)
// Names and counts are the walkthrough's synthetic My pics example: 12 complete = 3 accepted + 9 pending; 53 remain.
import { createRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ModelsScreen } from './models-screen';
import { useModelWork } from './models-session';
import { VaultStatus, WORKLIST, type ProcessView } from './process-worklist';
import { COMPLETE, resetShownVaults } from './process-receipt';
import type { VaultSession } from './vault-session';
import type { Coverage, EmbedCover, Organisation, Receipt, RunView, SearchPlan, TaskRow } from './tasks-api';
import './session-styles.css';
import './archive-desktop.css';
import './mediawell-views.css';

const respond = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const hex = (n: number) => n.toString(16).padStart(32, '0');
const calls: string[] = [];
let inFlight = 0, maxInFlight = 0;

const run = (state: string, done: number, remaining: number, over: Partial<RunView> = {}): RunView => ({ runId: 'run-pics', taskId: 'describe-pictures', mode: 'run', state, reason: null, review: true,
  total: done + remaining, done, skipped: 0, failed: 0, remaining, sent: null, createdAt: '2026-11-10T09:00:00Z', finishedAt: null, ...over });
const task = (name: string, id: string, over: Partial<TaskRow> = {}): TaskRow => ({ id, name, instruction: 'Describe the visible place.', scope: { type: 'kind', kinds: ['image'] } as TaskRow['scope'], schedule: 'manual', review: true,
  created_at: '2026-11-10', version: 1, model: { source: 'multiwell', id: 'generation' }, output: { kind: 'description', field: 'description' }, lastRun: null, ...over });
const search = task('Make searchable', 'make-searchable', { scope: { type: 'vault' }, review: false, model: { source: 'multiwell', id: 'embedding' }, output: { kind: 'embedding', field: 'embedding' },
  lastRun: run('finished', 0, 70, { runId: 'run-search', taskId: 'make-searchable', review: false, createdAt: '2026-11-11T08:00:00Z' }) });
const receipt = (over: Partial<Receipt>): Receipt => ({ taskId: 'describe-pictures', review: true, scope: 65, latestRun: null, completed: 0, accepted: 0, awaiting: 0, rejected: 0, remaining: 65, failed: 0, sampleOnly: false, everRan: false, ...over });
const gallery = (id: string, name: string, updated: string): Organisation => ({ id, type: 'gallery', name, created_at: '2026-11-01', updated_at: updated, filter: { category: 'Waterways', kinds: ['image'] }, layout: 'gallery' });

const unread = 'MultiWell could not read what this task left.';
const refused = 'This vault is no longer available.';
let sceneName = '';
let batches = 0;

type World = { tasks: TaskRow[]; receipts: Record<string, Receipt>; galleries: Organisation[]; accepted: number; waiting: number };
function world(name: string): World {
  const describe = 'describe-pictures';
  if (name === 'complete-read-text') {
    const last = run('finished', 3, 62);
    return { tasks: [task('Read picture text', describe, { output: { kind: 'read_text', field: 'read_text' }, lastRun: last })],
      galleries: [], accepted: 1, waiting: 1,
      receipts: { [describe]: receipt({ latestRun: last, completed: 3, accepted: 1, awaiting: 1, rejected: 1, remaining: 62, everRan: true }) } };
  }
  if (name === 'complete-saved') return { tasks: [task('Describe places and visible writing', describe)], galleries: [], accepted: 0, waiting: 0,
    receipts: { [describe]: receipt({ sampleOnly: true }) } };
  if (name === 'complete-done') {
    const last = run('finished', 65, 0, { finishedAt: '2026-11-11T10:42:00Z' });
    return { tasks: [task('Describe places and visible writing', describe, { lastRun: last }), search], galleries: [gallery('g-water', 'Waterways', '2026-11-09')], accepted: 65, waiting: 0,
      receipts: { [describe]: receipt({ latestRun: last, completed: 65, accepted: 65, remaining: 0, everRan: true }) } };
  }
  const last = run(name === 'complete-running' ? 'running' : 'paused', 12, 53);
  return { tasks: [task('Describe places and visible writing', describe, { lastRun: last }), task('List topics', 'list-topics', { scope: { type: 'kind', kinds: ['document', 'pdf', 'text'] } as TaskRow['scope'], output: { kind: 'tags', field: 'tags' } })], accepted: 3, waiting: 9,
    galleries: [gallery('g-old', 'Street signs', '2026-11-02'), gallery('g-water', 'Waterways', '2026-11-09')],
    receipts: { [describe]: receipt({ latestRun: last, completed: 12, accepted: 3, awaiting: 9, remaining: 53, everRan: true }), 'list-topics': receipt({ taskId: 'list-topics', scope: 5, remaining: 5 }) } };
}
let W = world('complete-reopen');
const cover = (): Coverage => ({ kinds: { image: { items: 65, recorded: W.accepted + W.waiting, fields: W.accepted ? { description: W.accepted } : {}, waiting: W.waiting, waitingBy: W.waiting ? { 'describe-pictures': W.waiting } : {}, acceptedBy: W.accepted ? { 'describe-pictures': W.accepted } : {} }, document: { items: 5, recorded: 0, fields: {}, waiting: 0 } }, unreadable_records: 0 });
const emb: EmbedCover = { kinds: { image: { items: 65, embedded: 0, changed: 0, waiting: 65, places: 0, words: 0 } }, total: { items: 70, embedded: 0, changed: 0, waiting: 70, places: 0, words: 0 }, removed: 0, compatible: true };
const plan: SearchPlan = { items: 70, toDo: { image: 65, document: 5 }, coverage: emb, blocked: null, blocker: null, queueable: false, searchRun: null, model: { name: 'EmbeddingGemma 2', status: 'ready', sizeBytes: 1.5e9, downloadBytes: 0 },
  time: { measured: false, items: 70 }, runs: 'this-mac', leaves: false, rebuild: { needed: false, vectors: 0, cost: '' } };

window.archiveDesktop = {
  version: 'synthetic-renderer',
  tasks: {
    list: async () => structuredClone(W.tasks), coverage: async () => cover(),
    searchPlan: async () => { calls.push('searchPlan'); return structuredClone(plan); },
    searchReadiness: async () => structuredClone(plan), searchCoverage: async () => { calls.push('searchCoverage'); return structuredClone(emb); },
    models: async () => ({ models: [], states: { lmstudio: 'not-running' } }),
    receipts: async (vault: string) => {
      calls.push(`receipts:${vault}`); inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      const scene = sceneName;
      batches++;
      const receipts: Record<string, Receipt | { error: string }> = structuredClone(W.receipts);
      try {
        await delay(60);
        if (scene === 'complete-refused' && batches === 1) throw new Error(`BrowseRefused: ${refused}`);
        if (scene === 'complete-unread' || scene === 'complete-retry-refused') receipts['list-topics'] = { error: unread };
        const changing = scene === 'complete-changing';
        return { receipts, ...(changing ? { changing: true } : {}) };
      } finally { inFlight--; }
    },
    receipt: async (vault: string, id: string) => {
      calls.push(`receipt:${vault}:${id}`);
      if (sceneName === 'complete-retry-refused') throw new Error(`BrowseRefused: ${refused}`);
      return structuredClone(W.receipts[id]);
    },
    organisations: async () => ({ entries: structuredClone(W.galleries), revision: 'r1' }), saveOrganisation: async () => { throw new Error('not in this fixture'); },
    run: async (_vault: string, id: string) => { calls.push(`run:${id}`); return run('running', 12, 53); },
    failures: async () => ({ failures: [] }), reviewItems: async () => ({ items: [], nextOffset: null, unreadable: 0 }), archiveItems: async () => ({ items: [], categories: [], nextOffset: null, unreadable: 0 }),
    status: async () => run('paused', 12, 53), pause: async () => run('paused', 12, 53), stop: async () => run('stopped', 12, 53),
  },
} as unknown as typeof window.archiveDesktop;
window.fetch = (async (input: RequestInfo | URL) => {
  const path = String(input).replace(/^\/api\//, '');
  if (path === 'desktop/state') return respond({ version: 's', models: [{ id: 'generation', name: 'Grounded answers', size_bytes: 3.1e9, status: 'ready', packages_ready: true }, { id: 'embedding', name: 'Recording search', size_bytes: 1.5e9, status: 'ready', packages_ready: true }], settings: {}, job: { state: 'idle', queued: 0, completed: 0 } });
  return respond({ detail: `Unimplemented synthetic fixture: ${path}` }, 404);
}) as typeof fetch;

const here = () => ({ vaultId: hex(1), name: 'My pics', createdAt: '2026-10-01', lastOpenedAt: null, localOnly: true, record: { name: 'My pics record', displayPath: '~/r', disk: null, state: 'available' as const },
  folders: [{ folderId: hex(10), name: 'Phone pictures', displayPath: '~/Phone', disk: null, state: 'available' as const, location: { locationId: hex(11) } }] });
const sessionOf = (): VaultSession => ({ available: true, vaults: [here()], listError: '', reload: async () => null, current: { view: here(), searchable: true }, opening: null, error: '', clearError() {}, notes: [], say() {}, dismiss() {},
  enter: async () => true, leave() {}, addFolder: async () => {}, relocate: async () => {}, chooseRecord: async () => {},
  rename: async () => true, removeVault: async () => true, setLocalOnly: async () => true }) as unknown as VaultSession;
const shellOf = () => ({ bindings: { palette: '⌘⇧P', cheat: '⌘/' }, onPalette() {}, onCheat() {}, onSettings() {}, heading: createRef<HTMLHeadingElement>(), findInput: createRef<HTMLInputElement>() });

function Harness({ start }: { start: ProcessView }) {
  const work = useModelWork(hex(1));
  const [view, setView] = useState<ProcessView>(start);
  const session = sessionOf();
  const go = (next: ProcessView) => { calls.push(`view:${next.at}${next.taskId ? `:${next.taskId}` : ''}`); setView(next); };
  return <ModelsScreen session={session} shell={shellOf()} work={work} view={view} onView={go} itemsLine="70 items"
    status={<VaultStatus session={session} work={work} onWork={go} />} onVaults={() => {}} onNew={() => {}} onSwitch={() => {}}
    onFiles={() => { calls.push('files'); }} onShelf={() => {}} onProcessing={() => {}} onExplore={() => { calls.push('explore'); }} onOpenGallery={entry => { calls.push(`gallery:${entry.id}`); }} />;
}
let root: ReturnType<typeof createRoot> | null = null;
/** `again`: Process was already shown for this vault in this session. `start`: the view the place opens on. */
function draw(scene: string, { again = scene === 'worklist-line', start = ['complete-saved', 'complete-unread', 'complete-retry-refused', 'complete-refused', 'complete-changing', 'complete-running'].includes(scene) ? COMPLETE : WORKLIST }: { again?: boolean; start?: ProcessView } = {}) {
  sceneName = scene; batches = 0;
  W = world(scene === 'worklist-line' ? 'complete-reopen' : scene);
  resetShownVaults(again ? [hex(1)] : []);
  inFlight = 0; maxInFlight = 0;
  root?.unmount();
  document.getElementById('root')!.innerHTML = '';
  root = createRoot(document.getElementById('root')!);
  root.render(<div className="mw-app mw-view-folder" style={{ height: '100vh' }}><Harness start={start} /></div>);
}

// ---- checks ----
const text = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');
const buttons = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].filter(b => (b.textContent ?? '').trim() === label || b.getAttribute('aria-label') === label);
const enabled = (label: string) => buttons(label).some(b => !b.disabled);
const click = async (label: string) => { const b = buttons(label).find(entry => !entry.disabled); if (!b) throw new Error(`no button ${label}`); b.click(); await delay(80); };
const until = async (test: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (test()) return true; await delay(40); } return test(); };
const failures: string[] = [];
const check = (ok: boolean, what: string) => { if (!ok) failures.push(what); };
const card = (state: string) => document.querySelector<HTMLElement>(`[data-receipts] [data-receipt="${state}"]`);
/** The counts a card shows, as numbers by label: "12 of 65 pictures" gives 12 and the scope 65. */
const shown = (el: HTMLElement) => {
  const rows = Object.fromEntries([...el.querySelectorAll('dl [data-count]')].map(row => [row.querySelector('dt')!.textContent ?? '', row.querySelector('dd')!.textContent ?? '']));
  const number = (label: string) => rows[label] === undefined ? 0 : Number(rows[label].replace(/,/g, '').split(' ')[0]);
  const scope = rows.Completed ? Number(rows.Completed.replace(/,/g, '').split(' of ')[1].split(' ')[0]) : NaN;
  return { rows, scope, completed: number('Completed'), accepted: number('Accepted into records'), awaiting: number('Awaiting review'), rejected: number('Rejected'), remaining: number('Remaining to process'), failed: number('Still failing') };
};
const addsUp = (name: string, el: HTMLElement) => {
  const n = shown(el);
  check(n.completed === n.accepted + n.awaiting + n.rejected, `${name}: completed is accepted + awaiting + rejected (${JSON.stringify(n.rows)})`);
  check(n.scope === n.completed + n.remaining + n.failed, `${name}: the scope is completed + remaining + failed (${JSON.stringify(n.rows)})`);
  return n;
};
const twoBars = (name: string) => check(document.querySelectorAll('.aw-bar').length === 1 && document.querySelectorAll('.mx-fbar').length === 1 && !document.querySelector('.mx-ban,.mw-banner,.banner')
  && !document.querySelector('[data-receipts] [role=alert]') && !!document.querySelector('.pt-body > [data-receipts]'), `${name}: two top bars, the receipts are part of the page, no banner`);

async function checks() {
  const scene = async (name: string, ready: () => boolean, what: string, options?: Parameters<typeof draw>[1]) => { calls.length = 0; draw(name, options); check(await until(ready), `${name}: ${what}`); };
  const lastLine = () => (document.querySelector('[data-last-work]')?.textContent ?? '').replace(/\s+/g, ' ');
  // Reopened partial run: 12 complete = 3 accepted + 9 pending; 53 remain; no failures.
  // The first showing of Process in the session opens on the summary: a task that ran has work waiting and remaining.
  await scene('complete-reopen', () => !!card('reopen') && !!card('saved'), 'one reply fills both cards and the first showing lands on Return later');
  if (!card('reopen')) throw new Error('The receipt batch did not fill the summary.');
  check(calls.includes('view:complete') && text().includes('Return later — done and remaining') && enabled('Back to worklist') && !document.querySelector('.pt-work'), 'reopen: its own view, not a block above the worklist');
  const reopen = card('reopen')!;
  check(!!card('saved') && maxInFlight === 1 && calls.filter(c => c.startsWith('receipts:')).join() === `receipts:${hex(1)}`, 'reopen: both tasks use one request for this vault');
  check(calls.filter(c => c === 'searchPlan').length === 1 && !calls.includes('searchCoverage'), 'reopen: the search plan supplies coverage without another inventory walk');
  check(text().includes('Last work on My pics') && (reopen.textContent ?? '').includes('Describe places and visible writing'), 'reopen: names the vault and the task');
  const n = addsUp('reopen', reopen);
  check(n.completed === 12 && n.scope === 65 && n.accepted === 3 && n.awaiting === 9 && n.remaining === 53 && n.failed === 0, `reopen: the synthetic counts (${JSON.stringify(n.rows)})`);
  check((reopen.textContent ?? '').includes('paused · latest acknowledged results'), 'reopen: the latest run and its state');
  check(enabled('Review 9 proposals') && enabled('Resume remaining 53') && enabled('Reopen saved gallery') && enabled('Browse originals'), 'reopen: the four direct actions');
  check(document.querySelector('[data-reopen-gallery]')?.getAttribute('data-reopen-gallery') === 'g-water' && text().includes('Waterways'), 'reopen: the last saved gallery is the one reopened');
  twoBars('reopen');
  await click('Review 9 proposals');
  check(calls.includes('view:triage:describe-pictures'), `reopen: Review opens triage of this task (${calls.join(' ')})`);
  await scene('complete-reopen', () => !!card('reopen'), 'drawn again');
  await click('Back to worklist');
  check(await until(() => lastLine() === 'Last work: Describe places and visible writing · 9 awaiting review · 53 remaining · See summary'), `worklist: one line names the latest work (${lastLine()})`);
  check(!document.querySelector('.pt-work [role=alert], .pt-work .banner') && !!document.querySelector('.pt-list [data-last-work]'), 'worklist: the line is part of the list, not a banner');
  const starterRows = [...document.querySelectorAll('.pt-row')].map(row => (row.textContent ?? '').replace(/\s+/g, ' ')).filter(row => /Describe/.test(row));
  check(starterRows.length === 1 && starterRows[0].startsWith('Describe places and visible writing') && !starterRows[0].includes('Not run yet'), `worklist: the renamed task is the picture starter's row (${starterRows.join(' | ')})`);
  await click('See summary');
  check(!!card('reopen') && calls.filter(c => c === 'view:complete').length === 2, 'worklist: See summary opens Return later (after the landing)');
  await scene('complete-read-text', () => lastLine().includes('1 reading waits for review'),
    'the Read text worklist summary uses reading terminology', { again: true });
  await click('See summary');
  check(await until(() => !!card('reopen') && enabled('Review 1 reading')), 'Read text receipts offer Review 1 reading');
  check(card('reopen')?.textContent?.includes('Readings waiting for review') === true &&
    card('reopen')?.textContent?.includes('Discarded') === true, 'Read text receipts distinguish pending and discarded readings');
  check(!/\b(proposal|rejected|results)\b/i.test(card('reopen')?.textContent ?? ''), 'Read text receipts have no generic proposal wording');
  // Later showings in the session open on the worklist.
  await scene('worklist-line', () => !!lastLine(), 'the second showing stays on the worklist', { again: true });
  await delay(300);
  check(!calls.includes('view:complete') && !!document.querySelector('.pt-work') && !card('reopen'), 'second showing: the worklist, with its line');
  await scene('complete-reopen', () => !!card('reopen'), 'drawn again');
  await click('Resume remaining 53');
  check(calls.includes('run:describe-pictures'), 'reopen: Resume remaining uses the task\'s run');
  await click('Reopen saved gallery');
  check(calls.includes('gallery:g-water'), 'reopen: Reopen saved gallery opens it in Explore');
  await click('Browse originals');
  check(calls.includes('files'), 'reopen: Browse originals goes to Files');
  // Saved only: nothing ran, and the sample added nothing.
  await scene('complete-saved', () => !!card('saved'), 'the saved task is drawn');
  const saved = card('saved')!;
  check((saved.textContent ?? '').includes('Task saved for later') && (saved.textContent ?? '').includes('Nothing ran. Trying a sample did not add anything to the record.'), 'saved: says nothing ran and the sample added nothing');
  check(!saved.querySelector('dl') && !buttons('Resume remaining 65').length && !document.querySelector('[data-receipts] [data-reopen-gallery]'), 'saved: no counts, no resume, and no gallery to reopen when none is saved');
  check(enabled('Browse originals'), 'saved: Browse originals stays');
  twoBars('saved');
  await click('Review and start task');
  check(calls.includes('view:task:describe-pictures'), 'saved: Review and start task opens the task');
  await scene('complete-saved', () => !!document.querySelector('.pt-work .pt-row'), 'saved only, opened plainly', { start: WORKLIST });
  await delay(300);
  check(!calls.includes('view:complete') && !document.querySelector('[data-last-work]'), 'saved: a task that never ran neither lands on the summary nor has a last-work line');
  // All reviewed: the record holds all 65; search coverage is a separate check.
  // Nothing waiting or remaining: the first showing stays on the worklist; its line leads to the summary.
  await scene('complete-done', () => lastLine() === 'Last work: Describe places and visible writing · 0 awaiting review · 0 remaining · See summary', 'the first showing with nothing left stays on the worklist');
  await delay(300);
  check(!calls.includes('view:complete') && !card('done'), 'done: no landing on the summary');
  await click('See summary');
  check(await until(() => !!card('done')), 'done: See summary shows the reviewed task');
  const done = card('done')!;
  const d = addsUp('done', done);
  check(d.accepted === 65 && d.remaining === 0 && d.awaiting === 0, `done: all 65 accepted (${JSON.stringify(d.rows)})`);
  check((done.textContent ?? '').includes('65 descriptions accepted') && (done.textContent ?? '').includes('Search coverage is checked separately.'), 'done: description completion does not claim search coverage');
  check(!buttons('Resume remaining 0').length && !/Review \d+ proposal/.test(done.textContent ?? ''), 'done: nothing to review or resume');
  check(!document.querySelector('[data-receipts] [data-task="make-searchable"]'), 'done: Make searchable has no receipt; it has its own check');
  twoBars('done');
  await click('Check search coverage');
  check(calls.includes('view:searchable'), 'done: Check search coverage opens Make searchable');
  await scene('complete-unread', () => !!card('unread') && !!card('reopen'), 'the unread task leaves the healthy counts visible');
  check(!!card('reopen') && shown(card('reopen')!).awaiting === 9, 'unread: the healthy task keeps its counts');
  const retry = card('unread')?.querySelector('button');
  check(!!retry && !retry.disabled && retry.textContent === 'Try again' && !!card('unread')?.textContent?.includes(unread),
    'unread: the task says what could not be read and offers retry');
  if (retry) {
    await click('Try again');
    check(await until(() => !!card('saved') && !card('unread')), 'unread: the single receipt fills its card');
    check(calls.filter(call => call.startsWith('receipt')).join() === `receipts:${hex(1)},receipt:${hex(1)}:list-topics`,
      'unread: retry reads only the unread task');
  }
  await scene('complete-refused', () => text().includes(refused), 'the batch refusal is visible');
  check(text().split(refused).length === 2 && buttons('Try again').length === 1 && !card('unread') &&
    !!document.querySelector('.pt-rc-main > [role="status"]')?.textContent?.includes(refused), 'refused: one notice above the cards and one batch retry');
  if (enabled('Try again')) {
    await click('Try again');
    check(await until(() => !!card('reopen') && !!card('saved')), 'refused: retry refills both cards');
    check(calls.filter(call => call.startsWith('receipt')).join() === `receipts:${hex(1)},receipts:${hex(1)}`,
      'refused: retry reads the batch again');
  }
  await scene('complete-retry-refused', () => !!card('unread'), 'the unread task can retry');
  await click('Try again');
  check(await until(() => !!card('unread')?.textContent?.includes(refused)) && !!card('reopen'),
    'single-task refusal: the card says why and other counts remain');
  const changing = 'This vault changed while MultiWell was reading these counts.';
  await scene('complete-changing', () => !!card('reopen'), 'the cards still show the returned counts');
  await delay(250);
  check(batches === 1 && !!card('reopen') && shown(card('reopen')!).remaining === 53 &&
    text().split(changing).length === 2, 'changing: one notice and no renderer re-read');
  await scene('complete-running', () => !!card('reopen'), 'the running task still has its receipt');
  check(batches === 1 && !!card('reopen')?.textContent?.includes('running now') && !text().includes(changing),
    'running: one request and the existing running state instead of a change notice');
  document.getElementById('result')!.textContent = failures.length ? `FAIL\n${failures.join('\n')}` : 'PASS';
}

const scene = location.hash.slice(1);
if (!scene || scene === 'check') void checks().catch(error => { document.getElementById('result')!.textContent = `FAIL\n${String(error)}\n${failures.join('\n')}`; });
else draw(scene);
