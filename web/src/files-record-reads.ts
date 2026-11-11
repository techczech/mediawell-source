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
export const fieldWords = (field: string) => field.replace(/[-_]+/g, ' ');
const joined = (values: string[]) => values.length > 1 ? `${values.slice(0, -1).join(', ')} and ${values.at(-1)}` : values[0] ?? '';
export const waitingWords = (count: number) => `${plural(count, 'result')} waiting for review`;

/** A tile's caption from its record: what was accepted, and what waits. */
export function captionWords(state: RecordState): string {
  const accepted = state.fields.length ? `${joined(state.fields.map(fieldWords))} accepted` : 'no accepted description';
  return `Original · ${accepted}${state.pending ? ` · ${waitingWords(state.pending)}` : ''}`;
}

/** Tile captions for the tiles in view. Each path is asked once per refresh, at most 120 a call; an unanswered
 *  or refused one keeps the tile's own line, so a caption never claims what the record does not say. */
export function useRecordCaptions(vaultId: string, view: View, refresh: string) {
  const bridge = taskBridge();
  const [states, setStates] = useState<Record<string, RecordState>>({});
  const asked = useRef(new Set<string>());
  const shown = useRef<CollectionItem[]>([]);
  const turn = useRef(0);
  const viewRef = useRef(view); viewRef.current = view;

  const want = useCallback((items: CollectionItem[]) => {
    shown.current = items;
    if (!bridge?.recordStates || !vaultId) return;
    const paths = [...new Set(items.map(item => vaultPath(viewRef.current, item)).filter((path): path is string => !!path && !asked.current.has(path)))];
    const mine = turn.current;
    for (let start = 0; start < paths.length; start += BATCH) {
      const batch = paths.slice(start, start + BATCH);
      batch.forEach(path => asked.current.add(path));
      void bridge.recordStates(vaultId, batch).then(found => {
        if (turn.current === mine && found && typeof found === 'object') setStates(held => ({ ...held, ...found }));
      }).catch(() => {});
    }
  }, [bridge, vaultId]);

  // A new vault, or work that moved on, reads the tiles in view again.
  useEffect(() => {
    turn.current++;
    asked.current = new Set();
    setStates({});
    want(shown.current);
  }, [vaultId, refresh, want]);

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
export function useItemRecord(vaultId: string, path: string | null, refresh: string): RecordRead {
  const bridge = taskBridge();
  const key = path && vaultId ? `${vaultId}/${path}` : '';
  const [held, setHeld] = useState<{ key: string; read: RecordRead }>({ key: '', read: { state: 'none' } });
  useEffect(() => {
    if (!key || !path) return;
    if (!bridge?.itemRecord) { setHeld({ key, read: { state: 'refused', message: 'This version of MultiWell cannot read item records.' } }); return; }
    let alive = true;
    bridge.itemRecord(vaultId, path).then(record => { if (alive) setHeld({ key, read: { state: 'ready', record } }); })
      .catch(error => { if (alive) setHeld({ key, read: { state: 'refused', message: vaultRefusal(error, "MultiWell could not read this item's record.") } }); });
    return () => { alive = false; };
  }, [bridge, vaultId, path, key, refresh]);
  if (!key) return { state: 'none' };
  return held.key === key ? held.read : { state: 'loading' };
}
