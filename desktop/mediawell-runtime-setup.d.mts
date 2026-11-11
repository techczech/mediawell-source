// Processing-setup backend contract (mediawell-runtime-setup.mjs). The window reaches it
// through `window.archiveDesktop.runtimeSetup` (archive-preload.cjs); agents through
// `mediawell content runtime-setup …` (mediawell-content.mjs). Requests carry only
// operation names, role names and opaque identifiers issued by the main process.
export type Role = 'embedding' | 'transcription' | 'generation';
export type Group = 'base' | 'local_search' | 'local_speech' | 'local_generation';
/** 32 lowercase hex characters, issued by `inspect`/`recheck` (plan) or `begin` (job). */
export type Handle = string;
/** 64 lowercase hex characters: the review identity shown with a plan. */
export type Review = string;

export type SetupRequest =
  | { operation: 'state' }
  | { operation: 'inspect'; roles: Role[]; taskOperationId?: string }
  /** A task in an open vault. Main reads the task itself and derives the roles from its model; none are sent. */
  | { operation: 'inspect'; vaultTask: { vaultId: string; taskId: string } }
  | { operation: 'recheck'; plan: Handle }
  | { operation: 'begin'; plan: Handle; review: Review; acknowledge: string[] }
  | { operation: 'pause' | 'resume' | 'cancel' | 'discard' | 'activate'; job: Handle };

/** Exact when every part is known; otherwise null plus the sum of the known parts. */
export interface ByteTotal { exact: number | null; knownLowerBound: number }
export interface Reason { code: string; severity: 'blocking' | 'uncertainty'; detail: string; role?: Role }

/** The vault task a plan or preparation is bound to, as main read it: a new task version is a new review. */
export interface VaultTaskBinding { vaultId: string; taskId: string; version: number; label: string; roles: Role[] }

export interface PlanView {
  task?: {operationId:string;catalogueIds:string[]};
  vaultTask?: VaultTaskBinding;
  plan: Handle;
  review: Review;
  state: 'planned' | 'unqualified' | 'blocked';
  /** Never true: readiness belongs to the running engine, not to a plan. */
  ready: false;
  canBegin: boolean;
  nothingToPrepare: boolean;
  alreadyActive: boolean;
  groups: Group[];
  active: { kind: EnvironmentKind; groups: Group[] };
  roles: Record<string, { provider: string; state: string; group?: Group; note?: string }>;
  packages: {
    count: number;
    /** Exact bytes still to download for the package archives (models excluded). */
    downloadBytes: number;
    reusedBytes: number;
    archiveBytes: ByteTotal;
    installedBytes: ByteTotal;
    components: { name: string; version: string; purpose: string; bytes: number; state: string; reused: boolean }[];
  };
  /** Pinned model identities; their files are downloaded separately after licence acceptance. */
  models: Record<string, { repo: string; revision: string; format: string; licence: string | null; catalogueEstimateBytes: number | null; requiredFiles: string[]; state: string; preparation: string }>;
  totals: { networkBytes: ByteTotal; additionalInstalledBytes: ByteTotal; peakAdditionalBytes: ByteTotal };
  destination: { label: string; writable: boolean };
  memory: { physicalBytes: number | null; pressure: string | null; qualification: 'unknown' | 'no-local-inference-selected' };
  reasons: Reason[];
  /** Every uncertainty code that `begin` must receive, exactly, in `acknowledge`. A vault-task plan also asks for
   * `prepare-for-task`: consent to download and install these packages for that task. */
  acknowledge: string[];
}

export type JobState = 'queued' | 'checking' | 'downloading' | 'measuring' | 'installing' | 'testing' | 'recording'
  | 'verified' | 'active' | 'paused' | 'interrupted' | 'failed' | 'cancelled' | 'retained' | 'retired';

export interface JobProgress {
  selectedTask?: {operationId:string;catalogueIds:string[]};
  vaultTask?: VaultTaskBinding;
  job: Handle;
  state: JobState;
  phase: string;
  code: string | null;
  reason: string | null;
  groups: Group[];
  planId: string | null;
  identity: string | null;
  packages: { total: number; verified: number; bytes: number | null; verifiedBytes: number | null };
  components: { name: string; version: string; bytes: number; state: 'verified' | 'missing'; source: 'downloaded' | 'reused' | null }[];
  measured: null | {
    expandedBytes: { exact: number; scope: string };
    files: number;
    blockSize: number;
    allocationBytes: { conservativeBound: number; scope: string };
    peakBytes: { conservativeBound: number; scope: string };
    unmeasured: string[];
    freeBytes: number;
    measuredAt: string;
  };
  installed: null | { regularBytes: { exact: number; scope: string }; files: number; bytecode?: number };
  health: null | { ok: boolean };
  retained: string[];
  updatedAt: string | null;
}

export type EnvironmentKind = 'bundled-base' | 'staged' | 'legacy-full' | 'installer' | 'unknown';
export interface ActivationOutcome {
  outcome: 'activated' | 'activated-unrecorded' | 'recovered' | 'failed';
  running: { kind: EnvironmentKind; id: string } | null;
  detail: string;
  at: string;
  job: Handle;
}
export interface SetupState {
  active: { kind: EnvironmentKind; groups: Group[]; identity: string | null; environment?: Handle };
  running: Handle | null;
  jobs: JobProgress[];
  lastOutcome: ActivationOutcome | null;
  receipts: { at: string; event: string }[];
  pendingActivation: boolean;
}

/** A refusal, returned as a value: fixed path-free text; `planChanged` carries the fresh plan to review. After the backend's `close()` began, every operation except `state` and `pause` is refused with code `closed`. */
export interface Refused { refused: { code: string; message: string; plan?: PlanView } }
export type Result<T> = Promise<T | Refused>;

/** Malformed requests (wrong fields, unknown roles, bad handles) reject instead. */
export interface RuntimeSetupBridge {
  state(): Result<SetupState>;
  inspect(roles: Role[], taskOperationId?: string): Result<PlanView>;
  /** Plan exactly what one task in an open vault needs. Older bridges may lack it. */
  inspectVaultTask?(vaultId: string, taskId: string): Result<PlanView>;
  recheck(plan: Handle): Result<PlanView & { changed: boolean }>;
  begin(plan: Handle, review: Review, acknowledge: string[]): Result<JobProgress>;
  pause(job: Handle): Result<JobProgress>;
  resume(job: Handle): Result<JobProgress>;
  cancel(job: Handle): Result<{ removed: boolean; retained: string[] }>;
  discard(job: Handle): Result<{ removed: boolean; retained: string[] }>;
  activate(job: Handle): Result<ActivationOutcome>;
  onChanged(listener: (state: SetupState) => void): () => void;
}

export function settingsDestination(values: Record<string, unknown>, role: Role): string;
export function createRuntimeSetup(options: {
  runtime: unknown; support: string; resources?: string;
  settings: () => Record<string, unknown>; teaching?: unknown; beforeSwitch?: () => Promise<void>;
  /** Main's task authority (mediawell-tasks.mjs preparationTask). */
  vaultTasks?: { preparationTask(vaultId: string, taskId: string): Promise<{ task: { id: unknown; version: unknown; label: unknown; model: { source: unknown; id: unknown } | null }; held: () => boolean }> };
}): Promise<{ dispatch(request: SetupRequest): Promise<unknown>; respond(request: SetupRequest): Promise<unknown>; lease: { guard<T>(work: () => Promise<T>): Promise<T>; exclusive<T>(work: () => Promise<T>): Promise<T> }; on(name: 'changed', listener: (state: SetupState) => void): void; close(): Promise<void> }>;
