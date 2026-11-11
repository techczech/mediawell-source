// What the window knows of model work in a vault: the verbs of `archiveDesktop.tasks` and `archiveDesktop.modelShelf`
// (desktop/mediawell-tasks.mjs, desktop/mediawell-model-keys.mjs), the starter tasks, and the plain words for the
// numbers they return. Every call names a vault by id; nothing here holds a path, a key or a nonce.
// `workView` is the one place that turns the engine's counts into what the Models screen says, so the screen draws
// and does not decide.

export type Kind = 'text' | 'document' | 'image' | 'pdf' | 'audio' | 'video';
export type TaskScope = { type: 'vault' } | { type: 'kind'; kinds: Kind[] } | { type: string; [key: string]: unknown };
export type TaskSpec = {
  name: string; instruction: string; model: { source: string; id: string };
  output: { kind: 'description' | 'tags' | 'field' | 'match' | 'transcript' | 'embedding'; name?: string };
  scope: TaskScope; review: boolean; schedule: 'now' | 'idle' | 'arrival' | 'manual';
};
export type RunView = {
  runId: string; taskId: string; mode: 'run' | 'sample'; state: string; reason: string | null; review: boolean;
  total: number; done: number; skipped: number; failed: number; remaining: number; sent: unknown; createdAt: string; finishedAt: string | null;
};
export type TaskRow = Omit<TaskSpec, 'output' | 'model'> & {
  id: string; created_at: string; version: number; model: { source: string; id: string }; output: { kind: string; field: string; name?: string };
  lastRun: RunView | null;
};
export type KindCover = { items: number; recorded: number; fields: Record<string, number>; waiting: number; /** Proposals awaiting review, by the task that made them. */ waitingBy?: Record<string, number> };
export type Coverage = { kinds: Partial<Record<Kind, KindCover>>; unreadable_records: number };
export type EmbedCover = { kinds: Partial<Record<Kind, { items: number; embedded: number; changed: number; waiting: number; places: number; words: number }>>; total: { items: number; embedded: number; changed: number; waiting: number; places: number; words: number }; removed: number; compatible: boolean };
export type SearchReadiness = {
  blocked: string | null;
  blocker?: { operation: string; model?: string | null; runId?: string | null; vaultId?: string | null; state: string; phase: string; completed: number; queued: number } | null;
  model: { name: string; status: string; sizeBytes: number; downloadBytes: number };
};
export type SearchPlan = SearchReadiness & {
  items: number; toDo: Partial<Record<Kind, number>>; coverage: EmbedCover; blocked: string | null;
  model: { name: string; status: string; sizeBytes: number; downloadBytes: number };
  time: { measured: boolean; items: number; low_seconds?: number; high_seconds?: number }; runs: 'this-mac'; leaves: false;
  rebuild: { needed: boolean; vectors: number; cost: string };
};
export type OfferedModel = { source: string; id: string; name: string; reads: Kind[]; runs: string; provider: string | null; issue: string | null };
export type Offers = { models: OfferedModel[]; states: Record<string, string> };
export type Service = { id: string; company: string; key: boolean };
export type Shelf = Offers & { services: Service[] };
/** What `run` answers: the run's view, or that the person said no to the native question. */
export type RunAnswer = Partial<RunView> & { cancelled?: true; preparing?: true };

export type TaskBridge = {
  list(vault: string): Promise<TaskRow[]>;
  edit(vault: string, task: string, changes: Partial<TaskSpec>): Promise<TaskRow>;
  sample(vault: string, task: string, candidates?: {model: TaskSpec['model']; instruction: string}[]): Promise<RunAnswer>;
  sampleResults(vault: string, run: string): Promise<RunView & {candidates: {model: TaskSpec['model']; instruction: string}[]; items: {path: string; candidate: number; state: string; reason: string | null; result: {text?: string} | null}[]}>;
  archiveItems?(vault: string, offset?: number, tag?: string): Promise<{items: {path: string; kind: string; tags: string[]; tagsLimited?: boolean; description: string}[]; categories: string[]; categoriesLimited?: boolean; nextOffset: number | null; unreadable: number}>;
  reviewItems?(vault: string, task: string, offset?: ReviewOffset): Promise<ReviewPage>;
  decideProposal?(vault: string, task: string, path: string, proposal: string, action: 'accept' | 'edit' | 'reject', revision: string, text?: string): Promise<{saved: boolean}>;
  create(vault: string, spec: TaskSpec): Promise<TaskRow>;
  run(vault: string, task: string): Promise<RunAnswer>;
  status(vault: string, run: string): Promise<RunView>;
  pause(vault: string, run: string): Promise<RunView>;
  stop(vault: string, run: string): Promise<RunView>;
  coverage(vault: string): Promise<Coverage>;
  searchPlan(vault: string): Promise<SearchPlan>;
  searchReadiness(vault: string): Promise<SearchReadiness>;
  searchCoverage(vault: string): Promise<EmbedCover>;
  makeSearchable(vault: string): Promise<RunAnswer>;
  models(vault: string, kind?: string): Promise<Offers>;
  find(vaults: string[], request: FindRequest): Promise<FindAnswer>;
  itemRecord?(vault: string, path: string): Promise<ItemRecord>;
  recordStates?(vault: string, paths: string[]): Promise<Record<string, RecordState>>;
};
export type ShelfBridge = {
  list(): Promise<Shelf>;
  addKey(service: string, key: string): Promise<{ ok: true } | { ok: false; error: string }>;
  removeKey(service: string): Promise<{ ok: boolean; error?: string }>;
};
export type FindRequest = { query?: string; picture?: string; kinds?: Kind[]; limit?: number };
export type FindHit = {
  id: string; vault_id: string; path: string | null; name: string; kind: Kind; text: string | null;
  place: { start?: number; end?: number; page?: number; slide?: number; [key: string]: unknown }; score: number; similarity: number;
};
export type FindVault = {
  vault_id: string; searched: boolean; rebuild?: boolean; message?: string; dropped?: number;
  kinds?: Partial<Record<Kind, { items: number; places: number }>>;
};
export type FindAnswer = { hits: FindHit[]; vaults: FindVault[] };

export const taskBridge = () => (typeof window === 'undefined' ? undefined : window.archiveDesktop?.tasks);
export const shelfBridge = () => (typeof window === 'undefined' ? undefined : window.archiveDesktop?.modelShelf);

// ---- words ----
const count = (value: number) => value.toLocaleString('en-GB');
export const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
export const noun = (value: number, one: string, many = `${one}s`) => `${count(value)} ${value === 1 ? one : many}`;
export const ACTIVE = ['starting', 'running', 'preparing', 'asking'];
export const duration = (seconds: number) => seconds < 90 ? 'about a minute' : seconds < 5400 ? `about ${Math.round(seconds / 60)} minutes` : `about ${Math.round(seconds / 3600)} hours`;
export const timeWords = (time: SearchPlan['time'] | undefined) => time?.measured && time.low_seconds !== undefined && time.high_seconds !== undefined
  ? `${duration(time.low_seconds)} to ${duration(time.high_seconds)} on this Mac` : 'not measured on this Mac yet, so no time is promised';

// ---- MultiWell's own models, as the shelf and the starters name them ----
/** The engine's role names (rag_worker/desktop_models.CATALOGUE) and what each can read, as the drawing says. */
export type Ability = 'yes' | 'later' | 'no';
export type OwnModel = { id: string; label: string; sub: string; kinds: Record<'audio' | 'video' | 'image' | 'pdf' | 'text', Ability> };
export const OWN_MODELS: OwnModel[] = [
  { id: 'transcription', label: 'Speech transcription', sub: 'Parakeet TDT 0.6B v3. Audio to timestamped text.', kinds: { audio: 'yes', video: 'yes', image: 'no', pdf: 'no', text: 'no' } },
  { id: 'embedding', label: 'Recording search', sub: 'EmbeddingGemma 2. Finds by meaning; writes nothing.', kinds: { audio: 'yes', video: 'yes', image: 'yes', pdf: 'no', text: 'yes' } },
  { id: 'generation', label: 'Grounded answers', sub: 'Qwen2.5-VL 3B, 4-bit. Reads pictures and text.', kinds: { audio: 'no', video: 'yes', image: 'yes', pdf: 'later', text: 'yes' } },
];
export const CANDIDATES = [
  { name: 'Qwen3-ASR', sub: 'A second speech model, to compare with Parakeet.', kinds: { audio: 'yes', video: 'yes', image: 'no', pdf: 'no', text: 'no' } as OwnModel['kinds'] },
  { name: 'Face finder', sub: 'InsightFace buffalo_l. Licence not yet checked.', kinds: { audio: 'no', video: 'no', image: 'yes', pdf: 'no', text: 'no' } as OwnModel['kinds'] },
];
export type DesktopModelRow = { id: string; name: string; size_bytes: number; status: string; packages_ready?: boolean; package_detail?: string; error?: string; downloaded_bytes?: number; licence?: string };
const MW_NAMES: Record<string, string> = { generation: 'Qwen2.5-VL 3B', transcription: 'Parakeet TDT 0.6B v3', embedding: 'EmbeddingGemma 2' };

// ---- starter tasks ----
export type Starter = {
  id: 'transcribe' | 'describe' | 'scans' | 'topics' | 'faces';
  name: string; says: string; works: string; kinds: Kind[]; model: string; modelId: string;
  /** Nothing the engine can run as a task today: faces need a model MultiWell does not have; speech goes through processing. */
  unavailable?: string; viaProcessing?: true;
  spec?: TaskSpec;
};
const generation = { source: 'multiwell', id: 'generation' };
export const STARTERS: Starter[] = [
  { id: 'transcribe', name: 'Transcribe speech', says: 'Turn what people say into text with times.', works: 'Audio and video', kinds: ['audio', 'video'], model: 'Parakeet TDT 0.6B v3', modelId: 'transcription', viaProcessing: true },
  { id: 'describe', name: 'Describe pictures', says: 'Write a short description of each picture.', works: 'Pictures', kinds: ['image'], model: 'Qwen2.5-VL 3B', modelId: 'generation',
    spec: { name: 'Describe pictures', instruction: 'Describe this picture in one short paragraph: who or what is in it, where it seems to be, and any words you can read. Say only what you can see.', model: generation, output: { kind: 'description' }, scope: { type: 'kind', kinds: ['image'] }, review: true, schedule: 'manual' } },
  { id: 'scans', name: 'Read scanned text', says: 'Type out the words on scanned pages.', works: 'PDFs', kinds: ['pdf'], model: 'Qwen2.5-VL 3B', modelId: 'generation',
    spec: { name: 'Read scanned text', instruction: 'Type out the words on each page exactly as printed. Do not summarise or correct them. Mark words you cannot read as [unclear].', model: generation, output: { kind: 'field', name: 'Scanned text' }, scope: { type: 'kind', kinds: ['pdf'] }, review: true, schedule: 'manual' } },
  { id: 'topics', name: 'List topics', says: 'Name the main topics in each interview or paper.', works: 'Documents', kinds: ['document', 'pdf', 'text'], model: 'Qwen2.5-VL 3B', modelId: 'generation',
    spec: { name: 'List topics', instruction: 'List the three to six main topics of this item as short tags, most important first.', model: generation, output: { kind: 'tags' }, scope: { type: 'kind', kinds: ['document', 'pdf', 'text'] }, review: true, schedule: 'manual' } },
  { id: 'faces', name: 'Find faces', says: 'Mark where the same face appears in pictures.', works: 'Pictures', kinds: ['image'], model: '', modelId: '', unavailable: 'Needs a face model that MultiWell does not have yet' },
];

// ---- what the screen says ----
export type Card = {
  id: 'av' | 'pic' | 'doc'; title: string; icon: 'mic' | 'image' | 'file'; about: string; total: number;
  meters: { label: string; done: number; of: number; unit?: string }[];
  next: { label: string; starter: Starter['id'] | null; shelf?: true } | null;
};
export type TaskLine = {
  task: TaskRow; works: string; modelName: string; leaves: string | null; runs: string; last: string;
  state: 'idle' | 'running' | 'paused' | 'waiting' | 'review'; waitingFor: string | null; progress: { done: number; of: number } | null; waitingCount: number;
};
export type WorkView = {
  empty: boolean; cards: Card[]; lines: TaskLine[];
  running: { task: TaskRow; run: RunView; of: number } | null;
  waiting: { names: string[]; tasks: number; model: DesktopModelRow | null } | null;
  review: { task: TaskRow; results: number } | null;
};
const kindSum = (cover: Coverage, kinds: Kind[], pick: (line: KindCover) => number) => kinds.reduce((sum, kind) => sum + (cover.kinds[kind] ? pick(cover.kinds[kind]!) : 0), 0);
const field = (name: string) => (line: KindCover) => line.fields[name] ?? 0;

const SCHEDULE_WORDS: Record<string, string> = { manual: 'Only when I press Run', now: 'Now, once', idle: 'When the Mac is idle', arrival: 'When new files arrive' };
const KIND_WORDS: Record<string, string> = { text: 'text files', document: 'documents', image: 'pictures', pdf: 'PDFs', audio: 'audio', video: 'video' };
function worksOn(task: TaskRow, cover: Coverage): string {
  const scope = task.scope as { type: string; kinds?: Kind[] };
  if (scope.type === 'vault') return `Everything, ${count(kindSum(cover, ['text', 'document', 'image', 'pdf', 'audio', 'video'], line => line.items))}`;
  if (scope.type === 'kind' && scope.kinds) return `All ${scope.kinds.map(kind => KIND_WORDS[kind]).join(' and ')}, ${count(kindSum(cover, scope.kinds, line => line.items))}`;
  return 'Part of this vault';
}
const lastWords = (run: RunView | null, task: TaskRow, external: boolean) => {
  if (!run) return external ? 'Not run yet. It asks before it sends anything.' : 'Not run yet.';
  const when = run.finishedAt ? new Date(run.finishedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '';
  const made = `${noun(run.done, 'result')} made`;
  if (run.state === 'queued') return `Queued.${run.reason ? ` ${run.reason}` : ''}`;
  if (run.state === 'finished') return `${when ? `${when}. ` : ''}${made}${run.remaining ? `, ${run.remaining} still to do` : ''}${run.failed ? `, ${run.failed} could not be done` : ''}.`;
  if (run.state === 'stopped' || run.state === 'refused') return `${when ? `${when}. ` : ''}Stopped: ${made}, ${run.remaining} still to do.${run.reason ? ` ${run.reason}` : ''}`;
  return `${made}, ${run.remaining} still to do.`;
};

/** Everything the Models place says, from the record's counts, the tasks, and which MultiWell models are on this Mac. */
export function workView(input: { cover: Coverage; searched: EmbedCover | null; tasks: TaskRow[]; models: DesktopModelRow[]; offered: OfferedModel[] }): WorkView {
  const { cover, searched, tasks, models, offered } = input;
  const own = (id: string) => models.find(row => row.id === id) ?? null;
  const ready = (id: string) => own(id)?.status === 'ready';
  const av: Kind[] = ['audio', 'video'], pics: Kind[] = ['image'], docs: Kind[] = ['document', 'pdf', 'text'];
  /** Results waiting for review that this task made: the proposals carry their task. */
  const waitingResults = (task: TaskRow, kinds: Kind[]) => kindSum(cover, kinds, line => line.waitingBy?.[task.id] ?? 0);
  /** Items whose words are in the search index: a scanned page has a picture there and no words, so it is not counted. */
  const worded = (kinds: Kind[]) => searched ? kinds.reduce((sum, kind) => sum + (searched.kinds[kind]?.words ?? 0), 0) : 0;
  const audioItems = kindSum(cover, av, line => line.items), picItems = kindSum(cover, pics, line => line.items), docItems = kindSum(cover, docs, line => line.items);
  const pdfItems = kindSum(cover, ['pdf'], line => line.items);
  const transcribed = kindSum(cover, av, field('transcript'));
  const named = (kinds: Kind[], what: string) => noun(kindSum(cover, kinds, line => line.items), what);
  const cards: Card[] = [
    { id: 'av', title: 'Audio and video', icon: 'mic', total: audioItems, about: `${noun(audioItems, 'recording')}: ${count(kindSum(cover, ['audio'], line => line.items))} audio, ${count(kindSum(cover, ['video'], line => line.items))} video`,
      meters: [{ label: 'Transcribed', done: transcribed, of: audioItems }, { label: 'Topics listed', done: kindSum(cover, av, field('tags')), of: audioItems }],
      next: audioItems === 0 ? null : transcribed < audioItems ? { label: transcribed === 0 ? 'Transcribe speech' : `Transcribe the other ${count(audioItems - transcribed)}`, starter: 'transcribe' } : { label: 'List topics', starter: 'topics' } },
    { id: 'pic', title: 'Pictures', icon: 'image', total: picItems, about: named(pics, 'picture'),
      meters: [{ label: 'Described', done: kindSum(cover, pics, field('description')), of: picItems }, { label: 'Faces found', done: kindSum(cover, pics, field('faces')), of: picItems }],
      next: picItems === 0 ? null : !ready('generation') ? { label: 'Get this model first', starter: null, shelf: true } : { label: 'Describe pictures', starter: 'describe' } },
    { id: 'doc', title: 'PDFs and documents', icon: 'file', total: docItems, about: named(docs, 'paper or letter').replace(/papers? or letters?/, docItems === 1 ? 'document' : 'documents'),
      meters: [{ label: 'Words readable', done: worded(docs), of: docItems }, { label: 'Scans read', done: kindSum(cover, ['pdf'], field('scanned-text')), of: pdfItems, unit: pdfItems === 1 ? 'PDF' : 'PDFs' }],
      next: pdfItems === 0 ? null : !ready('generation') ? { label: 'Get this model first', starter: null, shelf: true } : { label: `Read the ${count(pdfItems)} ${pdfItems === 1 ? 'PDF' : 'PDFs'}`, starter: 'scans' } },
  ];
  let running: WorkView['running'] = null;
  let review: WorkView['review'] = null;
  const lines = tasks.map((task): TaskLine => {
    const run = task.lastRun;
    const info = offered.find(model => model.source === task.model.source && model.id === task.model.id);
    const external = !!info && info.runs !== 'this-mac' && info.provider !== null;
    const ownRow = task.model.source === 'multiwell' ? own(task.model.id) : null;
    const modelName = ownRow ? MW_NAMES[ownRow.id] ?? ownRow.name : info?.name ?? task.model.id;
    const missing = ownRow && ownRow.status !== 'ready' ? `${MW_NAMES[ownRow.id] ?? ownRow.name}, which is not on this Mac` : null;
    const active = !!run && ACTIVE.includes(run.state);
    const kindsOf = (task.scope as { kinds?: Kind[] }).kinds;
    const waitingCount = task.review ? waitingResults(task, kindsOf ?? ['text', 'document', 'image', 'pdf', 'audio', 'video']) : 0;
    const state: TaskLine['state'] = active ? 'running' : run?.state === 'paused' ? 'paused' : missing || run?.state === 'waiting' ? 'waiting' : waitingCount > 0 && run?.state === 'finished' ? 'review' : 'idle';
    if (active && run && !running) running = { task, run, of: run.total };
    if (state === 'review' && !review) review = { task, results: waitingCount };
    return { task, works: worksOn(task, cover), modelName, leaves: external ? `Leaves this Mac: ${info!.provider}` : null, runs: SCHEDULE_WORDS[task.schedule] ?? task.schedule,
      last: lastWords(run, task, external), state, waitingFor: missing ?? (run?.state === 'waiting' ? run.reason : null), progress: active && run ? { done: run.done, of: run.total } : null, waitingCount };
  });
  const stuck = lines.filter(line => line.state === 'waiting' && line.task.model.source === 'multiwell');
  const needed = stuck.length ? own(stuck[0].task.model.id) : null;
  const nothingDone = tasks.length === 0 && cards.every(card => card.meters.every(meter => meter.done === 0));
  return { empty: nothingDone, cards, lines, running, review,
    waiting: stuck.length ? { names: [...new Set(stuck.map(line => line.modelName))], tasks: stuck.length, model: needed } : null };
}

/** A line on a starter: how much of the vault it covers. */
export function starterCount(starter: Starter, cover: Coverage): string {
  const total = kindSum(cover, starter.kinds, line => line.items);
  return `${starter.works}, ${count(total)}`;
}
/** Download words for a model of MultiWell's own that is not on this Mac yet: the engine's real size, no time promised. */
export const downloadWords = (row: DesktopModelRow | null) => row ? `${gigabytes(row.size_bytes)} to get` : 'its size is not known yet';

export type ReviewItem = {path: string; fingerprint: string; revision: string; proposals: {id: string; field: string; text: string; edited_text?: string; model: string; provider?: string; instruction_version: string; generated_at: string; task?: string}[]; entries: Record<string, {active: {text: string; model: string; provider?: string}}>};
/** Record position plus an exact revision while paging inside that record. Numeric offsets
 * remain supported at record boundaries. Changes require a refresh from the first page. */
export type ReviewCursor = {record: number; proposal: number; path: string; revision: string};
export type ReviewOffset = number | ReviewCursor;
export type ReviewPage = {items: ReviewItem[]; nextOffset: ReviewOffset | null; unreadable: number; blocked?: {path: string; proposalId: string; revision: string; reason: string}[]};

/** What Files reads of one item's record (`itemRecord`): accepted model entries with their provenance, how many
 *  model results wait for review, the person's tags and notes apart from the models' tags. Text is cut at 2,000
 *  characters; `shortened` says when anything was. Read only: nothing here can change the record. */
export type AcceptedEntry = { field: string; text: string; model: string; provider: string | null; instructionVersion: string; generatedAt: string };
export type ItemRecord = {
  path: string; kind: Kind; original: 'available' | 'missing' | 'changed'; accepted: AcceptedEntry[]; pending: number;
  tags: { person: string[]; machine: string[] }; notes: string; revision: string | null; shortened?: boolean;
};
/** A tile's caption (`recordStates`, at most 120 paths a call): the accepted fields and waiting results. An item whose record could not be read is absent. */
export type RecordState = { fields: string[]; pending: number };
