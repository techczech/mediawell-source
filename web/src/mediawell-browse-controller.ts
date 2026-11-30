import { useSelectedTask } from './mediawell-task-panel';
import { useRegistration } from './mediawell-registration';
import { useWorkspaces } from './mediawell-workspaces';
// One controller for the folder gallery and the imported-library adapter. Folder discovery
// is pulled page by page (bounded, in append order) while the engine keeps walking; stop and
// resume go to the engine and report its actual state. A native-dialog cancel changes nothing.
//
// Ordering: every request to the engine takes a sequence number when it starts. A newer answer
// about a folder's access (revoked, unreachable, failed) wins over any older reply, whatever
// order the replies arrive in, and aborts the older requests. Grants opened by this window are
// owned by it: they are closed when the window's page goes away.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { browseReducer, groupCollection, hiddenSelected, initialBrowseState, queryRevision, selectedItem, selectedItems, selectionOutsideFilter, viewState, visibleItems, CATALOGUE_KEY,
  type BrowseAction, type BrowseMode, type BrowseState, type BrowseSort, type GalleryPosition, type InspectorView, type KindFilter } from './mediawell-browse-state';
import { browseApi, catalogueItems, isCancelled, isDisconnected, BrowseRequestError } from './mediawell-browse-api';
import type { BrowseLocationState, BrowsePage } from './mediawell-browse-types';
import { refOf, useSourceText } from './mediawell-browse-text';
import type { Recording } from './session-types';

const PAGE = 100;
const POLL_MS = 250;
/** How often the open folder's access is rechecked; also checked whenever it is activated. */
export const STATE_CHECK_MS = 8000;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The fixed refusal text from main, without Electron's "Error invoking remote method" wrapper. */
export function refusalText(error: unknown): string {
  const text = error instanceof Error ? error.message : '';
  const fixed = text.split('BrowseRefused: ').pop();
  return fixed && fixed !== text && fixed.length <= 300 ? fixed : 'The folder could not be opened. Choose an existing folder and try again.';
}

/** Per-folder request ordering. `flagSeq`: the newest applied answer about discovery and access.
 *  `deadSeq`: the newest applied failure; pages that started before it are dropped whole. */
type Authority = { seq: number; flagSeq: number; deadSeq: number; rootSeq: number; ops: Map<number, AbortController> };

export function useBrowse(recordings: Recording[]) {
  const [state, dispatch] = useReducer(browseReducer, initialBrowseState);
  const [openError, setOpenError] = useState('');
  const [opening, setOpening] = useState(false);
  /** The gallery's current scroll anchor, written by the grid as it scrolls; read when Picture and strip opens. */
  const galleryAt = useRef<Omit<GalleryPosition, 'queryRevision'>>({ anchorId: null, offset: 0 });
  const registration = useRegistration();
  const task = useSelectedTask();
  const workspaces = useWorkspaces(state, dispatch, galleryAt);
  const stateRef = useRef(state);
  stateRef.current = state;
  const runs = useRef(new Map<string, number>());
  const authorities = useRef(new Map<string, Authority>());
  /** Grants this window opened and still holds; closed when the window's page goes away. */
  const owned = useRef(new Set<string>());
  const alive = useRef(true);
  const bridge = typeof window === 'undefined' ? undefined : window.archiveDesktop?.browse;

  const authority = (key: string): Authority => {
    let held = authorities.current.get(key);
    if (!held) { held = { seq: 0, flagSeq: 0, deadSeq: 0, rootSeq: 0, ops: new Map() }; authorities.current.set(key, held); }
    return held;
  };
  const begin = (key: string) => {
    const held = authority(key);
    const seq = ++held.seq;
    const controller = new AbortController();
    held.ops.set(seq, controller);
    return { seq, signal: controller.signal, abort: () => controller.abort(), finish: () => { held.ops.delete(seq); } };
  };
  const abortAll = (key: string, below = Infinity) => { for (const [seq, controller] of authority(key).ops) if (seq < below) controller.abort(); };
  /** A failure verdict applies unless a newer answer was already applied; it aborts every older request. */
  const verdict = (key: string, seq: number, action: BrowseAction): boolean => {
    const held = authority(key);
    if (seq < held.flagSeq || !stateRef.current.collections[key]) return false;
    held.deadSeq = held.flagSeq = seq;
    abortAll(key, seq);
    runs.current.delete(key);
    dispatch(action);
    return true;
  };
  const applyState = (key: string, seq: number, action: BrowseAction): boolean => {
    const held = authority(key);
    if (seq < held.flagSeq || seq < held.deadSeq) return false;
    held.flagSeq = seq;
    dispatch(action);
    return true;
  };
  const applyPage = (key: string, seq: number, page: BrowsePage): boolean => {
    const held = authority(key);
    if (seq < held.deadSeq) return false;
    const keepFlags = seq < held.flagSeq;
    if (!keepFlags) held.flagSeq = seq;
    dispatch({ type: 'page', page, keepFlags });
    return true;
  };
  const failure = (key: string, seq: number, error: unknown, fallback: string) =>
    verdict(key, seq, isDisconnected(error) ? { type: 'disconnected', key } : { type: 'failed', key, message: error instanceof Error ? error.message : fallback });

  const closeOwned = useCallback(() => {
    for (const id of [...owned.current]) { owned.current.delete(id); void Promise.resolve(bridge?.close(id)).catch(() => { /* the engine revokes on restart */ }); }
  }, [bridge]);

  // The window's page owns what it opened: leaving it (unmount, reload, close) cancels outstanding
  // requests and closes the grants. Main also releases them when the page navigates or dies.
  useEffect(() => {
    alive.current = true;
    const live = runs.current, held = authorities.current;
    window.addEventListener('pagehide', closeOwned);
    return () => {
      window.removeEventListener('pagehide', closeOwned);
      alive.current = false;
      live.clear();
      for (const key of held.keys()) abortAll(key);
      closeOwned();
    };
  }, [closeOwned]); // eslint-disable-line react-hooks/exhaustive-deps

  // The imported library, through the same collection interface; nothing is added or started.
  useEffect(() => { dispatch({ type: 'catalogue', items: catalogueItems(recordings) }); }, [recordings]);

  /** Re-reads the engine's discovery state (found counts and bytes) as an ordered answer. */
  const refresh = useCallback(async (key: string) => {
    const op = begin(key);
    try {
      const location = await browseApi.state(key, op.signal);
      op.finish();
      if (alive.current) applyState(key, op.seq, { type: 'location', location });
    } catch (error) {
      op.finish();
      if (alive.current && !isCancelled(error)) failure(key, op.seq, error, 'MultiWell could not reach this folder.');
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const pump = useCallback(async (key: string) => {
    const run = (runs.current.get(key) ?? 0) + 1;
    runs.current.set(key, run);
    const current = () => alive.current && runs.current.get(key) === run;
    let cursor = stateRef.current.collections[key]?.cursor ?? null;
    while (current()) {
      const op = begin(key);
      let page: BrowsePage;
      try {
        page = await browseApi.page(key, cursor, PAGE, op.signal);
        op.finish();
      } catch (error) {
        op.finish();
        if (!current() || isCancelled(error)) return;
        failure(key, op.seq, error, 'MultiWell could not list this folder.');
        return;
      }
      if (!current() || !applyPage(key, op.seq, page)) return;
      cursor = page.cursor;
      // The engine ends a finished inventory with a null cursor: nothing is left to ask for, and
      // asking for the first page again would repeat the whole collection for as long as it is open.
      if (page.cursor === null && page.discovery === 'complete') { void refresh(key); return; }
      if (!page.items.length) {
        if (page.discovery === 'complete' || page.discovery === 'stopped' || page.discovery === 'failed') { void refresh(key); return; }
        await wait(POLL_MS);
      }
    }
  }, [refresh]); // eslint-disable-line react-hooks/exhaustive-deps

  const openFolder = useCallback(async () => {
    if (!bridge || opening) return;
    setOpening(true);
    setOpenError('');
    try {
      const result = await bridge.openFolder();
      if (!result.opened) return; // cancelled: the prior collection is unchanged
      if (!alive.current) { void Promise.resolve(bridge.close(result.location.locationId)).catch(() => {}); return; } // the page that asked is gone
      owned.current.add(result.location.locationId);
      dispatch({ type: 'opened', location: result.location });
      void pump(result.location.locationId);
    } catch (error) {
      if (alive.current) setOpenError(refusalText(error));
    } finally {
      if (alive.current) setOpening(false);
    }
  }, [bridge, opening, pump]);

  /** A vault's folders, already granted by the vault authority, shown as one collection named `title`. The vault
   *  authority owns these grants (it closes them with the vault), so they are not added to `owned`. */
  const openGroup = useCallback((key: string, title: string, locations: BrowseLocationState[]) => {
    for (const location of locations) { dispatch({ type: 'opened', location }); void pump(location.locationId); }
    dispatch({ type: 'group', key, title, keys: locations.map(location => location.locationId) });
  }, [pump]);
  /** Leaves the vault: its folders go from the window; the vault authority still holds their access. */
  const leaveGroup = useCallback(() => {
    const keys = stateRef.current.group?.keys ?? [];
    for (const key of keys) { runs.current.delete(key); abortAll(key); authorities.current.delete(key); }
    dispatch({ type: 'leave' });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const control = useCallback(async (verb: 'stop' | 'resume') => {
    const key = stateRef.current.activeKey;
    const collection = key ? stateRef.current.collections[key] : null;
    if (!collection?.locationId) return;
    const op = begin(collection.key);
    try {
      const location = await browseApi[verb](collection.locationId, op.signal);
      op.finish();
      if (!alive.current) return;
      if (applyState(collection.key, op.seq, { type: 'location', location }) && verb === 'resume') void pump(collection.key);
    } catch (error) {
      op.finish();
      if (!alive.current || isCancelled(error)) return;
      failure(collection.key, op.seq, error, 'MultiWell could not change discovery.');
    }
  }, [pump]); // eslint-disable-line react-hooks/exhaustive-deps

  const retry = useCallback(() => {
    const key = stateRef.current.activeKey;
    if (key && stateRef.current.collections[key] && key !== CATALOGUE_KEY) void pump(key);
  }, [pump]);

  const closeFolder = useCallback(async (key: string) => {
    if (key === CATALOGUE_KEY) return;
    if (key.startsWith('saved:')) {
      try { await workspaces.closeSaved(key); } catch { /* engine restart already invalidated the grant */ }
      dispatch({ type: 'close', key });
      return;
    }
    runs.current.delete(key);
    abortAll(key);
    authorities.current.delete(key);
    owned.current.delete(key);
    dispatch({ type: 'close', key });
    try { await bridge?.close(key); } catch { /* the engine revokes on restart; the window already forgot it */ }
  }, [bridge]); // eslint-disable-line react-hooks/exhaustive-deps

  // A folder whose grant the engine no longer holds (restart, switched library) is reported as
  // disconnected, with what was found kept; a folder that was renamed, replaced or unmounted is
  // reported from the engine's checked answer about the folder itself, never from discovery
  // metadata, which outlives it.
  const check = useCallback(async (key: string) => {
    const stateOp = begin(key), rootOp = begin(key);
    let stateRefused = false;
    const applyRoot = (root: 'unknown' | 'available' | 'unavailable') => {
      const record = authority(key);
      if (!alive.current || stateRefused || rootOp.seq <= record.rootSeq || rootOp.seq < record.deadSeq || !stateRef.current.collections[key]) return false;
      record.rootSeq = rootOp.seq;
      dispatch({ type: 'root', key, root });
      return true;
    };
    // Apply each settlement immediately: a blocked filesystem check must not hold a known
    // revocation hostage, nor may discovery metadata stand in for checked availability.
    const located = browseApi.state(key, stateOp.signal).then(location => {
      if (!alive.current) return;
      const held = stateRef.current.collections[key];
      const recovering = !!held && (held.disconnected || !!held.failure);
      if (applyState(key, stateOp.seq, { type: 'location', location }) && recovering && !held?.retrieved) void pump(key);
    }).catch(error => {
      if (!alive.current || isCancelled(error)) return;
      if (failure(key, stateOp.seq, error, 'MultiWell could not reach this folder.') && isDisconnected(error)) {
        stateRefused = true;
        rootOp.abort();
      }
    }).finally(stateOp.finish);
    const rooted = browseApi.availability(key, rootOp.signal).then(result => {
      applyRoot(result.root);
    }).catch(error => {
      if (!alive.current || isCancelled(error)) return;
      if (!applyRoot('unknown')) return;
      // Missing/revoked references are definitive. Transport/server failure withdraws
      // certainty without inventing a verdict about the folder itself.
      if (error instanceof BrowseRequestError && (error.status === 404 || error.status === 409)) {
        failure(key, rootOp.seq, error, 'MultiWell could not reach this folder.');
      }
    }).finally(rootOp.finish);
    await Promise.all([located, rooted]);
  }, [pump]); // eslint-disable-line react-hooks/exhaustive-deps

  const inGroup = !!state.group && state.activeKey === state.group.key;
  /** The folders whose access is rechecked: the open one, or every folder of the open vault. */
  const watched = (key: string | null, group: BrowseState['group']): string[] => group && key === group.key ? group.keys
    : key && key !== CATALOGUE_KEY && !key.startsWith('saved:') ? [key] : [];
  const watchedKeys = watched(state.activeKey, state.group).join(' ');
  useEffect(() => {
    const keys = watchedKeys ? watchedKeys.split(' ') : [];
    if (!keys.length) return;
    const all = () => keys.forEach(key => void check(key));
    all();
    const timer = setInterval(all, STATE_CHECK_MS);
    return () => clearInterval(timer);
  }, [watchedKeys, check]);

  const recheck = useCallback(() => { const { activeKey, group } = stateRef.current; watched(activeKey, group).forEach(key => void check(key)); }, [check]); // eslint-disable-line react-hooks/exhaustive-deps

  const active = useMemo(() => inGroup ? groupCollection(state.group!, state.collections) : state.activeKey ? state.collections[state.activeKey] ?? null : null,
    [inGroup, state.group, state.collections, state.activeKey]);
  const visible = useMemo(() => visibleItems(active, state.query, state.sort, state.kind), [active, state.query, state.sort, state.kind]);
  /** The one visible ordering, as ids: the gallery, the strip, ranges and Previous/Next all use it. */
  const order = useMemo(() => visible.map(item => item.id), [visible]);
  const selected = selectedItem(active, state.activeId);
  const selection = useMemo(() => selectedItems(active, state.selectedIds), [active, state.selectedIds]);
  const position = (): GalleryPosition => ({ ...galleryAt.current, queryRevision: queryRevision(state) });

  const move = useCallback((delta: number) => dispatch({ type: 'step', delta, order }), [order]);
  // Text and its link belong to one source: with several selected, the aggregate names the group instead.
  const single = selection.length === 1 ? selected : null;
  // The Photo screen (picture-strip mode) reads the text too, to say whether the app has read any.
  const text = useSourceText(single, (state.inspector === 'text' || state.mode !== 'gallery') && !!single);
  const [linking, setLinking] = useState(false);
  const [linkError, setLinkError] = useState('');
  const linkable = !!single && single.source === 'folder' && single.kind !== 'text' && single.kind !== 'unsupported';
  const unlinkText = async () => {
    const ref = single && refOf(single);
    if (!ref) return;
    setLinkError('');
    try { await browseApi.unlink(ref); } catch (error) { setLinkError(error instanceof Error ? error.message : 'The link could not be removed.'); }
    text.refresh();
  };
  const setMode = (mode: BrowseMode) => dispatch({ type: 'mode', mode, ...(mode !== 'gallery' && state.mode === 'gallery' ? { position: position() } : {}) });
  /** Where a search result or a transcript line asked the Recording screen to start: seconds, and a counter so asking again re-seeks. */
  const [moment, setMoment] = useState<{ id: string; at: number; token: number } | null>(null);
  /** Where a search result asked the Document screen to open, with a counter so asking again turns to it again. */
  const [leaf, setLeaf] = useState<{ id: string; page: number; token: number; figure?: number } | null>(null);

  return {
    task, registration, workspaces, state, dispatch, active, visible, order, selected, selection, view: viewState(active, visible.length), canOpen: !!bridge, opening, openError,
    dismissOpenError: () => setOpenError(''),
    outside: selectionOutsideFilter(visible, state.activeId) && !!selected,
    hidden: hiddenSelected(visible, state.selectedIds),
    /** The inspector column shows only while something is selected and the person has not hidden it. */
    inspectorShown: selection.length > 0 && state.inspector !== 'closed',
    inspector: state.inspector,
    setInspector: (inspector: InspectorView) => dispatch({ type: 'inspector', inspector }),
    toggleInspector: () => dispatch({ type: 'inspector', inspector: state.inspector === 'closed' || !selection.length ? 'details' : 'closed' }),
    openGroup, leaveGroup, group: state.group, focusGroup: (key: string | null) => dispatch({ type: 'focus', key }),
    openFolder, closeFolder, stop: () => control('stop'), resume: () => control('resume'), retry, recheck, move,
    select: (id: string | null, reveal = false) => dispatch({ type: 'select', id, reveal }),
    toggle: (id: string) => dispatch({ type: 'toggle', id }),
    extend: (id: string) => dispatch({ type: 'extend', id, order }),
    clearSelection: () => dispatch({ type: 'select', id: null }),
    /** Double-click, Enter or View picture: this item, in Picture and strip. */
    openPicture: (id: string) => dispatch({ type: 'open', id, position: state.mode === 'gallery' ? position() : undefined }),
    /** A recording, optionally at a moment (seconds): the Recording screen, plays through the checked read-only path. */
    openRecording: (id: string, at?: number) => {
      setMoment(at === undefined ? null : current => ({ id, at, token: (current?.token ?? 0) + 1 }));
      dispatch({ type: 'open', id, mode: 'recording', position: state.mode === 'gallery' ? position() : undefined });
    },
    moment,
    /** A PDF, optionally at a page: the Document screen, reading through the checked read-only path. */
    openDocument: (id: string, page?: number, figure?: number) => {
      setLeaf(page === undefined ? null : current => ({ id, page, figure, token: (current?.token ?? 0) + 1 }));
      dispatch({ type: 'open', id, mode: 'document', position: state.mode === 'gallery' ? position() : undefined });
    },
    leaf,
    mode: state.mode, setMode,
    text, linkable, linking, linkError, openLink: () => { if (linkable) { setLinkError(''); setLinking(true); } }, closeLink: () => setLinking(false), unlinkText,
    galleryAt, galleryPosition: state.galleryPosition, queryRevision: queryRevision(state),
    setQuery: (query: string) => dispatch({ type: 'query', query }),
    kind: state.kind, setKind: (kind: KindFilter) => dispatch({ type: 'kind', kind }),
    setSort: (sort: BrowseSort) => dispatch({ type: 'sort', sort }), activate: (key: string) => dispatch({ type: 'activate', key }),
  };
}
export type BrowseController = ReturnType<typeof useBrowse>;
