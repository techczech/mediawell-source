// One controller for the folder gallery and the imported-library adapter. Folder discovery
// is pulled page by page (bounded, in append order) while the engine keeps walking; stop and
// resume go to the engine and report its actual state. A native-dialog cancel changes nothing.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { browseReducer, initialBrowseState, selectedItem, selectionOutsideFilter, viewState, visibleItems, CATALOGUE_KEY, type BrowseSort } from './mediawell-browse-state';
import { browseApi, catalogueItems, isDisconnected } from './mediawell-browse-api';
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

export function useBrowse(recordings: Recording[]) {
  const [state, dispatch] = useReducer(browseReducer, initialBrowseState);
  const [openError, setOpenError] = useState('');
  const [opening, setOpening] = useState(false);
  const [inspector, setInspector] = useState(true);
  const stateRef = useRef(state);
  stateRef.current = state;
  const runs = useRef(new Map<string, number>());
  const alive = useRef(true);
  const bridge = typeof window === 'undefined' ? undefined : window.archiveDesktop?.browse;

  useEffect(() => {
    alive.current = true;
    const live = runs.current;
    return () => { alive.current = false; live.clear(); };
  }, []);

  // The imported library, through the same collection interface; nothing is added or started.
  useEffect(() => { dispatch({ type: 'catalogue', items: catalogueItems(recordings) }); }, [recordings]);

  const pump = useCallback(async (key: string) => {
    const run = (runs.current.get(key) ?? 0) + 1;
    runs.current.set(key, run);
    const current = () => alive.current && runs.current.get(key) === run;
    let cursor = stateRef.current.collections[key]?.cursor ?? null;
    while (current()) {
      try {
        const page = await browseApi.page(key, cursor, PAGE);
        if (!current()) return;
        dispatch({ type: 'page', page });
        cursor = page.cursor;
        if (!page.items.length) {
          if (page.discovery === 'complete' || page.discovery === 'stopped' || page.discovery === 'failed') return;
          await wait(POLL_MS);
        }
      } catch (error) {
        if (!current()) return;
        if (isDisconnected(error)) dispatch({ type: 'disconnected', key });
        else dispatch({ type: 'failed', key, message: error instanceof Error ? error.message : 'MediaWell could not list this folder.' });
        return;
      }
    }
  }, []);

  const openFolder = useCallback(async () => {
    if (!bridge || opening) return;
    setOpening(true);
    setOpenError('');
    try {
      const result = await bridge.openFolder();
      if (!alive.current || !result.opened) return; // cancelled: the prior collection is unchanged
      dispatch({ type: 'opened', location: result.location });
      void pump(result.location.locationId);
    } catch (error) {
      if (alive.current) setOpenError(refusalText(error));
    } finally {
      if (alive.current) setOpening(false);
    }
  }, [bridge, opening, pump]);

  const control = useCallback(async (verb: 'stop' | 'resume') => {
    const key = stateRef.current.activeKey;
    const collection = key ? stateRef.current.collections[key] : null;
    if (!collection?.locationId) return;
    try {
      const location = await browseApi[verb](collection.locationId);
      if (!alive.current) return;
      dispatch({ type: 'location', location });
      if (verb === 'resume') void pump(collection.key);
    } catch (error) {
      if (!alive.current) return;
      if (isDisconnected(error)) dispatch({ type: 'disconnected', key: collection.key });
      else dispatch({ type: 'failed', key: collection.key, message: error instanceof Error ? error.message : 'MediaWell could not change discovery.' });
    }
  }, [pump]);

  const retry = useCallback(() => {
    const key = stateRef.current.activeKey;
    if (key && key !== CATALOGUE_KEY) void pump(key);
  }, [pump]);

  const closeFolder = useCallback(async (key: string) => {
    if (key === CATALOGUE_KEY) return;
    runs.current.delete(key);
    dispatch({ type: 'close', key });
    try { await bridge?.close(key); } catch { /* the engine revokes on restart; the window already forgot it */ }
  }, [bridge]);

  // A folder whose grant the engine no longer holds (restart, switched library) is reported as
  // disconnected, with what was found kept, rather than left looking like a live empty folder.
  const activeFolder = state.activeKey && state.activeKey !== CATALOGUE_KEY ? state.activeKey : null;
  useEffect(() => {
    if (!activeFolder) return;
    const check = async () => {
      try {
        const location = await browseApi.state(activeFolder);
        // Reachable again after a disconnect or an earlier failed check: take the engine's own state.
        const held = stateRef.current.collections[activeFolder];
        if (alive.current && held && (held.disconnected || held.failure)) dispatch({ type: 'location', location });
      } catch (error) {
        if (!alive.current) return;
        if (isDisconnected(error)) dispatch({ type: 'disconnected', key: activeFolder });
        else dispatch({ type: 'failed', key: activeFolder, message: error instanceof Error ? error.message : 'MediaWell could not reach this folder.' });
      }
    };
    void check();
    const timer = setInterval(() => void check(), STATE_CHECK_MS);
    return () => clearInterval(timer);
  }, [activeFolder]);

  const active = state.activeKey ? state.collections[state.activeKey] ?? null : null;
  const visible = useMemo(() => visibleItems(active, state.query, state.sort), [active, state.query, state.sort]);
  const selected = selectedItem(active, state.selectedId);

  const move = useCallback((delta: number) => {
    if (!visible.length) return;
    const at = visible.findIndex(item => item.id === state.selectedId);
    const next = at < 0 ? (delta > 0 ? 0 : visible.length - 1) : Math.min(visible.length - 1, Math.max(0, at + delta));
    dispatch({ type: 'select', id: visible[next].id });
  }, [visible, state.selectedId]);

  return {
    state, dispatch, active, visible, selected, view: viewState(active, visible.length), canOpen: !!bridge, opening, openError,
    outside: selectionOutsideFilter(visible, state.selectedId) && !!selected,
    inspector, setInspector, openFolder, closeFolder, stop: () => control('stop'), resume: () => control('resume'), retry, move,
    select: (id: string | null) => dispatch({ type: 'select', id }), setQuery: (query: string) => dispatch({ type: 'query', query }),
    setSort: (sort: BrowseSort) => dispatch({ type: 'sort', sort }), activate: (key: string) => dispatch({ type: 'activate', key }),
  };
}
export type BrowseController = ReturnType<typeof useBrowse>;
