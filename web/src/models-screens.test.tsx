// Synthetic renderer fixture for the Models place, the Model shelf and Find, with fake `archiveDesktop.tasks`,
// `archiveDesktop.modelShelf` and a fake engine over fetch. Never imported by the application entry. Open with a hash:
//   #check            runs every assertion below and writes PASS or the failures into #result
//   #<scene>          draws one state and stops, for a screenshot
// Run: in web/, `npx vite build --config vite.fixture.config.ts` (writes /tmp/mwfixture), then
//   chrome-headless-shell --no-sandbox --allow-file-access-from-files --virtual-time-budget=60000 --dump-dom \
//     file:///tmp/mwfixture/src/models-screens.test.html#check      (add --screenshot=<png> for a scene)
// Scenes: work-fresh work-usual work-running work-waiting work-review work-localoff
//         shelf-usual shelf-fresh shelf-downloading shelf-confirm shelf-packages shelf-failed shelf-lmoff shelf-keyadded shelf-addkey shelf-keyfailed
//         find-this find-all find-some find-none find-words find-words-none
import { createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { ModelsScreen } from './models-screen';
import { ShelfScreen } from './model-shelf';
import { FindScreen, locate } from './find-screen';
import { useModelWork } from './models-session';
import type { VaultSession } from './vault-session';
import type { BrowseController } from './mediawell-browse-controller';
import type { Coverage, DesktopModelRow, EmbedCover, FindAnswer, FindHit, FindRequest, OfferedModel, SearchPlan, Service, TaskRow, TaskSpec } from './tasks-api';
import './session-styles.css';
import './archive-desktop.css';
import './mediawell-views.css';

const respond = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const hex = (n: number) => n.toString(16).padStart(32, '0');
const GB = 1e9;

// ---- the fake world, rebuilt for each scene ----
const calls: string[] = [];
type World = { models: DesktopModelRow[]; tasks: TaskRow[]; cover: Coverage; emb: EmbedCover; plan: SearchPlan; lm: 'running' | 'not-running'; offered: OfferedModel[]; services: Service[]; localOnly: boolean; keyAnswer: { ok: true } | { ok: false; error: string } };
const own = (id: string, name: string, size: number, status = 'ready', extra: Partial<DesktopModelRow> = {}): DesktopModelRow => ({ id, name, size_bytes: size * GB, status, packages_ready: true, licence: 'x', ...extra });
const kinds = (a: number, v: number, i: number, p: number, d: number): Coverage['kinds'] => ({
  audio: { items: a, recorded: 0, fields: {}, waiting: 0 }, video: { items: v, recorded: 0, fields: {}, waiting: 0 }, image: { items: i, recorded: 0, fields: {}, waiting: 0 },
  pdf: { items: p, recorded: 0, fields: {}, waiting: 0 }, document: { items: d, recorded: 0, fields: {}, waiting: 0 } });
const task = (name: string, scope: string[], model: { source: string; id: string }, over: Partial<TaskRow> = {}): TaskRow => ({
  id: name.toLowerCase().replace(/\W+/g, '-'), name, instruction: `${name}: the instruction the person wrote.`, scope: { type: 'kind', kinds: scope } as TaskRow['scope'], schedule: 'manual', review: true, created_at: '2026-10-29', version: 1, model,
  output: { kind: 'description', field: 'description' }, lastRun: null, ...over });
const run = (state: string, done: number, remaining: number, over: Record<string, unknown> = {}) => ({ runId: 'run1', taskId: 'x', mode: 'run' as const, state, reason: null, review: true, total: done + remaining, done, skipped: 0, failed: 0, remaining, sent: null, createdAt: '2026-10-29', finishedAt: state === 'finished' ? '2026-10-30T12:00:00Z' : null, ...over });
const GEN = { source: 'multiwell', id: 'generation' };
function world(name: string): World {
  const installed = [own('transcription', 'Speech transcription', 2.5), own('embedding', 'Recording search', 1.5), own('generation', 'Grounded answers', 3.1)];
  const w: World = {
    models: installed, tasks: [], cover: { kinds: kinds(220, 120, 610, 260, 190), unreadable_records: 0 }, lm: 'running', localOnly: true, keyAnswer: { ok: true },
    offered: [{ source: 'lmstudio', id: 'qwen-vl-7b', name: 'Qwen2.5-VL 7B', reads: ['text', 'document', 'pdf', 'image', 'video'], runs: 'this-mac', provider: null, issue: null },
      { source: 'lmstudio', id: 'gemma-12b', name: 'Gemma 3 12B', reads: ['text', 'image'], runs: 'this-mac', provider: null, issue: null }],
    services: [{ id: 'openai', company: 'OpenAI', key: false }, { id: 'openrouter', company: 'OpenRouter', key: false }, { id: 'anthropic', company: 'Anthropic', key: false }, { id: 'google', company: 'Google', key: false }],
    emb: { kinds: { audio: { items: 220, embedded: 0, changed: 0, waiting: 220, places: 0, words: 0 }, image: { items: 610, embedded: 100, changed: 0, waiting: 510, places: 100, words: 0 }, pdf: { items: 260, embedded: 190, changed: 0, waiting: 70, places: 400, words: 120 }, document: { items: 190, embedded: 0, changed: 0, waiting: 190, places: 0, words: 0 } }, total: { items: 1280, embedded: 290, changed: 0, waiting: 990, places: 500, words: 120 }, removed: 0, compatible: true },
    plan: { items: 1280, toDo: { audio: 220, image: 510, pdf: 70, document: 190 }, coverage: null as never, blocked: null, model: { name: 'Recording search', status: 'ready', sizeBytes: 1.5 * GB, downloadBytes: 0 }, time: { measured: false, items: 990 }, runs: 'this-mac', leaves: false, rebuild: { needed: false, vectors: 500, cost: '' } },
  };
  if (name === 'work-fresh') { for (const line of Object.values(w.emb.kinds)) { line!.waiting = line!.items; line!.embedded = 0; line!.places = 0; line!.words = 0; } w.emb.total = { items: 1280, embedded: 0, changed: 0, waiting: 1280, places: 0, words: 0 }; w.plan.toDo = { audio: 220, image: 610, pdf: 260, document: 190 }; }
  w.plan.coverage = w.emb;
  const done = (cover: Coverage['kinds']) => { w.cover = { kinds: cover, unreadable_records: 0 }; };
  if (name === 'work-usual' || name === 'work-running' || name === 'work-waiting' || name === 'work-review' || name === 'work-localoff') {
    const base = kinds(220, 120, 610, 260, 190);
    base.audio!.fields = { transcript: 120 }; base.video!.fields = { transcript: 92 };
    done(base);
    w.tasks = [task('Transcribe speech', ['audio', 'video'], { source: 'multiwell', id: 'transcription' }, { schedule: 'arrival', review: false, lastRun: run('finished', 212, 128) }),
      task('Describe pictures', ['image'], GEN), task('Find rent arrears in papers', ['document', 'pdf'], GEN, { schedule: 'idle' })];
  }
  if (name === 'work-row-identity') {
    w.tasks = [task('Describe pictures', ['pdf'], {source:'lmstudio',id:'qwen-vl-7b'}, {id:'pdf-description',instruction:'Read PDF pages'}),
      task('Describe pictures', ['image'], {source:'lmstudio',id:'gemma-12b'}, {id:'picture-description',instruction:'Describe pictures separately'})];
    w.cover.kinds.image!.waitingBy = {'picture-description': 3};
  }
  if (name === 'work-running') w.tasks[0].lastRun = run('running', 47, 81);
  if (name === 'work-waiting') { w.models[2] = own('generation', 'Grounded answers', 3.1, 'absent'); }
  if (name === 'work-review') {
    w.tasks[2].lastRun = run('finished', 450, 0);
    w.cover.kinds.pdf!.waiting = 260; w.cover.kinds.document!.waiting = 190; w.cover.kinds.pdf!.waitingBy = { 'find-rent-arrears-in-papers': 260 }; w.cover.kinds.document!.waitingBy = { 'find-rent-arrears-in-papers': 190 };
    // Another task of the same kind has finished too, with nothing waiting: it must not claim the first task's results.
    w.tasks.push(task('Summarise papers locally', ['document', 'pdf'], GEN, { lastRun: run('finished', 450, 0) }));
  }
  if (name === 'work-localoff') {
    w.localOnly = false;
    w.offered.push({ source: 'openai', id: 'gpt-5-mini', name: 'GPT-5 mini', reads: ['text', 'document', 'pdf'], runs: 'leaves', provider: 'OpenAI', issue: null });
    w.tasks.push(task('Summarise papers', ['document', 'pdf'], { source: 'openai', id: 'gpt-5-mini' }, { review: true }));
  }
  if (name === 'shelf-fresh') w.models = [own('transcription', 'Speech transcription', 2.5, 'absent'), own('embedding', 'Recording search', 1.5, 'absent'), own('generation', 'Grounded answers', 3.1, 'absent')];
  if (name === 'shelf-downloading') w.models[0] = own('transcription', 'Speech transcription', 2.5, 'downloading', { downloaded_bytes: 1 * GB });
  if (name === 'shelf-packages') w.models[2] = own('generation', 'Grounded answers', 3.1, 'ready', { packages_ready: false, package_detail: 'local_generation (mlx_vlm, mlx)' });
  if (name === 'shelf-failed') w.models[2] = own('generation', 'Grounded answers', 3.1, 'error');
  if (name === 'shelf-lmoff') { w.lm = 'not-running'; w.offered = []; }
  if (name === 'shelf-keyadded') w.services[0].key = true;
  if (name === 'shelf-keyfailed') w.keyAnswer = { ok: false, error: 'OpenAI did not accept this key. Check that you copied all of it and that it is an OpenAI key, then try again. Nothing was saved.' };
  return w;
}
let W = world('work-fresh');
let removeFails = false;

window.archiveDesktop = {
  version: 'synthetic-renderer',
  tasks: {
    list: async () => { calls.push('list'); return structuredClone(W.tasks); }, coverage: async () => structuredClone(W.cover), searchPlan: async () => structuredClone(W.plan), searchReadiness: async () => structuredClone(W.plan), searchCoverage: async (vault: string) => structuredClone(FIND_COVER[vault] ?? W.emb),
    models: async () => ({ models: structuredClone(W.offered), states: { lmstudio: W.lm } }),
    create: async (_vault: string, spec: TaskSpec) => { calls.push(`create:${spec.name}`); const row = task(spec.name, (spec.scope as { kinds: string[] }).kinds, spec.model); W.tasks.push(row); return row; },
    edit: async (_vault: string, id: string, changes: Partial<TaskSpec>) => { if(Object.keys(changes).some(key=>!['name','instruction','model','output','scope','review','schedule'].includes(key)))throw Error('Unexpected edit field');calls.push(`edit:${id}`); const row=W.tasks.find(t=>t.id===id)!;Object.assign(row,changes);return row; },
    sample: async (_vault:string,id:string,candidates?:unknown[]) => {calls.push(`sample:${id}:${candidates?.length ?? 1}`);return {...run('finished',2,0),runId:'sample-one'};},
    sampleResults: async () => ({...run('finished',2,0),runId:'sample-one',candidates:[{model:{source:'multiwell',id:'generation'},instruction:'First instructions'},{model:{source:'multiwell',id:'generation'},instruction:'Second instructions'}],items:[{path:'synthetic/picture.jpg',candidate:0,state:'done',reason:null,result:{text:'First candidate description'}},{path:'synthetic/picture.jpg',candidate:1,state:'done',reason:null,result:{text:'Second candidate description'}}]}),
    reviewItems: async (_vault:string,id:string) => ({items:calls.includes(`decision:${id}:accept`) ? [] : [{path:'synthetic/picture.jpg',fingerprint:'synthetic-fingerprint',revision:'synthetic-revision',entries:{description:{active:{text:'Accepted earlier description',model:'Earlier local model'}}},proposals:[{id:'proposal-one',field:'description',text:'Proposed new description',model:'Synthetic model',instruction_version:'instruction-v2',generated_at:'2026-11-04',task:id}]}],nextOffset:null,unreadable:0}),
    decideProposal: async (_vault:string,id:string,_path:string,_proposal:string,action:string) => {calls.push(`decision:${id}:${action}`);return {saved:true};},
    archiveItems: async () => ({items:[],categories:[],nextOffset:null,unreadable:0}),
    run: async (_vault: string, id: string) => { calls.push(`run:${id}`); return { cancelled: true as const }; },
    pause: async (_vault: string, id: string) => { calls.push(`pause:${id}`); return run('paused', 47, 81); }, stop: async (_vault: string, id: string) => { calls.push(`stop:${id}`); return run('stopped', 47, 81); },
    status: async () => run('running', 1, 1), makeSearchable: async () => { calls.push('makeSearchable'); return { state: 'queued' }; }, find: async (_vaults: string[], request: FindRequest) => { if (request.method !== 'words') return FOUND; calls.push('find:words'); return WORDS; },
  },
  modelShelf: {
    list: async () => ({ models: structuredClone(W.offered), states: { lmstudio: W.lm }, services: structuredClone(W.services) }),
    addKey: async (service: string, key: string) => { calls.push(`addKey:${service}:${key.length}`); if (W.keyAnswer.ok) W.services.find(entry => entry.id === service)!.key = true; return W.keyAnswer; },
    removeKey: async (service: string) => { calls.push(`removeKey:${service}`); W.services.find(entry => entry.id === service)!.key = false; return { ok: true }; },
  },
} as unknown as typeof window.archiveDesktop;

window.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
  const path = String(input).replace(/^\/api\//, '');
  if (path === 'desktop/state') return respond({ version: 's', models: W.models, settings: {}, job: { state: 'idle', queued: 0, completed: 0 } });
  const asked = path.match(/^desktop\/models\/(download|cancel|remove)$/);
  if (asked && asked[1] === 'remove' && removeFails) return respond({ detail: 'A job is running.' }, 409);
  if (asked) { const id = JSON.parse(String(options?.body)).id; calls.push(`${asked[1]}:${id}`); if (asked[1] === 'remove') W.models = W.models.map(m => m.id === id ? { ...m, status: 'absent' } : m); if (asked[1] === 'download') W.models = W.models.map(m => m.id === id ? { ...m, status: 'downloading', downloaded_bytes: 0 } : m); return respond({ version: 's', models: W.models }); }
  return respond({ detail: `Unimplemented synthetic fixture: ${path}` }, 404);
}) as typeof fetch;

// ---- fake session and browse ----
const vaultView = (id: number, name: string, localOnly = true) => ({ vaultId: hex(id), name, createdAt: '2026-10-01', lastOpenedAt: null, localOnly, record: { name: `${name} record`, displayPath: '~/r', disk: null, state: 'available' as const },
  folders: [{ folderId: hex(id * 10), name: 'Interviews', displayPath: '~/Interviews', disk: null, state: 'available' as const, location: { locationId: hex(id * 10 + 1) } }] });
const here = vaultView(1, 'Housing histories');
const others = [vaultView(2, 'AI talks 2026'), vaultView(3, 'Family photos')];
const sessionOf = (): VaultSession => { const state = { local: W.localOnly };
  return { available: true, vaults: [here, ...others], listError: '', reload: async () => null, current: { view: { ...here, localOnly: state.local }, searchable: true }, opening: null, error: '', clearError() {}, notes: [], say() {}, dismiss() {},
    enter: async () => true, leave() {}, addFolder: async () => {}, relocate: async () => {}, chooseRecord: async () => {}, rename: async () => true, removeVault: async () => true,
    setLocalOnly: async (value: boolean) => { calls.push(`setLocalOnly:${value}`); return value; } } as unknown as VaultSession; };
const item = (name: string, kind: string, folder = '') => ({ id: `${kind}-${name}`, name, kind, folder });
const browseOf = (): BrowseController => ({ state: { collections: { [hex(21)]: { items: [item('Notes.pdf', 'document'), item('Keynote.mp4', 'video')] }, [hex(11)]: { items: [item('Interview 12.mp3', 'audio', ''), item('Interview 7.mp3', 'audio'), item('Letter.pdf', 'document'), ...Array.from({ length: 1237 }, (_, n) => item(`Scan ${n}.jpg`, 'image'))] } }, selectedIds: [] as string[] },
  group: { key: 'g', focus: null }, toggle: (id: string) => { calls.push(`select:${id}`); } }) as unknown as BrowseController;
const shellOf = () => ({ bindings: { palette: '⌘⇧P', cheat: '⌘/' }, onPalette() {}, onCheat() {}, onSettings() {}, heading: createRef<HTMLHeadingElement>(), findInput: createRef<HTMLInputElement>() });

const hit = (id: string, name: string, vault: number, over: Record<string, unknown> = {}): FindHit => ({ id, vault_id: hex(vault), path: `${hex(10)}/${name}`, name, kind: 'audio' as const, text: 'we talked about attention and memory in the lecture', place: { start: 1122, end: 1180 }, score: 0.02, similarity: 0.5, ...over } as FindHit);
let FOUND: FindAnswer = { hits: [], vaults: [] };
let WORDS: FindAnswer = { hits: [], vaults: [], method: 'words' };
let FIND_COVER: Record<string, EmbedCover> = {};
const cover = (audio: [number, number], image: [number, number] = [0, 0]): EmbedCover => ({ kinds: { audio: { items: audio[0], embedded: audio[1], changed: 0, waiting: audio[0] - audio[1], places: 0, words: 0 }, image: { items: image[0], embedded: image[1], changed: 0, waiting: image[0] - image[1], places: 0, words: 0 } },
  total: { items: 0, embedded: 0, changed: 0, waiting: 0, places: 0, words: 0 }, removed: 0, compatible: true });
const line = (vault: number, items: number, over: Record<string, unknown> = {}) => ({ vault_id: hex(vault), searched: items > 0, kinds: items ? { audio: { items, places: items * 3 } } : {}, ...over });
function found(name: string): FindAnswer {
  if (name === 'find-all') return { hits: [hit('a#1', 'Interview 12.mp3', 1), hit('b#1', 'Keynote.mp4', 2, { kind: 'video', place: { start: 1267 } }), hit('c#1', 'Notes.pdf', 2, { kind: 'document', place: { page: 1 }, path: `${hex(20)}/Notes.pdf` })], vaults: [line(1, 806), line(2, 212), line(3, 0, { searched: false, message: 'This vault is not open, or its record folder is not connected.' })] };
  if (name === 'find-some') return { hits: [hit('a#1', 'Interview 12.mp3', 1)], vaults: [line(1, 806), line(3, 0)] };
  if (name === 'find-none') return { hits: [], vaults: [line(1, 806)] };
  return { hits: [hit('a#1', 'Interview 12.mp3', 1), hit('a#2', 'Interview 7.mp3', 1, { place: { start: 134 } })], vaults: [line(1, 806, { dropped: 1 })] };
}

function words(name: string): FindAnswer {
  const cover = { vault_id: hex(1), searched: true, words: { records: 12, fields: { 'record:description': 10, note: 3, tag: 0 }, places: 340, passages: 0 } };
  const hits = name === 'find-words-none' ? [] : [
    hit('p#record:description', 'Canal-01.jpg', 1, { kind: 'image', place: {}, text: 'A footbridge crosses a canal.', match: { source: 'record:description', offsets: [[2, 12]] } }),
    hit('i#at-750', 'Interview 12.mp3', 1, { place: { start: 750, end: 755 }, text: 'We walked over the Footbridge.', match: { source: 'place', offsets: [[19, 29]] } })];
  return { hits, vaults: [cover], method: 'words', terms: ['footbridge'] };
}

// ---- drawing ----
function ModelsHarness(props: { onShelf: (id?: string) => void; onProcessing: () => void }) {
  const work = useModelWork(here.vaultId);
  return <ModelsScreen session={sessionOf()} shell={shellOf()} work={work} itemsLine="1,400 items" onVaults={() => {}} onNew={() => {}} onSwitch={() => {}} onFiles={() => { calls.push('files'); }} onShelf={props.onShelf} onProcessing={props.onProcessing} />;
}
let root: ReturnType<typeof createRoot> | null = null;
function draw(scene: string) {
  W = world(scene);
  FOUND = found(scene);
  WORDS = words(scene);
  FIND_COVER = !scene.startsWith('find-') ? {} : { [hex(1)]: cover([1240, 806], [100, 10]), [hex(2)]: cover([212, 212]), [hex(3)]: cover([8312, 0]) };
  if (scene === 'find-all') FIND_COVER[hex(2)] = cover([300, 212]);
  root?.unmount();
  document.getElementById('root')!.innerHTML = '';
  root = createRoot(document.getElementById('root')!);
  const wrap = (child: React.ReactNode) => root!.render(<div className="mw-app mw-view-folder" style={{ height: '100vh' }}>{child}</div>);
  if (scene.startsWith('work-')) wrap(<ModelsHarness onShelf={id => { calls.push(`shelf:${id ?? ''}`); }} onProcessing={() => { calls.push('processing'); }} />);
  else if (scene.startsWith('shelf-')) wrap(<ShelfScreen shell={shellOf()} focusId={null} onBack={() => { calls.push('back'); }} onProcessing={() => { calls.push('processing'); }} />);
  else wrap(<FindScreen session={sessionOf()} browse={browseOf()} shell={shellOf()} initial={scene === 'find-this' ? 'interview' : 'attention and memory'} onBack={() => {}} onOpenHere={(it, h) => { calls.push(`openHere:${it.name}:${h?.place.start ?? h?.place.page ?? ''}`); }}
    onOpenElsewhere={(id, h) => { calls.push(`openElsewhere:${id.slice(-1)}:${h.name}`); }} onMakeSearchable={() => { calls.push('makeSearchable?'); }} />);
}

// ---- checks ----
const text = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');
const buttons = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].filter(b => (b.textContent ?? '').trim() === label || b.getAttribute('aria-label') === label);
const click = async (label: string, nth = 0) => { const b = buttons(label)[nth]; if (!b) throw new Error(`no button ${label}`); b.click(); await delay(60); };
const until = async (test: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (test()) return true; await delay(40); } return test(); };
const failures: string[] = [];
const check = (ok: boolean, what: string) => { if (!ok) failures.push(what); };
const setValue = (el: HTMLInputElement, value: string) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); };

async function checks() {
  const scene = async (name: string, ready: string) => { calls.length = 0; draw(name); check(await until(() => text().includes(ready)), `${name}: never showed "${ready}"`); if(name.startsWith('work-')) check(await until(()=>!!document.querySelector('.pt-row:not(:disabled)')),`${name}: task coverage did not load`); };
  // Process and triage: real task configuration and review, no implicit run.
  await scene('work-fresh', 'Process and triage');
  check(document.querySelectorAll('.pt-row').length === 4, 'one worklist contains the four starter outcomes');
  check(!document.querySelector('.mx-ban'), 'no stacked running, waiting or review banners');
  check(!!document.querySelector('input[type=checkbox]:checked'), 'vault remains local only');
  (document.querySelectorAll<HTMLButtonElement>('.pt-row')[1]).click(); await delay(100);
  check(text().includes('Configure and review task') || !!document.querySelector('[aria-label="Configure and review task"]'), 'starter opens task panel');
  check(!calls.some(c=>c.startsWith('create:')||c.startsWith('run:')), 'opening configuration creates and runs nothing');
  check(text().includes('610 items in scope'), 'configured picture task uses real coverage count');
  await click('Save task');
  check(calls.includes('create:Describe pictures') && !calls.some(c=>c.startsWith('run:')), 'Save persists task without running it');
  check(await until(()=>text().includes('Accepted earlier description') && text().includes('Proposed new description')), 'accepted record and candidate appear side by side');
  check(text().includes('Synthetic model') && text().includes('instruction-v2'), 'candidate retains model and instruction attribution');
  await click('Accept into record');
  check(calls.includes('decision:describe-pictures:accept'), 'review calls the scoped proposal decision');
  const alternative=document.querySelectorAll<HTMLTextAreaElement>('.pt-panel>label textarea')[1];
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(alternative,'Compare another description');alternative.dispatchEvent(new Event('input',{bubbles:true}));await delay(60);
  await click('Try sample');
  check(await until(()=>text().includes('First candidate description') && text().includes('Second candidate description')), 'sample results are compared side by side');
  check(calls.includes('sample:describe-pictures:2'), 'comparison submits both explicit instruction candidates');
  await click('Run on scope');
  check(calls.includes('run:describe-pictures'), 'explicit Run uses saved task scope');
  check(await until(()=>text().includes('Nothing was sent, and the task did not run.')), 'native run refusal is visible');
  await scene('work-usual', 'Process and triage');
  (document.querySelectorAll<HTMLButtonElement>('.pt-row')[1]).click();await delay(100);
  const instructions=document.querySelector<HTMLTextAreaElement>('.pt-panel>label textarea')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(instructions,'Changed instructions');instructions.dispatchEvent(new Event('input',{bubbles:true}));await delay(60);
  await click('Save task');check(calls.includes('edit:describe-pictures'), 'existing task edits use only editable spec fields');
  await scene('work-row-identity', 'Process and triage');
  let sameNameRows=[...document.querySelectorAll<HTMLButtonElement>('.pt-row')].filter(row=>row.querySelector('b')?.textContent==='Describe pictures');
  check(sameNameRows.length===2,'same-name saved tasks both remain accessible');
  check(!!sameNameRows[0]?.textContent?.includes('Qwen2.5-VL 7B') && !!sameNameRows[0]?.textContent?.includes('260'),'saved starter row uses edited model and PDF scope count');
  check(!!sameNameRows[1]?.textContent?.includes('Gemma 3 12B') && !!sameNameRows[1]?.textContent?.includes('3 awaiting review'),'second same-name task retains its own model and review queue');
  sameNameRows[0]?.click();await delay(100);
  check(document.querySelector<HTMLTextAreaElement>('.pt-panel>label textarea')?.value==='Read PDF pages','starter opens its bound saved task');
  await click('Close');
  sameNameRows=[...document.querySelectorAll<HTMLButtonElement>('.pt-row')].filter(row=>row.querySelector('b')?.textContent==='Describe pictures');
  sameNameRows[1]?.click();await delay(100);
  check(document.querySelector<HTMLTextAreaElement>('.pt-panel>label textarea')?.value==='Describe pictures separately','duplicate-name row opens its distinct saved task');
  await click('Accept into record');
  check(calls.includes('decision:picture-description:accept') && !calls.includes('decision:pdf-description:accept'),'same-name task review preserves exact task authority');
  await scene('work-running', 'Process and triage');
  check(await until(()=>buttons('Pause').length>0 && buttons('Stop').length>0), 'running row has pause and stop');
  await click('Stop');check(calls.includes('stop:run1'), 'Stop calls captured run');
  // Shelf
  await scene('shelf-usual', 'External services');
  check(buttons('Remove').length === 3 && /7\.1 GB in MultiWell's own models/.test(text()), 'shelf: three installed, 7.1 GB');
  check(!/Candidate, not available yet/.test(text()) && !document.querySelector('[data-part=legend]'), 'model management contains no candidate backlog or legend');
  check(/Loaded in LM Studio/.test(text()) && /Qwen2\.5-VL 7B/.test(text()), 'shelf: LM Studio models listed');
  check(buttons('Add key…').length === 4 && /No key added/.test(text()), 'shelf: four services, no key');
  await click('Remove', 1);
  check(/switches off Find and Ask in every vault/.test(text()) && buttons('Remove it').length === 1 && buttons('Keep it').length === 1, 'shelf: Remove asks first and names what stops');
  check(!calls.some(c => c.startsWith('remove:')), 'shelf: nothing removed before the answer');
  check(/shared Hugging Face cache/.test(text()) && /would have to download it again/.test(text()), 'shelf: the question says the model is in the shared cache');
  await click('Keep it'); check(!/switches off Find and Ask/.test(text()) && !calls.some(c => c.startsWith('remove:')), 'shelf: Keep it changes nothing');
  await click('Remove', 1); await click('Remove it'); check(calls.includes('remove:embedding'), 'shelf: Remove it removes');
  check(await until(() => /Not installed/.test(text())), 'shelf: the row then says Not installed');
  removeFails = true; await scene('shelf-usual', 'External services'); await click('Remove', 0); await click('Remove it'); await delay(400);
  check(/MultiWell could not do that\. Nothing was changed\./.test(text()), 'shelf: a refused removal stays on screen after the refresh'); removeFails = false;
  await scene('shelf-fresh', 'No MultiWell models are on this Mac yet');
  check(buttons('Get').length === 3 && /0\.0 GB in MultiWell's own models/.test(text()), 'shelf fresh: three Get, 0 GB');
  await click('Get', 0); check(calls.includes('download:transcription'), 'shelf: Get downloads');
  await scene('shelf-downloading', 'carries on while you work');
  check(/1\.0 GB of 2\.5 GB/.test(text()) && buttons('Cancel').length === 1, 'shelf downloading: progress and Cancel');
  await scene('shelf-packages', 'cannot run');
  check(buttons('Check processing setup').length === 1 && /mlx_vlm/.test(text()), 'shelf packages: says which parts and offers Prepare this Mac');
  await click('Check processing setup'); check(calls.includes('processing'), 'Prepare this Mac opens processing');
  await scene('shelf-failed', 'Download failed');
  check(buttons('Try again').length === 1 && /Check the network and free space/.test(text()), 'shelf failed: Try again');
  await scene('shelf-lmoff', 'LM Studio is not running');
  check(buttons('Check again').length === 1 && !/Loaded in LM Studio/.test(text()), 'shelf lmoff: note, Check again, no model listed');
  await scene('shelf-keyadded', 'Key added');
  check(/held in the macOS Keychain/.test(text()) && /Leaves this Mac/.test(text()) && buttons('Remove key').length === 1 && buttons('Add key…').length === 3, 'shelf keyadded: row says so');
  await click('Remove key'); check(calls.includes('removeKey:openai'), 'Remove key deletes it');
  await scene('shelf-addkey', 'External services'); await click('Add key…', 0);
  check(/Add an OpenAI key/.test(text()) && /macOS Keychain on this Mac, never in the record/.test(text()), 'addkey: names the company, where it is held');
  const field = document.querySelector<HTMLInputElement>('input[type=password]')!; check(!!field, 'addkey: the key field is hidden');
  check(/the key alone is sent to OpenAI to check it works; no items are sent/.test(text()), 'addkey: says what is sent');
  setValue(field, 'sk-made-up-0123456789'); await delay(40);
  await click('Save key'); check(calls.includes('addKey:openai:21'), 'Save key sends the key to main');
  check(await until(() => !document.querySelector('[role=dialog]') && /Key added/.test(text())), 'addkey: dialog closes, row says Key added');
  check(!document.body.innerHTML.includes('sk-made-up'), 'addkey: the key is nowhere in the page afterwards');
  await scene('shelf-keyfailed', 'External services'); await click('Add key…', 0);
  setValue(document.querySelector<HTMLInputElement>('input[type=password]')!, 'sk-wrong-0123456789'); await delay(40); await click('Save key');
  check(await until(() => /OpenAI did not accept this key/.test(text())), 'keyfailed: says not accepted'); check(/Nothing was saved/.test(text()) && buttons('Save key').length === 1 && buttons('Cancel').length === 1, 'keyfailed: nothing saved, can try again or cancel');
  await click('Cancel'); check(!document.querySelector('[role=dialog]') && buttons('Add key…').length === 4, 'keyfailed: Cancel leaves no key');
  // Find
  await scene('find-this', 'Searched');
  check(/Searched 816 items of 1,340 in Housing histories\./.test(text()) && /Housing histories: 524 items are not searchable yet\./.test(text()), 'find this: says what was searched and what was not');
  await click('Pictures');
  check(await until(() => /Searched 10 pictures of 100 in Housing histories\./.test(text())), 'find this: under Pictures, counts only the pictures searched');
  check(/90 pictures are not searchable yet/.test(text()) && !/816|1,340|524/.test(text()), 'find this: under Pictures, nothing of other kinds is counted');
  await click('All');
  check(!document.querySelector('[data-part=vaulttag]'), 'find this: no vault names on results');
  check(/left out because the file changed or moved/.test(text()), 'find this: says results were dropped');
  check(/at 18:42/.test(text()) && /at 02:14/.test(text()), 'find this: results name their moment');
  document.querySelectorAll<HTMLButtonElement>('.mx-hit .open')[0].click(); await delay(40);
  check(calls.includes('openHere:Interview 12.mp3:1122'), 'find this: opens at the exact moment');
  await click('Add to selection'); check(calls.some(c => c.startsWith('select:')), 'find this: adds to a selection');
  check(/2 files in Housing histories have “interview” in the name/.test(text()), 'find this: files with the words in their name are listed without any index');
  await scene('find-all', 'Searched');
  await click('All vaults');
  check(/Searched 1,028 items in 2 vaults\./.test(text()), 'find all: counts add up across searched vaults');
  check(/AI talks 2026: 88 items are not searchable yet\./.test(text()) && /Housing histories: 524 items are not searchable yet\./.test(text()), 'find all: each vault says what was not searched');
  check(document.querySelectorAll('[data-part=vaulttag]').length >= 2 && /AI talks 2026/.test(text()), 'find all: results name their vault');
  check(/Family photos is not searched: This vault is not open/.test(text()), 'find all: names the vault that was not searched and why');
  document.querySelectorAll<HTMLButtonElement>('.mx-hit .open')[1].click(); await delay(40);
  check(calls.some(c => c.startsWith('openElsewhere:2')), 'find all: a result of another vault opens that vault');
  const elsewhere = locate(browseOf(), others[0] as never, `${hex(20)}/Notes.pdf`);
  check(elsewhere?.name === 'Notes.pdf', 'a result of another open vault resolves by folder id');
  check(locate(browseOf(), here as never, 'Interviews/Interview 12.mp3') === null && locate(browseOf(), here as never, `${hex(10)}/Interview 12.mp3`)?.name === 'Interview 12.mp3', 'a path resolves by folder id and not by folder name');
  await scene('find-some', 'not searched');
  check(/Family photos is not searched/.test(text()) && buttons('Make Family photos searchable…').length === 0, 'find some: no Make-searchable offer for a vault that is not this one');
  await scene('find-none', 'Nothing found');
  check(/does not show it is not there/.test(text()), 'find none: does not claim absence');
  for (const name of ['find-words', 'find-words-none']) {
    await scene(name, 'Searched');
    const method = document.querySelector<HTMLSelectElement>('select[aria-label="Search method"]')!;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(method, 'words'); method.dispatchEvent(new Event('change', { bubbles: true })); await delay(60);
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Find"]')!;
    setValue(input, 'footbridge'); await delay(20);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await delay(120);
    check(calls.includes('find:words'), `${name}: Exact words asks the engine for words`);
    check(await until(() => /Exact words searched in descriptions and notes of 12 records and 340 passages of text and transcripts, in Housing histories\./.test(text())), `${name}: the summary names the fields and counts searched`);
  }
  check(/No exact match in descriptions and notes of 12 records and 340 passages/.test(text()) && /does not show the words are not there/.test(text()) && !/Nothing found/.test(text()), 'find words none: does not claim absence');
  await scene('find-words', 'Searched');
  const method = document.querySelector<HTMLSelectElement>('select[aria-label="Search method"]')!;
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(method, 'words'); method.dispatchEvent(new Event('change', { bubbles: true })); await delay(60);
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Find"]')!;
  setValue(input, 'footbridge'); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  check(await until(() => document.querySelectorAll('.mx-hit mark').length === 2), 'find words: results arrive with their marks');
  check([...document.querySelectorAll('.mx-hit mark')].map(mark => mark.textContent).join('|') === 'footbridge|Footbridge', 'find words: the engine\'s offsets mark the words');
  check(/Canal-01\.jpg in description/.test(text()) && /Interview 12\.mp3 at 12:30/.test(text()), 'find words: each result names its field or moment');
  document.getElementById('result')!.textContent = failures.length ? `FAIL\n${failures.join('\n')}` : 'PASS';
}

const scene = location.hash.slice(1);
if (!scene || scene === 'check') void checks().catch(error => { document.getElementById('result')!.textContent = `FAIL\n${String(error)}\n${failures.join('\n')}`; });
else draw(scene);
