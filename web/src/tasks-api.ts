// What the window knows of model work in a vault: the verbs of `archiveDesktop.tasks` and `archiveDesktop.modelShelf`
// (desktop/mediawell-tasks.mjs, desktop/mediawell-model-keys.mjs), the starter tasks, and the plain words for the
// numbers they return. Every call names a vault by id; nothing here holds a path, a key or a nonce.
// `workView` is the one place that turns the engine's counts into what the Process and triage place says (its
// worklist rows, the attention pane and the next useful step), so the screen draws and does not decide.

export type Kind = 'text' | 'document' | 'image' | 'pdf' | 'audio' | 'video';
export type TaskScope = { type: 'vault' } | { type: 'kind'; kinds: Kind[] } | { type: string; [key: string]: unknown };
export type TaskSpec = {
  name: string; instruction: string; model: { source: string; id: string };
  output: { kind: 'description' | 'tags' | 'field' | 'match' | 'transcript' | 'embedding' | 'read_text'; name?: string };
  scope: TaskScope; review: boolean; schedule: 'now' | 'idle' | 'arrival' | 'manual';
};
export type RunView = {
  runId: string; taskId: string; mode: 'run' | 'sample'; state: string; reason: string | null; review: boolean;
  onRequest?: boolean;
  total: number; done: number; skipped: number; failed: number; incomplete?: number; remaining: number; sent: unknown; createdAt: string; finishedAt: string | null;
};
export type TaskRow = Omit<TaskSpec, 'output' | 'model'> & {
  id: string; created_at: string; version: number; model: { source: string; id: string }; output: { kind: string; field: string; name?: string };
  modelLabel?: { name: string; connection: string } | null;
  lastRun: RunView | null;
  /** Latest paused retry, even when a newer full run is the task's last run. */
  pausedRetry?: RunView | null;
  /** Items whose latest attempt by this task, at its current instruction version, failed: over every run, retries
   * included. Absent from an engine that does not count them; then the last run's failures stand in. */
  outstandingFailed?: number;
};
export type KindCover = { items: number; recorded: number; fields: Record<string, number>; waiting: number; /** Proposals awaiting review, by the task that made them. */ waitingBy?: Record<string, number>;
  /** Accepted entries in the record, by the task that made them (from the instruction version). Absent from older engines. */ acceptedBy?: Record<string, number> };
export type Coverage = { kinds: Partial<Record<Kind, KindCover>>; unreadable_records: number };
export type EmbedCover = { kinds: Partial<Record<Kind, { items: number; embedded: number; changed: number; waiting: number; places: number; words: number }>>; total: { items: number; embedded: number; changed: number; waiting: number; places: number; words: number }; removed: number; compatible: boolean };
/** The job holding the worker, as main lets the window see it: `runId` only for this vault's own job; `vaultName`
 * from main's store ("another vault" when it cannot be read); `updatedAt` is when its worker last wrote, or null. */
export type Blocker = {
  operation: string; model?: string | null; runId?: string | null; vaultId?: string | null; vaultName?: string;
  taskName?: string | null; updatedAt?: string | null; state: string; phase: string; completed: number; queued: number;
};
export type SearchReadiness = {
  blocked: string | null;
  blocker?: Blocker | null;
  /** The only thing in the way is the job holding the worker, so Make searchable can be queued behind it. */
  queueable?: boolean;
  /** The latest run of the whole-vault task Make searchable uses, as the engine identifies it; null before its first run. */
  searchRun?: { taskId: string; runId: string; state: string } | null;
  model: { name: string; status: string; sizeBytes: number; downloadBytes: number };
};
export type SearchPlan = SearchReadiness & {
  items: number; toDo: Partial<Record<Kind, number>>; coverage: EmbedCover; blocked: string | null;
  model: { name: string; status: string; sizeBytes: number; downloadBytes: number };
  time: { measured: boolean; items: number; low_seconds?: number; high_seconds?: number }; runs: 'this-mac'; leaves: false;
  rebuild: { needed: boolean; vectors: number; cost: string };
};
export type OfferedModel = { source: string; id: string; name: string; reads: Kind[]; runs: string; provider: string | null; issue: string | null; outputs?: string[]; packages_ready?: boolean | null;
  recognition_connection?: { id: string; label: string; engine: string; material: string[]; scripts: string[] } };
export type WithheldModel = { source: string; id: string; name: string; connection: { id: string; label: string }; engine: string; reason: 'local-only' };
export type Offers = { models: OfferedModel[]; states: Record<string, string>; withheld?: WithheldModel[] };
export type Service = { id: string; company: string; key: boolean };
export type Shelf = Offers & { services: Service[] };
/** What `run` answers: the run's view, or that the person said no to the native question. */
export type RunAnswer = Partial<RunView> & { cancelled?: true; preparing?: true; timedOut?: true };

export const SEND_DECLINED = 'Cancelled. Nothing was sent.';
export function pageQuestionAction(reason?: string | null): 'Ask again' | 'Try again' | 'Resume' | undefined {
  if (reason?.endsWith('A page sent earlier is still recorded, and Resume tries again.') ||
      reason?.endsWith('A page may already have been sent. Resume checks the run without resending that page.')) return 'Resume';
  if (reason === SEND_DECLINED ||
      reason === 'Another question was still open, so MultiWell did not ask about sending this page.' ||
      reason === 'The question about sending this page timed out, so nothing was sent.' ||
      reason === 'The question about sending this page closed before you answered, so nothing was sent.') return 'Ask again';
  if (reason === 'Getting this page ready to send took too long, so nothing was sent.') return 'Try again';
}

export type TaskBridge = {
  list(vault: string): Promise<TaskRow[]>;
  edit(vault: string, task: string, changes: Partial<TaskSpec>): Promise<TaskRow>;
  sample(vault: string, task: string, candidates?: {model: TaskSpec['model']; instruction: string}[], sampleTarget?: {path: string; page?: number; compare?: true} | {compareRunId: string}): Promise<RunAnswer>;
  sampleResults(vault: string, run: string): Promise<RunView & {candidates: {model: TaskSpec['model']; instruction: string}[]; items: {path: string; page?: number | null; candidate: number; kind?: string; state: string; reason: string | null; pageRun?: 'keeps' | 'sends' | 'reads' | 'waiting' | null; result: {text?: string; recognition?: RecognitionProvenance; method?: string; layout?: RecognitionLayout | null} | null}[]}>;
  archiveItems?(vault: string, offset?: number, tag?: string, kinds?: Kind[]): Promise<ArchivePage>;
  cancelReviewCount?(requestId: string): Promise<void>;
  reviewCount?(vault: string, task: string, requestId?: string): Promise<{ waitingTotal: number | null }>;
  reviewItems?(vault: string, task: string, offset?: ReviewOffset): Promise<ReviewPage>;
  decideProposal?(vault: string, task: string, path: string, proposal: string, action: 'accept' | 'edit' | 'reject', revision: string, text?: string): Promise<{saved: boolean; indexPending?: boolean}>;
  create(vault: string, spec: TaskSpec): Promise<TaskRow>;
  /** Run the whole scope, resume a run by ID, or queue only the page of a Read text comparison. */
  run(vault: string, task: string, target?: string | {sampleRunId: string}): Promise<RunAnswer>;
  status(vault: string, run: string): Promise<RunView>;
  /** One page of a run's failed items, each with its kind and the reason the engine wrote for the person. `reason` keeps
   * only rows with that reason, or with any of a short list of them; null is the rows with no reason. */
  failures(vault: string, run: string, offset?: number, reason?: ReasonFilter): Promise<{ failures: FailedItem[] }>;
  /** Each reason a run's failed items gave, with how many gave it. Read only. */
  failureReasons?(vault: string, run: string): Promise<FailureReason[]>;
  /** The task's outstanding failures, a page at a time, and their reasons: items whose latest attempt by this task
   * failed, whichever run made it. Read only. */
  outstandingFailures?(vault: string, task: string, offset?: number, reason?: ReasonFilter): Promise<{ failures: FailedItem[] }>;
  outstandingReasons?(vault: string, task: string): Promise<FailureReason[]>;
  /** Run the task again on 1 to 512 failed items: of one of its runs, or with `run` null of its outstanding failures. A
   * new run of exactly these. A model outside this Mac is asked about in main's own question first, so the answer can
   * come back cancelled. */
  retryItems?(vault: string, task: string, run: string | null, paths: string[]): Promise<RunAnswer>;
  /** One page of a run's items (200), in plan order, and what a stopped-short run kept and left (ticket 07). */
  runItems?(vault: string, run: string, offset?: number): Promise<{ items: RunItem[] }>;
  runSummary?(vault: string, run: string): Promise<RunSummary>;
  /** What a task's latest work left, for returning later (ticket 17). Read only. */
  receipt?(vault: string, task: string): Promise<Receipt>;
  receipts?(vault: string): Promise<{ receipts: Record<string, Receipt | { error: string }> }>;
  pause(vault: string, run: string): Promise<RunView>;
  stop(vault: string, run: string, keepComparison?: true): Promise<RunView>;
  coverage(vault: string): Promise<Coverage>;
  searchPlan(vault: string): Promise<SearchPlan>;
  searchReadiness(vault: string): Promise<SearchReadiness>;
  searchCoverage(vault: string): Promise<EmbedCover>;
  makeSearchable(vault: string): Promise<RunAnswer>;
  /** Pause the job holding the worker. Main reads which job that is; the window names only its own vault. */
  pauseBlocking?(vault: string): Promise<{ paused: true; vaultName: string; state: string | null }>;
  models(vault: string, kind?: string): Promise<Offers>;
  importPageXml?(vault: string, path: string): Promise<{saved?: boolean; cancelled?: boolean}>;
  decidePageXml?(vault: string, path: string, proposal: string, action: 'accept' | 'discard', revision: string): Promise<{saved: boolean; indexPending?: boolean}>;
  find(vaults: string[], request: FindRequest): Promise<FindAnswer>;
  cancelFind(searchId: string): Promise<void>;
  itemRecord?(vault: string, path: string, page?: number): Promise<ItemRecord>;
  recordStates?(vault: string, paths: string[]): Promise<Record<string, RecordState>>;
  /** Saved organisation (`_multiwell/selections.md`): what is saved and the revision a change names. */
  organisations?(vault: string): Promise<Organisations>;
  /** Add an entry (no id) or replace the one with its id; refused when `revision` is not the file shown. */
  saveOrganisation?(vault: string, entry: OrganisationDraft, revision: string | null): Promise<Organisations & { entry: Organisation }>;
  removeOrganisation?(vault: string, id: string, revision: string | null): Promise<Organisations>;
  /** The person's own categories on one item, and nothing else in its record; `revision` is its record as shown. */
  setCategories?(vault: string, path: string, tags: string[], revision: string | null): Promise<{ saved: true; path: string; revision: string; tags: { person: string[]; machine: string[] } }>;
};
/** A page of accepted records (`archiveItems`). `tags` are all of an item's categories; `person` the ones that are the person's own. */
export type ArchiveRow = { path: string; kind: string; tags: string[]; person?: string[]; tagsLimited?: boolean; description: string };
export type ArchivePage = { items: ArchiveRow[]; categories: string[]; categoriesLimited?: boolean; nextOffset: number | null; unreadable: number };
/** A place in a source: a moment, a page or a slide. */
export type SourcePlace = { start: number; end: number } | { page: number; figure?: number } | { slide: number };
export type OrganisationItem = { path: string; fingerprint?: string; source_stamp?: string; place?: SourcePlace };
/** One saved way into the archive, schema v1: a gallery (category, kinds, layout), a playlist (ordered moments) or a link (two places). */
export type Organisation = {
  id: string; type: 'gallery' | 'playlist' | 'link' | 'selection'; name: string; created_at: string; updated_at: string;
  filter?: { category?: string; kinds?: Kind[] }; layout?: 'gallery' | 'list'; items?: OrganisationItem[];
};
export type OrganisationDraft = Omit<Organisation, 'id' | 'created_at' | 'updated_at'> & { id?: string };
export type SelectionState = 'missing' | 'available' | 'changed';
export type Organisations = { entries: Organisation[]; revision: string | null; selection_states?: Record<string, SelectionState[]> };
export type ShelfBridge = {
  list(): Promise<Shelf>;
  addKey(service: string, key: string): Promise<{ ok: true } | { ok: false; error: string }>;
  removeKey(service: string): Promise<{ ok: boolean; error?: string }>;
};
/** meaning: by meaning, with the search model. words: exact words in records and transcripts, with no model. */
export type FindMethod = 'meaning' | 'words' | 'names';
export type FindRequest = { query?: string; picture?: string; kinds?: Kind[]; limit?: number; method?: FindMethod; searchId?: string };
export type FindHit = {
  id: string; vault_id: string; path: string | null; name: string; kind: Kind; text: string | null;
  place: { start?: number; end?: number; page?: number; slide?: number; [key: string]: unknown }; score: number; similarity?: number;
  /** Exact words only: where the words were (`record:<field>`, `note`, `tag`, `place`, `passage`) and their [start, end] in `text`. */
  match?: { source: string; offsets: [number, number][]; readingRevision?: string };
};
/** What exact words looked in, in one vault: records with words, how many records hold each source, and passages. */
export type WordCover = { records: number; fields: Record<string, number>; places: number; passages: number };
export type FindVault = {
  vault_id: string; searched: boolean; rebuild?: boolean; message?: string; dropped?: number;
  kinds?: Partial<Record<Kind, { items: number; places: number }>>;
  words?: WordCover; names?: { checked: number; matched: number; incomplete: boolean; unlistedFolders?: number };
  unavailable?: boolean; stale?: boolean;
};
export type FindAnswer = { hits: FindHit[]; vaults: FindVault[]; method?: FindMethod; terms?: string[] };

export const taskBridge = () => (typeof window === 'undefined' ? undefined : window.archiveDesktop?.tasks);
export const shelfBridge = () => (typeof window === 'undefined' ? undefined : window.archiveDesktop?.modelShelf);

// ---- words ----
export const count = (value: number) => value.toLocaleString('en-GB');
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
  { id: 'embedding', label: 'EmbeddingGemma 2', sub: 'Finds by meaning in pictures, documents and recordings.', kinds: { audio: 'yes', video: 'yes', image: 'yes', pdf: 'yes', text: 'yes' } },
  { id: 'generation', label: 'Grounded answers', sub: 'Qwen2.5-VL 3B, 4-bit. Reads pictures and text.', kinds: { audio: 'no', video: 'yes', image: 'yes', pdf: 'later', text: 'yes' } },
];
export const CANDIDATES = [
  { name: 'Qwen3-ASR', sub: 'A second speech model, to compare with Parakeet.', kinds: { audio: 'yes', video: 'yes', image: 'no', pdf: 'no', text: 'no' } as OwnModel['kinds'] },
  { name: 'Face finder', sub: 'InsightFace buffalo_l. Licence not yet checked.', kinds: { audio: 'no', video: 'no', image: 'yes', pdf: 'no', text: 'no' } as OwnModel['kinds'] },
];
export type DesktopModelRow = { id: string; name: string; size_bytes: number; status: string; packages_ready?: boolean; package_detail?: string; error?: string; downloaded_bytes?: number; licence?: string };
export const MW_NAMES: Record<string, string> = { generation: 'Qwen2.5-VL 3B', transcription: 'Parakeet TDT 0.6B v3', embedding: 'EmbeddingGemma 2' };

// ---- starter tasks ----
export type Starter = {
  id: 'transcribe' | 'describe' | 'scans' | 'topics' | 'faces';
  name: string; says: string; works: string; kinds: Kind[]; model: string; modelId: string;
  /** Nothing the engine can run as a task today: faces need a model MultiWell does not have. */
  unavailable?: string;
  spec?: TaskSpec;
};
const generation = { source: 'multiwell', id: 'generation' };
export const isSpeechModel = (model: TaskSpec['model']) => model.source === 'multiwell' && model.id === 'transcription';
export const STARTERS: Starter[] = [
  { id: 'transcribe', name: 'Transcribe speech', says: 'Turn what people say into text with times.', works: 'Audio and video', kinds: ['audio', 'video'], model: 'Parakeet TDT 0.6B v3', modelId: 'transcription',
    spec: { name: 'Transcribe speech', instruction: 'Turn speech into text with timestamps.', model: { source: 'multiwell', id: 'transcription' },
      output: { kind: 'transcript' }, scope: { type: 'kind', kinds: ['audio', 'video'] }, review: false, schedule: 'manual' } },
  { id: 'describe', name: 'Describe pictures', says: 'Write a short description of each picture.', works: 'Pictures', kinds: ['image'], model: 'Qwen2.5-VL 3B', modelId: 'generation',
    spec: { name: 'Describe pictures', instruction: 'Describe this picture in one short paragraph: who or what is in it, where it seems to be, and any words you can read. Say only what you can see.', model: generation, output: { kind: 'description' }, scope: { type: 'kind', kinds: ['image'] }, review: true, schedule: 'manual' } },
  { id: 'scans', name: 'Read text on pictures and scanned pages', says: 'Read the words on pictures and scanned pages.', works: 'Pictures and PDFs', kinds: ['image', 'pdf'], model: '', modelId: '',
    spec: { name: 'Read text on pictures and scanned pages', instruction: 'Read the words as written, keeping line breaks where possible.', model: { source: '', id: '' },
      output: { kind: 'read_text' }, scope: { type: 'kind', kinds: ['image', 'pdf'] }, review: true, schedule: 'manual' } },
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
  task: TaskRow; works: string; modelName: string; withheld?: boolean; connectionMissing?: boolean; leaves: string | null; runs: string; last: string;
  state: 'idle' | 'running' | 'paused' | 'waiting' | 'review'; waitingFor: string | null; progress: { done: number; of: number } | null; waitingCount: number;
  /** The last run's numbers and what the record holds, null before any run and with nothing waiting. */
  counts: Counts | null;
};
/** completed and remaining are the last run's; failed is the task's outstanding failures (`outstandingOf`); review is proposals waiting for this task; accepted is what the record holds. */
export type Counts = { completed: number; review: number; failed: number; remaining: number; accepted: number };
/** A direct action of the worklist. The screen maps `do` to a view or a call; it never chooses one itself. */
export type ProcessAction = {
  do: 'task' | 'review' | 'sample' | 'failures' | 'run' | 'resume' | 'pause' | 'stop' | 'searchable' | 'blocker' | 'files' | 'processing' | 'new';
  label: string; taskId?: string; runId?: string; starter?: Starter['id'];
};
/** One row of the worklist: the outcome first, the model second, then scope, counts and the actions. */
export type Outcome = { id: string; name: string; model: string; scope: string; status: string; counts: Counts | null; open: ProcessAction | null; actions: ProcessAction[] };
/** Failed runs and a blocked search plan. `cause` is filled by the screen from the run's failure list. */
export type Attention = { id: string; kind: 'failed' | 'blocked'; text: string; action: ProcessAction; failed: number };
export type NextStep = { says: string; why: string; action: ProcessAction };
export type WorkView = {
  empty: boolean; cards: Card[]; lines: TaskLine[];
  outcomes: Outcome[]; attention: Attention[]; next: NextStep;
  /** Proposals waiting in the first task that has them, for the notice under the worklist. */
  ready: { taskId: string; text: string; label?: string } | null;
  /** The saved task each starter stands for, matched by name, each task once. */
  bound: Partial<Record<Starter['id'], string>>;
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
  if (run.state === 'stopped' || run.state === 'refused') return `${when ? `${when}. ` : ''}Stopped: ${made}, ${run.remaining} still to do${run.failed ? `, ${run.failed} could not be done` : ''}.${run.reason ? ` ${run.reason}` : ''}`;
  return `${made}, ${run.remaining} still to do.`;
};

/** Everything the Models place says, from the record's counts, the tasks, and which MultiWell models are on this Mac. */
export function workView(input: { cover: Coverage; searched: EmbedCover | null; tasks: TaskRow[]; models: DesktopModelRow[]; offered: OfferedModel[]; withheld?: WithheldModel[]; plan?: SearchPlan | null }): WorkView {
  const { cover, searched, tasks, models, offered, withheld = [], plan = null } = input;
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
      next: pdfItems === 0 ? null : { label: 'Set up Read text', starter: 'scans' } },
  ];
  let running: WorkView['running'] = null;
  let review: WorkView['review'] = null;
  const lines = tasks.map((task): TaskLine => {
    const run = task.lastRun;
    const info = offered.find(model => model.source === task.model.source && model.id === task.model.id);
    const external = !!info && info.runs !== 'this-mac' && info.provider !== null;
    const ownRow = task.model.source === 'multiwell' ? own(task.model.id) : null;
    const reading = task.output.kind === 'read_text';
    const hidden = reading && withheld.some(model => model.source === task.model.source && model.id === task.model.id);
    const connectionMissing = reading && !info && task.modelLabel === null && ['polyscriptor', 'transkribus'].includes(task.model.source);
    const modelName = ownRow ? MW_NAMES[ownRow.id] ?? ownRow.name : info?.name ?? task.modelLabel?.name ??
      (reading ? 'Model no longer offered' : task.model.id);
    const missing = ownRow && ownRow.status !== 'ready' ? `${MW_NAMES[ownRow.id] ?? ownRow.name}, which is not on this Mac` : null;
    const active = !!run && ACTIVE.includes(run.state);
    const kindsOf = (task.scope as { kinds?: Kind[] }).kinds;
    const waitingCount = task.review ? waitingResults(task, kindsOf ?? ['text', 'document', 'image', 'pdf', 'audio', 'video']) : 0;
    const state: TaskLine['state'] = active ? 'running' : run?.state === 'paused' ? 'paused' : missing || run?.state === 'waiting' ? 'waiting' : waitingCount > 0 && run?.state === 'finished' ? 'review' : 'idle';
    if (active && run && !running) running = { task, run, of: run.total };
    if (state === 'review' && !review) review = { task, results: waitingCount };
    const accepted = kindSum(cover, kindsOf ?? ['text', 'document', 'image', 'pdf', 'audio', 'video'], field(task.output.field));
    const counts = run || waitingCount ? { completed: run?.done ?? 0, review: waitingCount, failed: outstandingOf(task), remaining: run?.remaining ?? 0, accepted } : null;
    return { task, works: worksOn(task, cover), modelName, withheld: hidden, connectionMissing, leaves: external ? `Leaves this Mac: ${info!.provider}` : null, runs: SCHEDULE_WORDS[task.schedule] ?? task.schedule,
      last: lastWords(run, task, external), state, waitingFor: missing ?? (run?.state === 'waiting' ? run.reason : null), progress: active && run ? { done: run.done, of: run.total } : null, waitingCount, counts };
  });
  const stuck = lines.filter(line => line.state === 'waiting' && line.task.model.source === 'multiwell');
  const needed = stuck.length ? own(stuck[0].task.model.id) : null;
  const nothingDone = tasks.length === 0 && cards.every(card => card.meters.every(meter => meter.done === 0));
  return { empty: nothingDone, cards, lines, running, review, ...worklist(cover, lines, plan, own, offered),
    waiting: stuck.length ? { names: [...new Set(stuck.map(line => line.modelName))], tasks: stuck.length, model: needed } : null };
}

// ---- the Process worklist ----
/** A task's failures that still stand: its outstanding failures, or the last run's from an engine that does not count them. */
export const outstandingOf = (task: TaskRow) => task.outstandingFailed ?? task.lastRun?.failed ?? 0;
/** The failures view of a task: its outstanding failures; a run's own only from an engine that does not count them. */
const failuresAction = (task: TaskRow, failed: number): ProcessAction => ({ do: 'failures', label: `See ${noun(failed, 'failure')}`, taskId: task.id,
  ...(task.outstandingFailed === undefined && task.lastRun ? { runId: task.lastRun.runId } : {}) });
/** The catch-all reason of rag_worker/task_runner._reason: the engine did not say why. */
export const GENERIC_REASON = 'This item could not be done. Check the file and try again.';
/** The catch-all of rag_worker/task_runner after ticket 01 (UNKNOWN_FAILURE): an error MultiWell does not recognise. */
export const UNKNOWN_REASON = 'This item could not be done, for a reason MultiWell does not recognise. Run the task again for it.';
/** Whether a reason says nothing about the cause: no reason, or one of the engine's catch-alls. Shown as "Cause not reported". */
export const unreported = (reason: string | null | undefined) => !reason || reason === GENERIC_REASON || reason === UNKNOWN_REASON;
export type FailedItem = { path: string; page?: number | null; kind?: Kind; reason: string | null };
export type FailureReason = { reason: string | null; count: number };
export type ReasonFilter = string | null | (string | null)[];
/** One item of a run as the ledger holds it: pending, done, skipped or failed, with the engine's reason. */
export type RunItem = { path: string; page?: number | null; state: 'pending' | 'done' | 'skipped' | 'failed' | 'incomplete' | string; reason: string | null };
/** What a run kept and what is left. `pausedBy` is null when the run is not paused for one of these reasons;
 * `disconnected` counts waiting items in a folder that is not connected now; `changedProposals` is null when the run
 * made more results than the engine checks (shown as "not checked"). */
export type RunSummary = { kept: number; pending: number; failed: number; incomplete?: number; skipped?: number; pausedBy: 'person' | 'interrupted' | 'access' | 'send-cancelled' | null; disconnected: number; changedProposals: number | null;
  /** The vault paths of the originals found changed (at most 200), or null when the check did not run or ran out of budget. */
  changedPaths: string[] | null;
  /** Whether the run still matches its saved task (the engine's own Run test). A run that does not is never resumed. */
  compatible: boolean };
export const ALL_KINDS: Kind[] = ['text', 'document', 'image', 'pdf', 'audio', 'video'];
const UNITS: Record<Kind, [string, string]> = { image: ['picture', 'pictures'], pdf: ['PDF', 'PDFs'], audio: ['recording', 'recordings'], video: ['recording', 'recordings'], text: ['text file', 'text files'], document: ['document', 'documents'] };
/** What a set of kinds is called: one word when they share one, otherwise items. */
export const unitOf = (kinds: Kind[]): [string, string] => new Set(kinds.map(kind => UNITS[kind][1])).size === 1 ? UNITS[kinds[0]] : ['item', 'items'];
export const kindsOfScope = (scope: TaskScope): Kind[] | null => scope.type === 'vault' ? ALL_KINDS : scope.type === 'kind' ? (scope as { kinds: Kind[] }).kinds : null;
const MADE: Record<string, string> = { description: 'descriptions', tags: 'tag proposals', field: 'results', match: 'matches', transcript: 'transcripts' };
/** The row of a saved task: its counts in words and the one or two actions its state allows. */
function taskOutcome(line: TaskLine, cover: Coverage, open: ProcessAction | null = null): Outcome {
  const { task, counts } = line, run = task.lastRun;
  const kinds = kindsOfScope(task.scope), [one, many] = kinds ? unitOf(kinds) : ['item', 'items'];
  const items = kinds ? kindSum(cover, kinds, entry => entry.items) : null;
  const scope = items === null ? 'Part of this vault' : items === 0 ? `No ${many} in this scope` : noun(items, one, many);
  const model = line.withheld && task.modelLabel
    ? `${line.modelName} · ${task.modelLabel.connection} · leaves this Mac · not offered while this vault is Local only`
    : line.connectionMissing ? 'Model no longer offered · its connection was removed in Settings'
    : task.output.kind === 'read_text' && !line.leaves && (task.modelLabel || line.modelName === 'Model no longer offered') ? line.modelName
    : `${line.modelName} · ${line.leaves ?? (line.state === 'waiting' && task.model.source === 'multiwell' ? 'not on this Mac yet' : 'on this Mac')}`;
  const taskOpen: ProcessAction = open ?? { do: 'task', label: `Open ${task.name}`, taskId: task.id };
  let status: string, actions: ProcessAction[];
  const questionAction = pageQuestionAction(run?.reason);
  if (line.state === 'running' && run) {
    status = `${count(run.done)} of ${count(run.total)} complete${run.failed ? ` · ${count(run.failed)} failed` : ''}`;
    actions = [{ do: 'pause', label: 'Pause', runId: run.runId }, { do: 'stop', label: 'Stop', runId: run.runId }];
  } else if (run?.state === 'queued') {
    status = `Queued${run.reason ? ` · ${run.reason}` : ''}`;
    actions = [{ do: 'pause', label: 'Pause', runId: run.runId }, { do: 'stop', label: 'Stop', runId: run.runId }];
  } else if (line.state === 'paused' && run) {
    const earlierSend = questionAction === 'Resume';
    const resumeThisRun = run.onRequest || (task.output.kind === 'read_text' && typeof run.sent === 'number' && run.sent > 0);
    status = `Paused · ${count(run.done)} of ${count(run.total)} kept${earlierSend ? ` · ${run.reason}` : ''}`;
    actions = [{ do: 'resume', label: 'Resume', taskId: task.id, ...(resumeThisRun ? { runId: run.runId } : {}) },
      { do: 'stop', label: 'Stop', runId: run.runId }];
  } else if (run?.state === 'stopped' && run.reason && run.reason !== SEND_DECLINED && questionAction) {
    status = run.reason;
    actions = [{ do: 'resume', label: questionAction, taskId: task.id, runId: run.runId }];
  } else if (line.state === 'waiting') {
    status = `Waiting: ${line.waitingFor ?? 'the reason was not reported'}`;
    actions = [{ do: 'task', label: 'Review task', taskId: task.id }];
  } else {
    const parts = !counts ? ['Not run yet'] : [counts.review ? `${task.output.kind === 'read_text' ? `${noun(counts.review, 'reading')} ${counts.review === 1 ? 'waits' : 'wait'} for review` : `${noun(counts.review, 'proposal')} awaiting review`}` : `${count(counts.accepted)} accepted`,
      ...(counts.failed ? [`${count(counts.failed)} failed`] : []), ...(counts.remaining ? [`${count(counts.remaining)} remaining`] : [])];
    status = parts.join(' · ');
    actions = items === 0 ? [{ do: 'files', label: 'Choose files' }]
      : counts?.review ? [{ do: 'review', label: `Review ${noun(counts.review, task.output.kind === 'read_text' ? 'reading' : 'proposal')}`, taskId: task.id }]
      : counts?.failed && run ? [failuresAction(task, counts.failed)]
      : !run ? [isSpeechModel(task.model)
        ? { do: 'task', label: 'Review task', taskId: task.id }
        : { do: 'sample', label: 'Try a sample', taskId: task.id }]
      : counts?.remaining ? [{ do: 'run', label: 'Run', taskId: task.id }]
      : [{ do: 'task', label: 'Review task', taskId: task.id }];
  }
  if (line.withheld || line.connectionMissing) {
    actions = actions.map(action => action.do === 'run' || action.do === 'resume'
      ? { do: 'task', label: 'Open the task', taskId: task.id } : action);
  }
  return { id: `task:${task.id}`, name: task.name, model, scope, status, counts, open: taskOpen, actions };
}
/** Whether a saved task does a starter's work: the starter's output (a named field by its name) over exactly its
 *  kinds of file (`kinds`), or over files a person chose one by one (`chosen`: Change scope in the task view).
 *  Model, instruction, name, schedule and review may all have been changed by the person. */
export function doesStarter(starter: Starter, task: TaskRow, how: 'kinds' | 'chosen' = 'kinds'): boolean {
  const spec = starter.spec;
  if (!spec || task.output.kind !== spec.output.kind) return false;
  if (spec.output.kind === 'field' && (task.output.name ?? '').toLowerCase() !== (spec.output.name ?? '').toLowerCase()) return false;
  if (how === 'chosen') return (task.scope.type === 'selection' || task.scope.type === 'item') && mediaFits(starter, task);
  const kinds = task.scope.type === 'kind' ? (task.scope as { kinds: Kind[] }).kinds : null;
  const wanted = (spec.scope as { kinds: Kind[] }).kinds;
  return !!kinds && kinds.length === wanted.length && wanted.every(kind => kinds.includes(kind));
}
/** Whether everything a task works on is of a starter's kinds: a kind scope by its kinds, chosen files by their names'
 *  extensions. A folder, tag or whole-vault scope cannot say, so it does not fit. */
export function mediaFits(starter: Starter, task: TaskRow): boolean {
  const scope = task.scope as { type: string; kinds?: Kind[]; paths?: unknown; path?: unknown };
  const kinds: (Kind | null)[] = scope.type === 'kind' ? scope.kinds ?? []
    : scope.type === 'item' && typeof scope.path === 'string' ? [kindOfPath(scope.path)]
    : scope.type === 'selection' && Array.isArray(scope.paths) ? scope.paths.map(path => typeof path === 'string' ? kindOfPath(path) : null) : [];
  return kinds.length > 0 && kinds.every(kind => !!kind && starter.kinds.includes(kind));
}
/** rag_worker/vault_record.KIND_EXTENSIONS: the kind of a file from its name, as the engine decides it. */
const EXTENSIONS: Record<Kind, string[]> = {
  text: ['.txt', '.md', '.markdown', '.vtt', '.srt'], pdf: ['.pdf'], document: ['.doc', '.docx', '.rtf', '.odt', '.html', '.htm'],
  image: ['.jpg', '.jpeg', '.png', '.gif', '.tif', '.tiff', '.webp', '.heic', '.heif'], audio: ['.mp3', '.wav', '.m4a', '.flac', '.aac', '.ogg', '.aiff'], video: ['.mp4', '.mov', '.m4v', '.mkv', '.avi', '.webm'],
};
export const suffix = (path: string) => { const name = path.split('/').pop() ?? ''; const dot = name.lastIndexOf('.'); return dot > 0 ? name.slice(dot).toLowerCase() : ''; };
export const kindOfPath = (path: string): Kind | null => (Object.keys(EXTENSIONS) as Kind[]).find(kind => EXTENSIONS[kind].includes(suffix(path))) ?? null;
/** The worklist, the attention pane and the next useful step, from the same lines the rest of the view uses. */
function worklist(cover: Coverage, lines: TaskLine[], plan: SearchPlan | null, own: (id: string) => DesktopModelRow | null, offered: OfferedModel[]): Pick<WorkView, 'outcomes' | 'attention' | 'next' | 'ready' | 'bound'> {
  const bound: WorkView['bound'] = {}, taken = new Set<string>();
  // A starter stands for the saved task that does its work: the same output over the same kinds of file. A person may
  // rename it, so the name only settles which of several such tasks it is, and binds an older task that fits no starter.
  const free = (entry: TaskLine) => !taken.has(entry.task.id);
  const named = (entries: TaskLine[], starter: Starter) => entries.find(entry => entry.task.name === starter.name) ?? entries[0];
  for (const starter of STARTERS.filter(entry => entry.id !== 'faces')) {
    const available = lines.filter(entry => free(entry) && (starter.id !== 'transcribe' || isSpeechModel(entry.task.model)));
    const fit = (how: 'kinds' | 'chosen') => available.filter(entry => doesStarter(starter, entry.task, how));
    const line = named(fit('kinds'), starter) ?? named(fit('chosen'), starter) ?? available.find(entry => entry.task.output.kind !== 'read_text' && entry.task.name === starter.name && mediaFits(starter, entry.task));
    if (line) { bound[starter.id] = line.task.id; taken.add(line.task.id); }
  }
  const lineOf = (id: Starter['id']) => lines.find(entry => entry.task.id === bound[id]) ?? null;
  const items = (kinds: Kind[]) => kindSum(cover, kinds, entry => entry.items);
  const onMac = (id: string, name: string) => `${name} · ${own(id)?.status === 'ready' ? 'on this Mac' : 'not on this Mac yet'}`;
  const outcomes: Outcome[] = [];
  for (const starter of (['describe', 'scans', 'transcribe'] as const).map(id => STARTERS.find(entry => entry.id === id)!)) {
    const line = lineOf(starter.id), total = items(starter.kinds), [one, many] = unitOf(starter.kinds);
    if (line) { outcomes.push({ ...taskOutcome(line, cover), id: `starter:${starter.id}` }); continue; }
    if (starter.id === 'scans') {
      if (!total) continue;
      const ready = offered.filter(offer => offer.outputs?.includes('read_text') && !offer.issue && ['this-mac', 'leaves-this-mac'].includes(offer.runs));
      const connections = new Set(ready.flatMap(offer => offer.recognition_connection?.id ?? (offer.runs === 'leaves-this-mac' ? offer.source : [])));
      const model = connections.size ? `Choose a model: ${noun(connections.size, 'connection')} ready`
        : ready.length ? `Choose a model: ${count(ready.length)} on this Mac` : 'No Read text model set up yet';
      outcomes.push({ id: 'starter:scans', name: starter.name, model,
        scope: `${noun(items(['image']), 'picture')} · ${noun(items(['pdf']), 'PDF')}`, status: 'Not run yet', counts: null,
        open: { do: 'task', label: `Open ${starter.name}`, starter: 'scans' }, actions: [{ do: 'task', label: 'Set up Read text', starter: 'scans' }] });
      continue;
    }
    if (starter.id === 'transcribe') {
      const done = kindSum(cover, starter.kinds, field('transcript'));
      outcomes.push(total === 0
        ? { id: `starter:${starter.id}`, name: starter.name, model: '', scope: `No ${many} in this scope`, status: `Choose ${many} in Files`, counts: null, open: null, actions: [{ do: 'files', label: 'Choose files' }] }
        : { id: `starter:${starter.id}`, name: starter.name, model: onMac(starter.modelId, starter.model), scope: noun(total, one, many), status: done ? `${count(done)} transcribed · ${count(total - done)} remaining` : 'Not transcribed yet', counts: null, open: null, actions: [{ do: 'task', label: 'Choose scope', starter: 'transcribe' }] });
      continue;
    }
    // A starter shows when there is something for it to work on; Transcribe speech always shows, to say where recordings come from.
    if (total === 0) continue;
    const sample: ProcessAction = { do: 'sample', label: 'Try a sample', starter: starter.id };
    outcomes.push({ id: `starter:${starter.id}`, name: starter.name, model: onMac(starter.modelId, starter.model), scope: noun(total, one, many), status: 'Not run yet', counts: null, open: { do: 'task', label: `Open ${starter.name}`, starter: starter.id }, actions: [sample] });
  }
  const searchAction: ProcessAction = plan?.blocker || plan?.searchRun?.state === 'queued'
    ? { do: 'blocker', label: 'Show blocker' }
    : { do: 'searchable', label: plan?.blocked ? 'Review search setup' : 'Check and run' };
  const searchLocation = plan?.runs === 'this-mac'
    ? plan.model.status === 'ready' ? 'on this Mac' : 'not on this Mac yet'
    : plan?.runs;
  const searchRow: Outcome = !plan
    ? { id: 'searchable', name: 'Make searchable by meaning', model: '', scope: 'Coverage not read yet', status: 'Reading the search plan', counts: null, open: null, actions: [{ do: 'searchable', label: 'Check and run' }] }
    : { id: 'searchable', name: 'Make searchable by meaning', model: `${plan.model.name} · ${searchLocation}`, scope: noun(plan.coverage.total.items, 'item'),
      status: `${count(plan.coverage.total.embedded)} searchable${plan.blocked ? ' · blocked' : plan.coverage.total.waiting ? ` · ${count(plan.coverage.total.waiting)} to do` : ''}`, counts: null, open: null,
      actions: [searchAction] };
  // Make searchable sits after the picture and document outcomes and before speech, as the drawing orders them.
  const speech = outcomes.findIndex(row => row.id === 'starter:transcribe');
  outcomes.splice(speech < 0 ? outcomes.length : speech, 0, searchRow);
  for (const line of lines) {
    const { task } = line;
    if (task.output.kind === 'embedding' && task.scope.type === 'vault') continue; // already shown by the search row
    if (!taken.has(task.id) || bound.topics === task.id) {
      const outcome = taskOutcome(line, cover);
      if ((task.output.kind === 'field' && task.output.field === 'scanned-text') ||
          (task.output.kind === 'description' && task.name === 'Read scanned text')) {
        outcome.name = task.name === 'Read scanned text' ? 'Read scanned text (description task)' : `${task.name} (description task)`;
      }
      outcomes.push(outcome);
    }
  }

  const attention: Attention[] = [];
  for (const line of lines) {
    const run = line.task.lastRun, failed = outstandingOf(line.task);
    if (!run || !failed || ACTIVE.includes(run.state)) continue;
    const kinds = kindsOfScope(line.task.scope), [one, many] = kinds ? unitOf(kinds) : ['item', 'items'];
    attention.push({ id: `failed:${line.task.id}`, kind: 'failed', failed,
      text: run.failed === failed ? `Previous run of ${line.task.name}: ${noun(failed, one, many)} failed, ${noun(run.done, 'result')}.${run.reason ? ` ${run.reason}` : ''}`
        : `${line.task.name}: ${noun(failed, one, many)} failed and ${failed === 1 ? 'has' : 'have'} not been done since.`,
      action: failuresAction(line.task, failed) });
  }
  if (plan?.blocked) attention.push({ id: 'blocked:search', kind: 'blocked', failed: 0, text: `Make searchable by meaning cannot start. ${plan.blocked}`, action: searchAction });

  const waiting = lines.find(entry => entry.counts?.review);
  const ready = waiting?.task.output.kind === 'read_text'
    ? { taskId: waiting.task.id, text: waiting.waitingCount === 1 ? '1 reading is ready for review.' : `${noun(waiting.waitingCount, 'reading')} are ready for review.`, label: 'Review readings' }
    : waiting ? { taskId: waiting.task.id, text: `${count(waiting.counts!.review)} proposed ${MADE[waiting.task.output.kind] ?? 'results'} ${waiting.counts!.review === 1 ? 'is' : 'are'} ready.` } : null;

  // The next useful step: the first outcome the archive has material for and the record does not yet hold.
  const unfinished = (kinds: Kind[], name: string) => items(kinds) > 0 && kindSum(cover, kinds, field(name)) < items(kinds);
  const steps: [boolean, NextStep][] = [
    [items(['image', 'pdf']) > 0 && kindSum(cover, ['image', 'pdf'], field('read_text')) === 0,
      { says: 'Read the words on pictures and scanned pages.', why: '', action: { do: 'task', label: 'Set up Read text', starter: 'scans', taskId: bound.scans } }],
    [unfinished(['image'], lineOf('describe')?.task.output.field ?? 'description'), { says: 'Describe what is in the pictures.', why: 'Try instructions on a few examples before choosing a full run.', action: { do: 'sample', label: 'Try a picture task', starter: 'describe', taskId: bound.describe } }],
    [unfinished(['audio', 'video'], 'transcript'), { says: 'Turn what people say into text with times.', why: 'Choose the recordings first. Nothing runs until you start it.', action: { do: 'task', label: 'Choose recordings', starter: 'transcribe', taskId: bound.transcribe } }],
    [!!plan && plan.coverage.total.embedded < plan.coverage.total.items, { says: 'Make this vault searchable by meaning.', why: 'See what will be covered before anything runs.', action: searchAction }],
  ];
  const next = steps.find(([open]) => open)?.[1] ?? { says: 'Everything listed here is in the record.', why: 'New files, or a task of your own, will show here.', action: { do: 'new', label: 'New task' } };
  return { outcomes, attention, next, ready, bound };
}

/** What the failure list says about why: the engine's own reasons, most frequent first, or that none was reported. */
export function causeWords(items: FailedItem[], failed: number): string {
  if (!items.length) return failed ? 'Cause not read yet.' : '';
  const given = new Map<string, number>();
  for (const item of items) if (!unreported(item.reason)) given.set(item.reason!, (given.get(item.reason!) ?? 0) + 1);
  const partial = items.length < failed ? ` (from the first ${count(items.length)} of ${count(failed)})` : '';
  if (!given.size) return `Cause not reported${partial}.`;
  const unexplained = items.length - [...given.values()].reduce((sum, value) => sum + value, 0);
  const reasons = [...given].sort((a, b) => b[1] - a[1]).map(([reason, n]) => `${reason.replace(/\.$/, '')} (${count(n)})`);
  return `Reasons given${partial}: ${reasons.join('; ')}${unexplained ? `; cause not reported (${count(unexplained)})` : ''}.`;
}

/** A line on a starter: how much of the vault it covers. */
export function starterCount(starter: Starter, cover: Coverage): string {
  const total = kindSum(cover, starter.kinds, line => line.items);
  return `${starter.works}, ${count(total)}`;
}
/** Download words for a model of MultiWell's own that is not on this Mac yet: the engine's real size, no time promised. */
export const downloadWords = (row: DesktopModelRow | null) => row ? `${gigabytes(row.size_bytes)} to get` : 'its size is not known yet';

export type ReviewItem = {path: string; fingerprint: string; revision: string; proposals: {id: string; field: string; text: string; edited_text?: string; model: string; provider?: string; instruction_version: string; generated_at: string; task?: string; recognition?: RecognitionProvenance}[]; entries: Record<string, {active: {text: string; model: string; provider?: string; unavailable?: boolean}}>;
  /** The person's own note on this item, read only: at most 2,000 characters, `notesLimited` when it is longer. */
  notes?: string; notesLimited?: boolean};
/** Record position plus an exact revision while paging inside that record. Numeric offsets
 * remain supported at record boundaries. Changes require a refresh from the first page. */
export type ReviewCursor = {record: number; proposal: number; path: string; revision: string};
export type ReviewOffset = number | ReviewCursor;
export type ReviewPage = {items: ReviewItem[]; nextOffset: ReviewOffset | null; unreadable: number; waitingTotal?: number | null; blocked?: {path: string; proposalId: string; revision: string; reason: string}[]};

/** What Files reads of one item's record (`itemRecord`): accepted model entries with their provenance, how many
 *  model results wait for review, the person's tags and notes apart from the models' tags. Text is cut at 2,000
 *  characters; `shortened` says when anything was. Read only: nothing here can change the record. */
export type RecognitionProvenance = {
  model_name?: string; connection_label?: string;
  engine: string; model_id: string; model_version: string | null; instruction_revision: string; completed_at: string;
  layout?: RecognitionLayout;
  destination: string; engine_version?: string | null; method?: string; record_entry?: string; page?: number | null; stale?: boolean | null; unavailable?: boolean;
};
export type RecognitionLayout = {
  width_px: number; height_px: number; reading_order: string[];
  lines: { id: string; text: string; confidence?: PageXmlScore | null; polygon_px?: [number, number][] | null; baseline_px?: [number, number][] | null }[];
};
export type PageXmlScore = { value: number; scale: string; scope: 'page' | 'line' };
export type PageXmlDetails = {
  namespace: string; confidence: PageXmlScore | null; warning: string | null;
  layout: { width_px: number; height_px: number; lines: {
    id: string; text: string; confidence: PageXmlScore | null;
    polygon_px: [number, number][] | null; baseline_px: [number, number][] | null;
  }[] } | null;
};
export type AcceptedEntry = { field: string; text: string; model: string; provider: string | null; instructionVersion: string; generatedAt: string; recognition?: RecognitionProvenance; pageXml?: PageXmlDetails;
  /** Readings only. When this reading was accepted, if the record holds it; absent from older engines. */
  acceptedAt?: string | null; earlier?: EarlierReading[]; earlierMore?: number };
/** An accepted reading that was replaced, with only the dates its record holds. */
export type EarlierReading = { text: string; acceptedAt: string | null; replacedAt: string | null;
  recognition: { model_name: string; model_id: string; connection_label: string; engine: string; completed_at: string; destination: string; method: string; unavailable?: boolean } };
export type ItemRecord = {
  transcript?: { text: string; model: string } | null;
  pageXmlProposal?: { id: string; text: string; recognition: RecognitionProvenance; details: PageXmlDetails | null; activeChanged: boolean };
  path: string; kind: Kind; original: 'available' | 'missing' | 'changed' | 'away'; accepted: AcceptedEntry[]; pending: number;
  /** The tasks the waiting results came from, most first. A result with no task is counted in `pending` only. Absent from older engines. */
  pendingTasks?: { taskId: string; count: number; reading?: boolean }[];
  tags: { person: string[]; machine: string[] }; notes: string; revision: string | null; shortened?: boolean;
  /** False when the original was found but not compared with its record in full: too large, or it changed while read. */
  checked?: boolean;
  /** The fingerprint the record knows its original by, or null without a record; a saved anchor names the one it was made on. Absent from older engines. */
  fingerprint?: string | null;
};
/** A tile's caption (`recordStates`, at most 120 paths a call): the accepted fields and waiting results. An item whose record could not be read is absent. */
export type RecordState = { fields: string[]; pending: number };

// ---- returning later (ticket 17) ----
/** What a task's latest work left (`receipt`, rag_worker/task_runner.TaskRuns.receipt). Each item of the scope now is
 *  counted once, so `completed = accepted + awaiting + rejected` and `scope = completed + failed + remaining`.
 *  `failed` is the task's outstanding failures (ticket 05) still in the scope and not completed since. `everRan` is false when no full
 *  run was ever started and the record holds nothing of this task; `sampleOnly` when the only tries were samples. */
export type Receipt = {
  taskId: string; review: boolean; scope: number; latestRun: RunView | null;
  completed: number; accepted: number; awaiting: number; rejected: number; remaining: number; failed: number;
  sampleOnly: boolean; everRan: boolean;
};
/** One receipt card: `saved` (nothing ran), `done` (everything in the scope reviewed or written), otherwise `reopen`. */
export type ReceiptCard = {
  taskId: string; state: 'reopen' | 'saved' | 'done'; name: string; heading: string; says: string;
  /** The counts as label and value, in the order they add up. Empty when nothing ran. */
  rows: [string, string][];
  actions: ProcessAction[];
};
const MADE_ONE: Record<string, string> = { description: 'description', tags: 'tag proposal', field: 'result', match: 'match', transcript: 'transcript' };
const RUN_STATE_WORDS: Record<string, string> = { starting: 'running now', running: 'running now', preparing: 'getting ready', asking: 'waiting for your answer', queued: 'queued, not running',
  paused: 'paused', waiting: 'waiting', finished: 'finished', stopped: 'stopped', refused: 'refused' };
/** What a receipt says. Every number on the card is one of the receipt's own; nothing here counts. */
export function receiptCard(task: TaskRow, receipt: Receipt): ReceiptCard {
  const { scope, completed, accepted, awaiting, rejected, remaining, failed, latestRun: run } = receipt;
  const kinds = kindsOfScope(task.scope), [one, many] = kinds ? unitOf(kinds) : ['item', 'items'];
  const reading = task.output.kind === 'read_text';
  const made = reading ? 'readings' : MADE[task.output.kind] ?? 'results';
  const base = { taskId: task.id, name: task.name };
  if (!receipt.everRan) return { ...base, state: 'saved', heading: 'Task saved for later',
    says: receipt.sampleOnly ? 'Nothing ran. Trying a sample did not add anything to the record.' : 'Nothing ran. Nothing from this task is in the record.',
    rows: [], actions: [{ do: 'task', label: 'Review and start task', taskId: task.id }] };
  const going = !!run && [...ACTIVE, 'queued'].includes(run.state);
  // Proposals waiting from an earlier reviewed run are shown, and offered for review, whatever the task's review
  // setting is now: turning review off does not take them out of the record's queue.
  const reviewed = receipt.review || awaiting > 0;
  const rows: [string, string][] = [['Completed', `${count(completed)} of ${noun(scope, one, many)}`],
    [reviewed ? 'Accepted into records' : 'Written into records', count(accepted)],
    ...(reviewed ? [[reading ? 'Readings waiting for review' : 'Awaiting review', count(awaiting)] as [string, string]] : []),
    ...(rejected ? [[reading ? 'Discarded' : 'Rejected', count(rejected)] as [string, string]] : []),
    ['Remaining to process', count(remaining)], ['Still failing', count(failed)]];
  const when = run ? new Date(run.finishedAt ?? run.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '';
  const says = run ? `Last run ${when} · ${RUN_STATE_WORDS[run.state] ?? run.state} · ${reading ? 'latest readings' : 'latest acknowledged results'}`
    : reading ? 'Readings are in the record. No run of this task is listed.' : 'Results are in the record; no run of this task is listed.';
  if ((run ?? task.lastRun)?.onRequest) return { ...base, state: 'reopen', heading: task.name,
    says: run?.done === 1 ? `Last run ${when}: 1 page read on request.` : says, rows,
    actions: [{ do: 'task', label: 'Open the task', taskId: task.id },
      ...(awaiting ? [{ do: 'review' as const, label: `Review ${noun(awaiting, 'reading')}`, taskId: task.id }] : [])] };
  // All reviewed: everything in the scope has a decided result. Completed counts waiting proposals too, so done needs none.
  if (!going && completed > 0 && completed === scope && awaiting === 0) return { ...base, state: 'done',
    heading: `${noun(accepted, reading ? 'reading' : MADE_ONE[task.output.kind] ?? 'result', made)} ${receipt.review ? 'accepted' : 'in the record'}`,
    says: `${says}. Model provenance is in readable records. Search coverage is checked separately.`, rows,
    actions: [{ do: 'searchable', label: 'Check search coverage' }] };
  const actions: ProcessAction[] = [];
  if (awaiting) actions.push({ do: 'review', label: `Review ${noun(awaiting, reading ? 'reading' : 'proposal')}`, taskId: task.id });
  if (remaining && !going) actions.push({ do: 'resume', label: `Resume remaining ${count(remaining)}`, taskId: task.id });
  return { ...base, state: 'reopen', heading: task.name, says, rows, actions };
}
