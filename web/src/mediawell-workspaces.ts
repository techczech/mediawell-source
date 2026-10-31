// Explicit workspace operations. Saved rows never grant access to originals.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { browseApi } from './mediawell-browse-api';
import { folderItem, type BrowseAction, type BrowseState, type Collection, type GalleryPosition } from './mediawell-browse-state';
import type { BrowseItem, BrowseItemRef, SavedWorkspace, WorkspacePage, WorkspaceView } from './mediawell-browse-types';

const ref = (row: { locationId: string | null; id: string; revision: string | null }): BrowseItemRef => {
  if (!row.locationId || !row.revision) throw Error('This source has no folder reference.');
  return { locationId: row.locationId, itemId: row.id, revision: row.revision };
};
const keyOf = (r: BrowseItemRef) => `${r.locationId}:${r.itemId}:${r.revision}`;
export function useWorkspaces(state: BrowseState, dispatch: (action: BrowseAction) => void, galleryAt: { current: Omit<GalleryPosition, 'queryRevision'> }) {
  const [nextSavedOffset, setNextSavedOffset] = useState<number | null>(null);
  const [saved, setSaved] = useState<SavedWorkspace[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const checks = useRef(new Map<string, number>());
  const mounted = useRef(true);
  const pendingGrants = useRef(new Map<string, () => Promise<void>>());
  const releasePending = () => { for (const release of [...pendingGrants.current.values()]) void release(); };
  const bindings = useRef(new Map<string, string>());
  const historical = useRef(new Map<string, BrowseItemRef>());
  const recoveredGrants = useRef(new Map<string, string>());
  const latest = useRef(state); latest.current = state;
  const context = state.contextRevision;
  useLayoutEffect(() => {
    ++generation.current; releasePending(); setBusy(false); setMessage('');
  }, [context]);
  const recheck = async () => {
    for (const [id, location] of recoveredGrants.current) {
      const sequence = (checks.current.get(id) ?? 0) + 1;
      checks.current.set(id, sequence);
      const revision = latest.current.contextRevision;
      const collectionAtStart = latest.current.collections[`saved:${id}`];
      try { if ((await browseApi.availability(location)).root === 'available') continue; } catch { /* no current original-read authority */ }
      if (!mounted.current || checks.current.get(id) !== sequence || recoveredGrants.current.get(id) !== location
        || latest.current.contextRevision !== revision || latest.current.collections[`saved:${id}`] !== collectionAtStart) continue;
      const collection = latest.current.collections[`saved:${id}`];
      if (!collection) continue;
      const previews = Object.fromEntries(collection.items.map(row => {
        const original = historical.current.get(keyOf(ref(row))) ?? ref(row);
        return [row.id, row.kind === 'image' ? `/api/browse/workspaces/${id}/previews/${original.itemId}` : null];
      }));
      dispatch({ type: 'workspace-offline', key: collection.key, previews });
    }
  };
  useEffect(() => { const timer = setInterval(() => void recheck(), 8000); return () => clearInterval(timer); }, []);
  const refresh = async () => {
    const page = await browseApi.workspaces(0);
    if (mounted.current) { setSaved(page.workspaces); setNextSavedOffset(page.nextOffset); }
  };
  useEffect(() => {
    mounted.current = true;
    const revision = latest.current.contextRevision, token = generation.current;
    void refresh().catch(error => { if (mounted.current && latest.current.contextRevision === revision && generation.current === token) setMessage(String(error.message)); });
    return () => {
      mounted.current = false; ++generation.current; releasePending();
      for (const location of recoveredGrants.current.values()) void window.archiveDesktop?.browse?.close(location).catch(() => {});
      recoveredGrants.current.clear();
    };
  }, []);
  const view = (s: BrowseState): WorkspaceView => {
    const c = s.activeKey ? s.collections[s.activeKey] : null;
    const selected = s.selectedIds.map(id => c?.items.find(row => row.id === id)).filter((row): row is NonNullable<typeof row> => !!row);
    if (selected.length > 512) throw Error('Save at most 512 selected items.');
    return { layout: s.mode === 'picture-strip' ? 'picture' : 'grid', filter: s.query, sort: s.sort, inspector: s.inspector, scrollOffset: Math.round(s.galleryPosition?.offset ?? 0), active: c?.items.find(row => row.id === s.activeId) ? ref(c.items.find(row => row.id === s.activeId)!) : null, selection: selected.map(ref), anchor: c?.items.find(row => row.id === s.anchorId) ? ref(c.items.find(row => row.id === s.anchorId)!) : null };
  };
  type Operation = { current: () => boolean; say: (text: string) => void; revision: number };
  /** A silent run is the app's own bookkeeping: it shows no progress and no success message (a failure still speaks),
   *  and it never cancels, releases or clears what an explicit operation is doing. */
  const run = async (work: (op: Operation) => Promise<void>, silent = false) => {
    const token = silent ? generation.current : ++generation.current, revision = latest.current.contextRevision;
    const current = () => mounted.current && generation.current === token && latest.current.contextRevision === revision;
    const say = (text: string, failure = false) => { if (current() && (!silent || failure)) setMessage(text); };
    if (!silent) { releasePending(); setBusy(true); setMessage(''); }
    try { await work({ current, say: text => say(text), revision }); }
    catch (error) { say('Workspace operation failed. Completed saved pages and previews are retained; retry explicitly. ' + (error instanceof Error ? error.message : ''), true); }
    finally { if (!silent && current()) setBusy(false); }
  };
  const remember = (options?: { silent?: boolean }) => run(async (op) => {
    const s = latest.current, c = s.activeKey ? s.collections[s.activeKey] : null;
    if (!c?.locationId || c.disconnected) throw Error('Reconnect the folder before remembering it.');
    const wanted = view(s);
    const scrollAnchor = c.items.find(row => row.id === galleryAt.current.anchorId);
    wanted.scrollAnchor = scrollAnchor ? ref(scrollAnchor) : null;
    wanted.scrollOffset = Math.max(0, Math.round(galleryAt.current.offset));
    let id = bindings.current.get(c.key);
    let result;
    do {
      result = await browseApi.remember(c.locationId, { ...wanted, selection: [], anchor: null, active: null, scrollAnchor: null }, id);
      id = result.workspaceId; bindings.current.set(c.key, id);
      op.say(result.inventoryNextOffset === null ? 'Inventory saved. Saving view…' : `${result.inventoryNextOffset} references saved. Saving remaining known rows…`);
      if (!op.current()) { op.say('Saving stopped. The saved inventory is partial; choose Remember workspace to continue.'); await refresh(); return; }
    } while (result.inventoryNextOffset !== null);
    await browseApi.saveView(id, wanted);
    op.say(c.inventoryComplete ? 'Workspace remembered. Originals remain in place.' : 'Known rows remembered. Discovery is incomplete.');
    await refresh();
  }, options?.silent);
  const read = async (id: string, op: Operation) => {
    let offset: number | null = 0, first: WorkspacePage | null = null;
    const items: BrowseItem[] = [];
    do {
      const page: WorkspacePage = await browseApi.workspace(id, offset, first?.generation);
      first ??= page; items.push(...page.items); offset = page.nextOffset;
      if (!op.current()) throw Error('Loading cancelled. Previous collection retained.');
      op.say(`${items.length} saved rows loaded…`);
    } while (offset !== null);
    return { record: first!, items };
  };
  const publish = (op: Operation, record: WorkspacePage, rows: BrowseItem[], map = new Map<string, BrowseItemRef>()) => {
    if (!op.current()) return;
    const id = `saved:${record.workspaceId}`;
    const historicalRows = new Map(rows.map(row => [keyOf(row), row]));
    map.forEach((fresh, savedKey) => { const old = historicalRows.get(savedKey); if (old) historical.current.set(keyOf(fresh), { locationId: old.locationId, itemId: old.itemId, revision: old.revision }); });
    const items = rows.map(row => {
      const fresh = map.get(keyOf(row));
      return folderItem(fresh ? { ...row, ...fresh, availability: 'available', catalogueId: null } : row,
        fresh ? `/api/browse/items/${fresh.locationId}/${fresh.itemId}/preview?revision=${fresh.revision}` : row.kind === 'image' ? `/api/browse/workspaces/${record.workspaceId}/previews/${row.itemId}` : null);
    });
    const mapped = (r: BrowseItemRef) => map.get(keyOf(r))?.itemId ?? r.itemId;
    const collection: Collection = { key: id, source: 'folder', title: record.root.name, path: 'Saved references · originals require reconnect', locationId: null, engineEpoch: null,
      items, cursor: null, discovery: record.root.discovery, inventoryComplete: record.root.inventoryComplete, retrieved: record.root.inventoryComplete,
      foundCount: record.root.foundCount, foundBytes: 0, listedBytes: items.reduce((n,r) => n+(r.sizeBytes??0),0), skipped: 0, limitReached: false,
      disconnected: false, root: 'unknown', failure: null };
    dispatch({ type: 'workspace', contextRevision: op.revision, collection, view: { query: record.view.filter, anchorId: record.view.anchor ? mapped(record.view.anchor) : null, selectedIds: record.view.selection.map(mapped), activeId: record.view.active ? mapped(record.view.active) : record.view.anchor ? mapped(record.view.anchor) : record.view.selection[0] ? mapped(record.view.selection[0]) : null, mode: record.view.layout === 'picture' ? 'picture-strip' : 'gallery', sort: ['folder','name','kind'].includes(record.view.sort) ? record.view.sort as 'folder' | 'name' | 'kind' : 'name', inspector: record.view.inspector ?? 'details', galleryPosition: (record.view.scrollAnchor ?? record.view.anchor) ? { anchorId: mapped((record.view.scrollAnchor ?? record.view.anchor)!), offset: record.view.scrollOffset ?? 0, queryRevision: `${id}\u0000${record.view.filter.trim().toLowerCase()}\u0000${record.view.sort}` } : null } });
    op.say(map.size ? `${map.size} saved sources verified. Unmapped sources remain offline; cross-folder text needs a separate fresh grant.` : 'Saved references loaded offline. Any available image is a cached preview, not an original.');
  };
  return { saved, busy, message, remember, nextSavedOffset, recheck,
    moreSaved: () => run(async (op) => {
      if (nextSavedOffset === null) return;
      const page = await browseApi.workspaces(nextSavedOffset);
      if (mounted.current) { setSaved(rows => [...rows, ...page.workspaces]); setNextSavedOffset(page.nextOffset); }
    }),
    closeSaved: async (key: string) => {
      const id = key.slice(6), location = recoveredGrants.current.get(id);
      ++generation.current; releasePending(); setBusy(false); setMessage('');
      recoveredGrants.current.delete(id);
      if (location) await window.archiveDesktop?.browse?.close(location);
    },
    cancel: () => { ++generation.current; releasePending(); setBusy(false); setMessage('Workspace operation cancelled. Completed saved pages and previews are retained.'); },
    preparePreviews: () => run(async (op) => {
      const s = latest.current, c = s.activeKey ? s.collections[s.activeKey] : null;
      const id = c && bindings.current.get(c.key);
      if (!c?.locationId || !id) throw Error('Remember this open folder before saving selected previews.');
      const selected = c.items.filter(row => s.selectedIds.includes(row.id) && row.kind === 'image');
      if (!selected.length || selected.length > 512) throw Error('Select between 1 and 512 saved images.');
      for (const row of selected) {
        const response = await fetch(`/api/browse/workspaces/${id}/previews/${row.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locationId: c.locationId }) });
        if (!response.ok) throw Error('A saved preview could not be prepared. Completed previews are retained; retry explicitly.');
        await response.body?.cancel();
        if (!op.current()) throw Error('Preview preparation cancelled. Completed previews are retained.');
      }
      op.say(`${selected.length} selected previews saved. Originals remain in place.`);
    }),
    saveView: () => run(async (op) => {
      const s = latest.current, id = s.activeKey?.startsWith('saved:') ? s.activeKey.slice(6) : s.activeKey ? bindings.current.get(s.activeKey) : null;
      if (!id) throw Error('Remember this workspace first.');
      const wanted = view(s);
      const original = (r: BrowseItemRef | null | undefined) => r ? historical.current.get(keyOf(r)) ?? r : null;
      wanted.selection = wanted.selection.map(r => original(r)!);
      wanted.active = original(wanted.active);
      const anchor = s.activeKey ? s.collections[s.activeKey]?.items.find(r => r.id === galleryAt.current.anchorId) : null;
      wanted.anchor = original(wanted.anchor);
      wanted.scrollAnchor = anchor ? original(ref(anchor)) : null;
      wanted.scrollOffset = Math.max(0, Math.round(galleryAt.current.offset));
      await browseApi.saveView(id, wanted);
      op.say('Workspace view saved. Inventory pages were retained.'); await refresh();
    }),
    load: (id: string) => run(async (op) => { const data = await read(id, op); publish(op, data.record, data.items); }),
    reconnect: (id: string) => run(async (op) => {
      const bridge = window.archiveDesktop?.browse;
      if (!bridge?.reconnect || !bridge.recoverPage) throw Error('Reconnect needs the desktop app.');
      const result = await bridge.reconnect(id);
      if (!result.opened) return;
      const location = result.location.locationId;
      let released = false;
      const release = async () => {
        if (released) return;
        released = true; pendingGrants.current.delete(location);
        await bridge.close(location).catch(() => {});
      };
      pendingGrants.current.set(location, release);
      try {
        if (!op.current()) throw Error('Reconnect cancelled. Previous collection retained.');
        // Demand pages until the fresh scan has settled before mapping historical sources.
        let cursor: string | null = null;
        for (;;) {
          const page = await browseApi.page(location, cursor, 250);
          if (!op.current()) throw Error('Reconnect cancelled. Previous collection retained.');
          cursor = page.cursor;
          if (cursor === null && page.discovery === 'complete') break;
          if (page.discovery === 'failed' || page.discovery === 'stopped') throw Error('Folder discovery did not complete. Retry reconnect.');
          if (!page.items.length) await new Promise(resolve => setTimeout(resolve, 250));
        }
        const data = await read(id, op), mapped = new Map<string, BrowseItemRef>();
        let offset: number | null = 0;
        do {
          const page = await bridge.recoverPage(id, location, offset);
          page.bindings.forEach(b => mapped.set(keyOf(b.saved), b.fresh)); offset = page.nextOffset;
          if (!op.current()) throw Error('Reconnect cancelled. Previous collection retained.');
        } while (offset !== null);
        publish(op, data.record, data.items, mapped);
        const previous = recoveredGrants.current.get(id);
        pendingGrants.current.delete(location);
        recoveredGrants.current.set(id, location);
        if (previous) await bridge.close(previous).catch(() => {});
      } catch (error) { await release(); throw error; }
    }),
  };
}
