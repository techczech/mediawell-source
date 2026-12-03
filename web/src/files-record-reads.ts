// What Files reads of records (contracts: files): one item's record (`tasks.itemRecord`) and tile captions
// (`tasks.recordStates`), through a vault id and the item's vault path. Main sends the read with the vault's stored
// folders, so a record of an original whose folder is away stays readable. Kept apart from the inspector so the
// hooks can be run with plain fakes (desktop/tests/mediawell-files-record.test.cjs).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CollectionItem } from './mediawell-browse-state';
import { taskBridge, type ItemRecord, type RecordState } from './tasks-api';
import { plural, vaultPath, vaultRefusal } from './vault-api';

type View = Parameters<typeof vaultPath>[0];
const BATCH = 120;

/** A record field as a person says it: `scanned-text` is scanned text. */
export const fieldWords = (field: string) => field === 'read_text' ? 'recognised text' : field.replace(/[-_]+/g, ' ');
const joined = (values: string[]) => values.length > 1 ? `${values.slice(0, -1).join(', ')} and ${values.at(-1)}` : values[0] ?? '';
export const waitingWords = (count: number) => `${plural(count, 'result')} waiting for review`;

/** Task Review excludes the staged PAGE XML reading, which is reviewed in its own viewer panel. */
export function waitingTaskReview(record: ItemRecord) {
  const task = record.pendingTasks?.[0];
  return { pending: record.pending - (record.pageXmlProposal ? 1 : 0), taskId: task?.taskId, reading: task?.reading };
}

/** A tile's caption from its record: what was accepted, and what waits. */
export function captionWords(state: RecordState): string {
  const accepted = state.fields.length ? `${joined(state.fields.map(fieldWords))} accepted` : 'no accepted description';
  return `Original · ${accepted}${state.pending ? ` · ${waitingWords(state.pending)}` : ''}`;
}

/** Tile captions for the current viewport. Each path is asked once per refresh, at most 120 a call. */
export function useRecordCaptions(vaultId: string, view: View, refresh: string) {
  const bridge = taskBridge();
  const [states, setStates] = useState<Record<string, RecordState>>({});
  const asked = useRef(new Set<string>());
  const shown = useRef<CollectionItem[]>([]);
  const turn = useRef(0);
  const active = useRef(false);
  const inFlight = useRef(false);
  const viewRef = useRef(view); viewRef.current = view;

  // Each IPC rechecks the vault's folder grants in main. Keep one in flight; scrolling replaces the
  // waiting viewport rather than queuing reads that would stand in front of the next vault action.
  const read = useCallback(() => {
    if (!bridge?.recordStates || !vaultId || !active.current || inFlight.current) return;
    const paths = shown.current.map(item => vaultPath(viewRef.current, item))
      .filter((path): path is string => !!path && !asked.current.has(path));
    const batch = [...new Set(paths)].slice(0, BATCH);
    if (!batch.length) return;
    batch.forEach(path => asked.current.add(path));
    const mine = turn.current;
    inFlight.current = true;
    void bridge.recordStates(vaultId, batch).then(found => {
      if (turn.current === mine && found && typeof found === 'object') setStates(held => ({ ...held, ...found }));
    }).catch(() => {}).finally(() => {
      inFlight.current = false;
      readLatest.current();
    });
  }, [bridge, vaultId]);
  const readLatest = useRef(read); readLatest.current = read;

  const want = useCallback((items: CollectionItem[]) => {
    shown.current = items;
    read();
  }, [read]);

  useEffect(() => {
    active.current = true;
    asked.current.clear();
    setStates({});
    read();
    return () => { active.current = false; turn.current++; };
  }, [refresh, read]);

  const caption = useCallback((item: CollectionItem) => {
    const path = vaultPath(viewRef.current, item);
    const state = path ? states[path] : undefined;
    return state ? captionWords(state) : null;
  }, [states]);
  return { caption, want };
}

export type RecordRead =
  | { state: 'none' }
  | { state: 'loading' }
  | { state: 'ready'; record: ItemRecord }
  | { state: 'refused'; message: string };

/** One item's record. What it says belongs to one vault and path: the render right after the selection changes is
 *  already Reading, never the previous item's record under the new name. A refresh of the same item keeps showing
 *  what it read until the new answer comes. */
export function useItemRecord(vaultId: string, path: string | null, refresh: string, page?: number): RecordRead {
  const bridge = taskBridge();
  const key = path && vaultId ? `${vaultId}/${path}/${page ?? ''}` : '';
  const [held, setHeld] = useState<{ key: string; read: RecordRead }>({ key: '', read: { state: 'none' } });
  useEffect(() => {
    if (!key || !path) return;
    if (!bridge?.itemRecord) { setHeld({ key, read: { state: 'refused', message: 'This version of MultiWell cannot read item records.' } }); return; }
    let alive = true;
    const request = page == null ? bridge.itemRecord(vaultId, path) : bridge.itemRecord(vaultId, path, page);
    request.then(record => { if (alive) setHeld({ key, read: { state: 'ready', record } }); })
      .catch(error => { if (alive) setHeld({ key, read: { state: 'refused', message: vaultRefusal(error, "MultiWell could not read this item's record.") } }); });
    return () => { alive = false; };
  }, [bridge, vaultId, path, key, refresh, page]);
  if (!key) return { state: 'none' };
  return held.key === key ? held.read : { state: 'loading' };
}
