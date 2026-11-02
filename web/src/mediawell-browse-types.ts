// Browse DTOs shared by the window and headless operations (rag_worker/browse_locations.py,
// desktop/mediawell-browse.mjs). Identifiers are issued by the running engine: 32 lowercase
// hexadecimal characters for locations and items, 64 for observed revisions. They are
// revoked when the engine restarts or switches library; they are never paths.

export type BrowseItemRef = { locationId: string; itemId: string; revision: string };

export type BrowseItem = BrowseItemRef & {
  name: string;
  /** Folder below the opened location, for display only ('' at its top level). */
  folder: string;
  kind: 'image' | 'audio' | 'video' | 'document' | 'text' | 'unsupported';
  availability: 'available' | 'changed' | 'missing' | 'unreadable' | 'offline';
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  catalogueId: string | null;
  previewState: 'available' | 'not-prepared' | 'unsupported' | 'failed';
};

export type BrowseDiscovery = 'running' | 'stopping' | 'stopped' | 'complete' | 'failed';

export type BrowseLocationState = {
  locationId: string;
  engineEpoch: string;
  name: string;
  displayPath: string;
  discovery: BrowseDiscovery;
  inventoryComplete: boolean;
  /** Found so far; final only when inventoryComplete. */
  foundCount: number;
  foundBytes: number;
  skipped: number;
  /** Discovery paused after one bounded batch (100,000 new items); not a total limit. Paging to
   *  the end of the found items, or resume, continues it. False after a person's stop. */
  limitReached: boolean;
};

export type BrowsePage = {
  locationId: string;
  engineEpoch: string;
  items: BrowseItem[];
  cursor: string | null;
  foundCount: number;
  discovery: BrowseDiscovery;
  inventoryComplete: boolean;
};

/** The engine's checked answer to "does the granted path still name the bound folder". It is not
 *  derived from discovery metadata and reads directory names only, never a file. */
export type BrowseAvailability = { locationId: string; engineEpoch: string; root: 'available' | 'unavailable' };

export type BrowseOpenResult = { opened: false } | { opened: true; location: BrowseLocationState };

/** A person-confirmed link from a source to an accompanying plain-text file (browse_associations.py).
 *  It lives only as long as this engine and both folders' grants: `remembered` is always false. */
export type TextLink = {
  target: BrowseItemRef;
  text: BrowseItemRef & { name: string | null; folder: string | null; locationName: string | null };
  origin: 'associated-source-text';
  confirmedBy: 'person';
  remembered: boolean;
  linkedAt: string;
  availability: 'available' | 'changed' | 'missing' | 'unreadable' | 'offline';
};
export type TextLinkState = { target: BrowseItemRef; association: TextLink | null };
export type LinkedText = { association: TextLink; mime: 'text/plain'; text: string };
export type BrowseText = BrowseItemRef & { mime: 'text/plain'; text: string };
/** One checked byte range of a source, base64 encoded; at most 1 MiB. */
export type BrowseRead = BrowseItemRef & { mime: string; offset: number; length: number; sizeBytes: number; eof: boolean; data: string };
/** A Word, RTF or ODT file as the engine's textutil HTML. Untrusted until the shared sanitiser has cleaned it. */
export type BrowseConvert = BrowseItemRef & { format: string; mime: 'text/html'; html: string; truncated: boolean };
/** Where a file's prepared form stands. `message` names a missing tool or why it failed, and may be shown as it stands. */
export type BrowsePrepared = BrowseItemRef & { format: string; state: 'preparing' | 'ready' | 'failed' | 'needs-tool'; pdfBytes?: number; textBytes?: number; truncated?: boolean; missing?: string[]; message?: string | null };

/** Size ceilings shared with the engine and the content socket. */
export const BROWSE_LIMITS = { page: 250, read: 1024 * 1024, preview: 512 * 1024, text: 512 * 1024, response: 4 * 1024 * 1024 } as const;

export type BrowseBridge = {
  taskPlan?(catalogueIds: string[]): Promise<SelectedTask>;
  taskAction?(operationId: string, action: 'start'|'resume'|'pause'|'cancel'|'status'): Promise<SelectedTask>;
  reconnect?(workspaceId: string): Promise<BrowseOpenResult & { recovery?: RecoveryPage }>;
  recoverPage?(workspaceId: string, locationId: string, offset: number): Promise<RecoveryPage>;
  openFolder(): Promise<BrowseOpenResult>;
  close(locationId: string): Promise<{ locationId: string; revoked: boolean }>;
};

export type WorkspaceView = { layout: 'grid' | 'picture'; filter: string; sort: 'name-asc' | 'name-desc' | 'folder' | 'name' | 'kind'; inspector?: 'closed' | 'details' | 'text'; scrollOffset?: number; active?: BrowseItemRef | null; scrollAnchor?: BrowseItemRef | null; selection: BrowseItemRef[]; anchor: BrowseItemRef | null };
export type SavedWorkspace = { workspaceId: string; view: WorkspaceView; root: { name: string; foundCount: number; inventoryComplete: boolean; discovery: BrowseDiscovery } };
export type WorkspacePage = SavedWorkspace & { generation: string; nextOffset: number | null; items: BrowseItem[] };
export type RecoveryPage = { bindings: { saved: BrowseItemRef; fresh: BrowseItemRef }[]; nextOffset: number | null };

/** Registration captures at most 512 issued references. Retain operationId before confirm;
 * only the committed mapping may become the input of a selected task. */
export type RegistrationFailure = { source: BrowseItemRef; reason: string };
export type RegistrationReview = {
  operationId: string; confirmation: string; expiresAt: number;
  selection: BrowseItemRef[]; ready: number; failures: RegistrationFailure[];
};
export type RegistrationAuthority = { operationId: string; confirmation: string };
export type RegistrationOutcome = {
  operationId: string; state: 'reviewed' | 'admitted' | 'cancelled' | 'interrupted' | 'failed' | 'committed';
  jobId: string | null;
  mapping: { source: BrowseItemRef; catalogueId: string; action: 'added' | 'duplicate' | 'repaired' }[];
  counts: { added: number; duplicates: number; repaired: number }; failures: RegistrationFailure[];
};
export type RegistrationOperations = {
  review(selection: readonly BrowseItemRef[]): Promise<RegistrationReview>;
  confirm(authority: RegistrationAuthority): Promise<RegistrationOutcome>;
  cancel(authority: RegistrationAuthority): Promise<RegistrationOutcome>;
  outcome(operationId: string): Promise<RegistrationOutcome>;
};

/** Fixed canonical selection; retain operationId before start. No renderer panel yet. */
export type SelectedTask = { operationId: string; state: 'reviewed'|'running'|'paused'|'cancelled'|'failed'|'complete'; catalogueIds: string[]; attempts: number; destinations: Record<string,{provider:'local'|'worker';consent:boolean}>; requirements: Record<string,{model:{repo:string;revision:string;size_bytes:number};packages:string[];readiness:{status:string;packages_ready:boolean|null}}>; outcome: {completed?:number;queued?:number;failures?:number;completedIds?:string[];failedIds?:string[]}; unavailable: string[]; estimatedBytes: null };
export type SelectedTaskOperations = { plan(catalogueIds: readonly string[]): Promise<SelectedTask>; action(operationId: string, action:'start'|'resume'|'pause'|'cancel'|'status'): Promise<SelectedTask> };
