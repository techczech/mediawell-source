// Browse state shared by the folder gallery and the imported-library adapter.
//
// Pure: no fetch, no DOM. One reducer holds every opened collection; filter, sort and the
// visible ordering are derived here once and fed to the gallery, the picture strip and
// Previous/Next. One selection (mediawell-browse-selection) serves both layouts; switching
// between them never makes a second one. Identities are the ids the
// engine issued (or the canonical catalogue id); a name, an index or a path is never an
// identity. Filename filtering and sorting use the displayed name only and never inference.
import { documentFormat } from '../../shared/document-read.mjs';
import type { BrowseDiscovery, BrowseItem, BrowseLocationState, BrowsePage } from './mediawell-browse-types';
import { extend, noSelection, retain, selectOne, step, toggle, type Selection } from './mediawell-browse-selection';

export type CollectionSource = 'folder' | 'catalogue';
export type ItemKind = BrowseItem['kind'];

/** One row in a collection. For a folder, `id` is the engine's item id; for the imported
 *  library it is the canonical catalogue source id, unchanged. */
export type CollectionItem = {
  id: string;
  source: CollectionSource;
  /** Engine reference for folder items; null for catalogue rows. */
  locationId: string | null;
  revision: string | null;
  name: string;
  folder: string;
  kind: ItemKind;
  availability: BrowseItem['availability'];
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  catalogueId: string | null;
  previewState: BrowseItem['previewState'];
  /** Authenticated media URL for an image preview, or null when none can be requested. */
  previewUrl: string | null;
  /** Catalogue processing state, shown as-is ('pending', 'indexed', 'error', ...). */
  status: string | null;
};

export const CATALOGUE_KEY = 'catalogue';

export type Collection = {
  key: string;
  source: CollectionSource;
  title: string;
  /** Display path (folders only); never an authority. */
  path: string;
  locationId: string | null;
  engineEpoch: string | null;
  items: CollectionItem[];
  cursor: string | null;
  discovery: BrowseDiscovery;
  /** The engine finished discovery. It says nothing about how many pages this window has loaded. */
  inventoryComplete: boolean;
  /** Every page up to the end of a completed inventory has been loaded: only then are the rows held the whole collection. */
  retrieved: boolean;
  foundCount: number;
  foundBytes: number;
  /** Bytes of the rows held so far. */
  listedBytes: number;
  skipped: number;
  limitReached: boolean;
  /** The location can no longer be reached (engine restarted, folder gone). */
  disconnected: boolean;
  /** The engine's checked answer about the granted folder itself; 'unknown' until asked. Not discovery metadata. */
  root: 'unknown' | 'available' | 'unavailable';
  failure: string | null;
};

export type BrowseSort = 'folder' | 'name' | 'kind';
export type BrowseMode = 'gallery' | 'picture-strip' | 'recording' | 'document';
export type InspectorView = 'closed' | 'details' | 'text';
/** What the Folder screen's filters pick: 'every' shows every row (the older pages); 'media' is the Folder screen's All, the three
 *  groups a person can open (pictures, recordings, documents), leaving transcripts and unsupported files out. */
export type KindFilter = 'every' | 'media' | 'picture' | 'recording' | 'document';
/** The Folder screen group an item belongs to, or null for transcripts and unsupported files. Plain text and Markdown files are documents the
 *  Document screen reads (ticket 25), so they are listed with the documents; other text files (captions) stay outside the groups. */
export const groupOf = (item: { kind: ItemKind; name: string }): Exclude<KindFilter, 'every' | 'media'> | null => {
  const { kind } = item;
  if (kind === 'text') { const format = documentFormat(item.name); return format === 'text' || format === 'markdown' ? 'document' : null; }
  return kind === 'image' ? 'picture' : kind === 'audio' || kind === 'video' ? 'recording' : kind === 'document' ? 'document' : null;
};
/** Counts of what is held, per group; `media` is their sum and `other` is every row outside the groups. */
export function kindCounts(collection: Collection | null) {
  const counts = { media: 0, picture: 0, recording: 0, document: 0, other: 0 };
  for (const item of collection?.items ?? []) {
    const group = groupOf(item);
    if (group) { counts[group]++; counts.media++; } else counts.other++;
  }
  return counts;
}
/** Where the gallery was when Picture and strip opened: the first item in view, how far its row
 *  was scrolled past, and which filter/sort that described. Restored by id, never by index. */
export type GalleryPosition = { anchorId: string | null; offset: number; queryRevision: string };

/** A vault's folders shown as one collection: `keys` are the open folder collections; `focus` narrows it to one of them. */
export type CollectionGroup = { key: string; title: string; keys: string[]; focus: string | null };

export type BrowseState = Selection & {
  collections: Record<string, Collection>;
  group: CollectionGroup | null;
  order: string[];
  activeKey: string | null;
  contextRevision: number;
  query: string;
  sort: BrowseSort;
  kind: KindFilter;
  mode: BrowseMode;
  /** The person's choice; the inspector shows only while something is selected. */
  inspector: InspectorView;
  galleryPosition: GalleryPosition | null;
  /** Set when a refresh dropped the selection; shown once, never silently re-pointed. */
  notice: string | null;
};

export const initialBrowseState: BrowseState = { collections: {}, group: null, order: [], activeKey: null, contextRevision: 0, query: '', sort: 'folder', kind: 'every', ...noSelection,
  mode: 'gallery', inspector: 'details', galleryPosition: null, notice: null };

export type BrowseAction =
  | { type: 'workspace-offline'; key: string; previews: Record<string, string | null> }
  | { type: 'workspace'; contextRevision?: number; collection: Collection; view: { query: string; selectedIds: string[]; activeId: string | null; anchorId: string | null; mode: BrowseMode; sort: BrowseSort; inspector: InspectorView; galleryPosition: GalleryPosition | null } }
  | { type: 'opened'; location: BrowseLocationState }
  /** Shows the opened folders `keys` as one collection (a vault); `leave` removes them again. */
  | { type: 'group'; key: string; title: string; keys: string[] }
  | { type: 'focus'; key: string | null }
  | { type: 'leave' }
  /** `keepFlags`: the page started before a newer state answer, so it adds rows but does not move discovery flags. */
  | { type: 'page'; page: BrowsePage; keepFlags?: boolean }
  | { type: 'root'; key: string; root: 'unknown' | 'available' | 'unavailable' }
  | { type: 'location'; location: BrowseLocationState }
  | { type: 'catalogue'; items: CollectionItem[] }
  | { type: 'activate'; key: string }
  | { type: 'close'; key: string }
  | { type: 'disconnected'; key: string }
  | { type: 'failed'; key: string; message: string }
  /** A plain click (`reveal`: also shows the inspector) or a keyboard move; null clears everything. */
  | { type: 'select'; id: string | null; reveal?: boolean }
  | { type: 'toggle'; id: string }
  | { type: 'extend'; id: string; order: readonly string[] }
  | { type: 'step'; delta: number; order: readonly string[] }
  /** Picture and strip needs an active item; `position` records the gallery being left. */
  | { type: 'mode'; mode: BrowseMode; position?: GalleryPosition }
  | { type: 'open'; id: string; position?: GalleryPosition; mode?: Exclude<BrowseMode, 'gallery'> }
  | { type: 'inspector'; inspector: InspectorView }
  | { type: 'query'; query: string }
  | { type: 'sort'; sort: BrowseSort }
  | { type: 'kind'; kind: KindFilter }
  | { type: 'dismiss-notice' };

export function folderItem(row: BrowseItem, previewUrl: string | null): CollectionItem {
  return {
    id: row.itemId, source: 'folder', locationId: row.locationId, revision: row.revision, name: row.name, folder: row.folder,
    kind: row.kind, availability: row.availability, sizeBytes: row.sizeBytes, width: row.width, height: row.height,
    duration: row.duration, catalogueId: row.catalogueId, previewState: row.previewState, previewUrl, status: null,
  };
}

const folderCollection = (location: BrowseLocationState): Collection => ({
  key: location.locationId, source: 'folder', title: location.name, path: location.displayPath, locationId: location.locationId,
  engineEpoch: location.engineEpoch, items: [], cursor: null, discovery: location.discovery, inventoryComplete: location.inventoryComplete, retrieved: false,
  foundCount: location.foundCount, foundBytes: location.foundBytes, listedBytes: 0, skipped: location.skipped, limitReached: location.limitReached,
  disconnected: false, root: 'unknown', failure: null,
});

const withState = (collection: Collection, location: BrowseLocationState): Collection => ({
  ...collection, discovery: location.discovery, inventoryComplete: location.inventoryComplete, retrieved: collection.retrieved && location.discovery === 'complete', foundCount: location.foundCount,
  foundBytes: location.foundBytes, skipped: location.skipped, limitReached: location.limitReached, disconnected: false, failure: null,
});

/** The group's open folders as one collection, or just the focused one. Rows keep each folder's order, one folder after another. */
export function groupCollection(group: CollectionGroup, collections: Record<string, Collection>): Collection {
  const held = (group.focus ? [group.focus] : group.keys).map(key => collections[key]).filter((entry): entry is Collection => !!entry);
  const all = (test: (entry: Collection) => boolean) => held.every(test);
  const any = (test: (entry: Collection) => boolean) => held.some(test);
  return {
    key: group.key, source: 'folder', title: group.title, path: '', locationId: null, engineEpoch: null, items: held.flatMap(entry => entry.items), cursor: null,
    discovery: any(entry => entry.discovery === 'running') ? 'running' : any(entry => entry.discovery === 'stopping') ? 'stopping' : any(entry => entry.discovery === 'failed') ? 'failed'
      : any(entry => entry.discovery === 'stopped') ? 'stopped' : 'complete',
    inventoryComplete: all(entry => entry.inventoryComplete), retrieved: all(entry => entry.retrieved),
    foundCount: held.reduce((sum, entry) => sum + entry.foundCount, 0), foundBytes: held.reduce((sum, entry) => sum + entry.foundBytes, 0),
    listedBytes: held.reduce((sum, entry) => sum + entry.listedBytes, 0), skipped: held.reduce((sum, entry) => sum + entry.skipped, 0),
    limitReached: any(entry => entry.limitReached), disconnected: held.length > 0 && all(entry => entry.disconnected),
    root: !held.length ? 'available' : all(entry => entry.root === 'unavailable') ? 'unavailable' : any(entry => entry.root === 'available') ? 'available' : 'unknown',
    failure: held.length > 0 && all(entry => !!entry.failure) ? held[0].failure : null,
  };
}

/** Engine epoch change: the old cursor and rows belong to a previous engine. They are dropped
 *  rather than matched by position, and a selection is kept only if its id is issued again. */
function resetEpoch(collection: Collection, epoch: string): Collection {
  return { ...collection, engineEpoch: epoch, items: [], cursor: null, inventoryComplete: false, retrieved: false, foundCount: 0, foundBytes: 0, listedBytes: 0 };
}

/** A new or refreshed collection starts in the gallery with nothing selected. */
const clear = (state: BrowseState, patch: Partial<BrowseState> = {}): BrowseState => ({ ...state, ...noSelection, mode: 'gallery', galleryPosition: null, ...patch });
const selecting = (state: BrowseState, selection: Selection, reveal = false): BrowseState => ({
  ...state, ...selection, notice: null, inspector: reveal && state.inspector === 'closed' ? 'details' : state.inspector,
  // Picture and strip shows one active item; with none left it returns to the gallery.
  mode: selection.activeId ? state.mode : 'gallery',
});

export function browseReducer(state: BrowseState, action: BrowseAction): BrowseState {
  if (action.type === 'workspace' && action.contextRevision !== undefined && action.contextRevision !== state.contextRevision) return state;
  const next = reduceBrowse(state, action);
  // Intent and authority changes count even when React batches A -> B -> A.
  // Appending discovery pages and rendering the same view do not change intent.
  const changesContext = ['opened', 'group', 'focus', 'leave', 'activate', 'close', 'failed', 'disconnected', 'select', 'toggle', 'extend', 'step', 'mode', 'open', 'inspector', 'query', 'sort', 'kind'].includes(action.type)
    || (action.type === 'workspace' && action.contextRevision === undefined);
  return next !== state && changesContext ? { ...next, contextRevision: state.contextRevision + 1 } : next;
}

function reduceBrowse(state: BrowseState, action: BrowseAction): BrowseState {
  switch (action.type) {
    case 'workspace-offline': {
      const collection = state.collections[action.key];
      if (!collection) return state;
      return { ...state, collections: { ...state.collections, [action.key]: { ...collection, root: 'unavailable', items: collection.items.map(item => ({ ...item, availability: 'offline', catalogueId: null, previewUrl: action.previews[item.id] ?? null })) } } };
    }
    case 'workspace': return { ...state, ...action.view, collections: { ...state.collections, [action.collection.key]: action.collection }, order: state.order.includes(action.collection.key) ? state.order : [...state.order, action.collection.key], activeKey: action.collection.key };
    case 'opened': {
      const key = action.location.locationId;
      const existing = state.collections[key];
      const collection = existing ? withState(existing, action.location) : folderCollection(action.location);
      return clear({ ...state, collections: { ...state.collections, [key]: collection }, order: state.order.includes(key) ? state.order : [...state.order, key],
        activeKey: key, query: '', notice: null });
    }
    case 'group': return clear({ ...state, group: { key: action.key, title: action.title, keys: action.keys, focus: null }, activeKey: action.key, query: '', notice: null });
    case 'focus': return state.group && state.group.focus !== action.key && (action.key === null || state.group.keys.includes(action.key))
      ? clear({ ...state, group: { ...state.group, focus: action.key } }) : state;
    case 'leave': {
      if (!state.group) return state;
      const gone = new Set(state.group.keys);
      const collections = Object.fromEntries(Object.entries(state.collections).filter(([key]) => !gone.has(key)));
      const order = state.order.filter(key => !gone.has(key));
      return clear({ ...state, collections, order, group: null, activeKey: order[0] ?? null, query: '', notice: null });
    }
    case 'location': {
      const current = state.collections[action.location.locationId];
      if (!current) return state;
      return { ...state, collections: { ...state.collections, [current.key]: withState(current, action.location) } };
    }
    case 'page': {
      const current = state.collections[action.page.locationId];
      if (!current) return state;
      let base = current;
      let next = state;
      if (current.engineEpoch && current.engineEpoch !== action.page.engineEpoch) {
        base = resetEpoch(current, action.page.engineEpoch);
        next = state.activeKey !== current.key ? state : state.selectedIds.length
          ? clear(state, { notice: 'The folder was refreshed, so the selection was cleared. Select an item again.' }) : clear(state);
      }
      // Stable identities: a row already held keeps its place; only unseen ids append.
      const known = new Set(base.items.map(item => item.id));
      const fresh = action.page.items.filter(row => !known.has(row.itemId)).map(row => folderItem(row, previewUrl(row)));
      const items = fresh.length ? [...base.items, ...fresh] : base.items;
      const flags = action.keepFlags && base.engineEpoch === action.page.engineEpoch
        ? { discovery: base.discovery, inventoryComplete: base.inventoryComplete, foundCount: Math.max(base.foundCount, items.length), disconnected: base.disconnected, failure: base.failure }
        : { discovery: action.page.discovery, inventoryComplete: action.page.inventoryComplete, foundCount: Math.max(action.page.foundCount, items.length), disconnected: false, failure: null };
      const collection: Collection = { ...base, ...flags, engineEpoch: action.page.engineEpoch, items, cursor: action.page.cursor,
        retrieved: action.page.cursor === null && flags.discovery === 'complete',
        listedBytes: base.listedBytes + fresh.reduce((sum, row) => sum + (row.sizeBytes ?? 0), 0) };
      return { ...next, collections: { ...next.collections, [current.key]: collection } };
    }
    case 'catalogue': {
      const previous = state.collections[CATALOGUE_KEY];
      const collection: Collection = {
        key: CATALOGUE_KEY, source: 'catalogue', title: 'Imported library', path: '', locationId: null, engineEpoch: null, items: action.items, cursor: null,
        discovery: 'complete', inventoryComplete: true, retrieved: true, foundCount: action.items.length, foundBytes: action.items.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0),
        listedBytes: 0, skipped: 0, limitReached: false, disconnected: false, root: 'available', failure: null,
      };
      const next = { ...state, collections: { ...state.collections, [CATALOGUE_KEY]: previous ? { ...previous, ...collection } : collection },
        order: state.order.includes(CATALOGUE_KEY) ? state.order : [CATALOGUE_KEY, ...state.order], activeKey: state.activeKey ?? CATALOGUE_KEY };
      if (state.activeKey !== CATALOGUE_KEY) return next;
      // A removed library source leaves the selection; nothing else takes its place.
      const ids = new Set(action.items.map(item => item.id));
      const kept = retain(state, id => ids.has(id));
      return kept === state ? next : selecting(next, kept);
    }
    case 'activate':
      return state.collections[action.key] ? clear(state, { activeKey: action.key, query: '', notice: null }) : state;
    case 'close': {
      const { [action.key]: _gone, ...rest } = state.collections;
      const order = state.order.filter(key => key !== action.key);
      const next = { ...state, collections: rest, order, activeKey: state.activeKey === action.key ? order[0] ?? null : state.activeKey };
      return state.activeKey === action.key ? clear(next) : next;
    }
    case 'root': {
      const current = state.collections[action.key];
      return current && current.root !== action.root ? { ...state, collections: { ...state.collections, [action.key]: { ...current, root: action.root } } } : state;
    }
    case 'disconnected': {
      const current = state.collections[action.key];
      return current ? { ...state, collections: { ...state.collections, [action.key]: { ...current, disconnected: true, discovery: current.inventoryComplete ? 'complete' : 'stopped' } } } : state;
    }
    case 'failed': {
      const current = state.collections[action.key];
      return current ? { ...state, collections: { ...state.collections, [action.key]: { ...current, failure: action.message, disconnected: false } } } : state;
    }
    case 'select': return action.id === null ? clear(state, { mode: 'gallery', galleryPosition: state.galleryPosition, notice: null })
      : selecting(state, selectOne(action.id), action.reveal);
    case 'toggle': return selecting(state, toggle(state, action.id), true);
    case 'extend': return selecting(state, extend(state, action.id, action.order), true);
    case 'step': { const next = step(state, action.order, action.delta); return next ? selecting(state, next) : state; }
    case 'mode':
      if (action.mode === state.mode || (action.mode !== 'gallery' && !state.activeId)) return state;
      return { ...state, mode: action.mode, galleryPosition: action.mode !== 'gallery' ? action.position ?? state.galleryPosition : state.galleryPosition };
    case 'open': return { ...selecting(state, selectOne(action.id), true), mode: action.mode ?? 'picture-strip', galleryPosition: state.mode === 'gallery' ? action.position ?? state.galleryPosition : state.galleryPosition };
    case 'inspector': return { ...state, inspector: action.inspector };
    case 'query': return { ...state, query: action.query.slice(0, 200) };
    case 'sort': return { ...state, sort: action.sort };
    case 'kind': return state.kind === action.kind ? state : { ...state, kind: action.kind };
    case 'dismiss-notice': return { ...state, notice: null };
  }
}

/** Authenticated engine URL for a folder image's checked preview; requested only on demand. */
function previewUrl(row: BrowseItem): string | null {
  return row.kind === 'image' && row.previewState !== 'unsupported' && row.availability === 'available'
    ? `/api/browse/items/${row.locationId}/${row.itemId}/preview?revision=${row.revision}` : null;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** The one visible ordering. Ties keep the engine's append order, so identity never depends on sort. */
export function visibleItems(collection: Collection | null, query: string, sort: BrowseSort, kind: KindFilter = 'every'): CollectionItem[] {
  if (!collection) return [];
  const needle = query.trim().toLowerCase();
  const inKind = (item: CollectionItem) => kind === 'every' || (kind === 'media' ? groupOf(item) !== null : groupOf(item) === kind);
  const rows = collection.items.map((item, index) => ({ item, index })).filter(({ item }) => inKind(item) && (!needle || item.name.toLowerCase().includes(needle)));
  if (sort === 'name') rows.sort((a, b) => collator.compare(a.item.name, b.item.name) || a.index - b.index);
  else if (sort === 'kind') rows.sort((a, b) => collator.compare(a.item.kind, b.item.kind) || collator.compare(a.item.name, b.item.name) || a.index - b.index);
  return rows.map(({ item }) => item);
}

export type ViewState = 'no-folder' | 'searching' | 'empty' | 'no-matches' | 'stopped' | 'failed' | 'disconnected' | 'unavailable' | 'populated';

/** The distinct states the surface distinguishes; each has its own copy and recovery. */
export function viewState(collection: Collection | null, visibleCount: number): ViewState {
  if (!collection) return 'no-folder';
  if (collection.disconnected) return 'disconnected';
  if (collection.root === 'unavailable' && !collection.items.length) return 'unavailable';
  if (collection.failure || collection.discovery === 'failed') return 'failed';
  if (collection.items.length && !visibleCount) return 'no-matches';
  if (collection.items.length) return 'populated';
  if (collection.discovery === 'running' || collection.discovery === 'stopping') return 'searching';
  if (collection.discovery === 'stopped') return 'stopped';
  return collection.inventoryComplete ? 'empty' : 'stopped';
}

export const fileSize = (bytes: number | null): string => bytes === null ? 'Size not reported'
  : bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : bytes >= 1e3 ? `${Math.round(bytes / 1e3)} KB` : `${bytes} bytes`;

/** Rows held, said truthfully: an exact total only when every page of a finished inventory is held. A finished
 *  scan with pages still to load gives its final total and how many are loaded; the filter covers loaded rows only. */
export const countLabel = (collection: Collection, visible: number, query: string): string => {
  const held = collection.items.length;
  const filtered = !!query.trim();
  if (collection.retrieved) return filtered ? `${visible} of ${held} items` : `${held} items`;
  if (collection.inventoryComplete) return filtered ? `${visible} of ${held} loaded (${collection.foundCount} found)` : `${held} of ${collection.foundCount} loaded`;
  return filtered ? `${visible} of ${held} found so far` : `${held} found so far`;
};

/** Bytes said truthfully: the engine's authoritative total (refreshed from its state) beside what is loaded. */
export const bytesLabel = (collection: Collection): string => {
  if (collection.retrieved) return fileSize(Math.max(collection.foundBytes, collection.listedBytes));
  if (collection.inventoryComplete) return `${fileSize(collection.listedBytes)} loaded of ${fileSize(collection.foundBytes)}`;
  return `${fileSize(Math.max(collection.foundBytes, collection.listedBytes))} found so far`;
};

export const selectedItem = (collection: Collection | null, id: string | null): CollectionItem | null =>
  (id && collection?.items.find(item => item.id === id)) || null;

/** Every selected item the collection holds, in selection order; the aggregate inspector's scope. */
export function selectedItems(collection: Collection | null, ids: readonly string[]): CollectionItem[] {
  if (!collection || !ids.length) return [];
  const byId = new Map(collection.items.map(item => [item.id, item]));
  return ids.map(id => byId.get(id)).filter((item): item is CollectionItem => !!item);
}

/** A selection that a filter hides stays selected and is named, never swapped for another item. */
export const selectionOutsideFilter = (visible: CollectionItem[], id: string | null): boolean => !!id && !visible.some(item => item.id === id);

/** How many selected ids the current filter hides. */
export const hiddenSelected = (visible: CollectionItem[], ids: readonly string[]): number => {
  if (!ids.length) return 0;
  const shown = new Set(visible.map(item => item.id));
  return ids.filter(id => !shown.has(id)).length;
};

/** Identifies the filter and sort a gallery position was taken under. */
export const queryRevision = (state: Pick<BrowseState, 'activeKey' | 'query' | 'sort'> & { kind?: KindFilter }): string => `${state.activeKey ?? ''}\u0000${state.query.trim().toLowerCase()}\u0000${state.sort}${state.kind && state.kind !== 'every' ? `\u0000${state.kind}` : ''}`;

export type FolderPhase = 'looking' | 'stopped' | 'done' | 'empty';
/** What the Folder screen says about the folder: the number of openable items held (pictures, recordings and documents),
 *  and whether the folder is still being read, was stopped or left incomplete, is fully read, or holds nothing openable.
 *  The filter counts and the title count come from the same rows, so they cannot disagree. */
export function folderSummary(collection: Collection) {
  const counts = kindCounts(collection);
  const reading = collection.discovery === 'running' || collection.discovery === 'stopping' || (collection.inventoryComplete && !collection.retrieved);
  const phase: FolderPhase = reading ? 'looking' : collection.retrieved ? (counts.media ? 'done' : 'empty') : 'stopped';
  /** Files that are not pictures, recordings or documents: those held as rows, and those the engine passed over. */
  const skipped = counts.other + collection.skipped;
  return { counts, phase, skipped };
}
