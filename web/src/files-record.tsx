// Files (contracts: files raw, working, away, empty): each original with what its record holds, and the way into
// work. The record is read through `archiveDesktop.tasks.itemRecord` and `recordStates`: a vault id and the item's
// vault path, read only and bounded, refused once access to the vault changes. Accepted model entries, waiting
// results, the person's tags and notes and the models' tags are kept apart here as they are in the record.
// This file owns the words; the folder screen only places the inspector and the captions.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, X } from 'lucide-react';
import type { CollectionItem } from './mediawell-browse-state';
import type { PreviewQueue } from './mediawell-browse-previews';
import { previewNote, usePreview } from './mediawell-source-grid';
import { taskBridge, type ItemRecord, type RecordState } from './tasks-api';
import { plural, vaultPath, vaultRefusal } from './vault-api';
import './files-record.css';

/** Where Files hands over to work: the Process place, and the job that is running now, if any. */
export type FilesWork = {
  running: { name: string; done: number; of: number } | null;
  /** Process selected files. Goes to the Process place until the scope view exists. */
  onProcessSelected: () => void;
  /** See what needs work, and Show job. */
  onProcess: () => void;
};
type View = Parameters<typeof vaultPath>[0];

// ---- words ----
const KIND_WORDS: Record<CollectionItem['kind'], string> = { image: 'Picture', audio: 'Sound recording', video: 'Video', document: 'Document', text: 'Text file', unsupported: 'File' };
/** A record field as a person says it: `scanned-text` is scanned text. */
export const fieldWords = (field: string) => field.replace(/[-_]+/g, ' ');
const joined = (values: string[]) => values.length > 1 ? `${values.slice(0, -1).join(', ')} and ${values.at(-1)}` : values[0] ?? '';
const waiting = (count: number) => `${plural(count, 'result')} waiting for review`;

/** A tile's caption from its record: what was accepted, and what waits. */
export function captionWords(state: RecordState): string {
  const accepted = state.fields.length ? `${joined(state.fields.map(fieldWords))} accepted` : 'no accepted description';
  return `Original · ${accepted}${state.pending ? ` · ${waiting(state.pending)}` : ''}`;
}

/** The first line of the inspector: the kind, and where the original stands. */
export function originalWords(kind: CollectionItem['kind'], original: ItemRecord['original'] | null, away: boolean): string {
  const where = away ? 'original in a disconnected folder' : original === 'missing' ? 'original not found in its folder'
    : original === 'changed' ? 'original changed since its record was made' : 'original kept in place';
  return `${KIND_WORDS[kind]} · ${where}`;
}

const day = (stamp: string) => { const at = new Date(stamp); return Number.isNaN(at.getTime()) ? '' : at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); };
/** Where an accepted entry came from: the model, the company when it ran elsewhere, the instruction version and the day. */
export function provenanceWords(entry: ItemRecord['accepted'][number]): string {
  return ['Accepted', `${entry.model}${entry.provider ? ` via ${entry.provider}` : ''}`, entry.instructionVersion && `instruction ${entry.instructionVersion}`, day(entry.generatedAt)].filter(Boolean).join(' · ');
}

// ---- reads ----
const BATCH = 120;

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
  | { state: 'loading'; held: ItemRecord | null }
  | { state: 'ready'; record: ItemRecord }
  | { state: 'refused'; message: string; held: ItemRecord | null };

/** One item's record, read again when the item or the work changes. The last record read for a path is kept for
 *  this page, so an item whose folder has just been disconnected still shows what its record said. */
export function useItemRecord(vaultId: string, path: string | null, refresh: string): RecordRead {
  const bridge = taskBridge();
  const [read, setRead] = useState<RecordRead>({ state: 'none' });
  const held = useRef(new Map<string, ItemRecord>());
  useEffect(() => { held.current = new Map(); }, [vaultId]);
  useEffect(() => {
    if (!path || !vaultId) { setRead({ state: 'none' }); return; }
    if (!bridge?.itemRecord) { setRead({ state: 'refused', message: 'This version of MultiWell cannot read item records.', held: null }); return; }
    let alive = true;
    const kept = held.current.get(path) ?? null;
    setRead({ state: 'loading', held: kept });
    bridge.itemRecord(vaultId, path).then(record => {
      if (!alive) return;
      held.current.set(path, record);
      setRead({ state: 'ready', record });
    }).catch(error => { if (alive) setRead({ state: 'refused', message: vaultRefusal(error, "MultiWell could not read this item's record."), held: kept }); });
    return () => { alive = false; };
  }, [bridge, vaultId, path, refresh]);
  return read;
}

// ---- the inspector ----
export type FilesAway = { folderId: string; folderName: string } | null;

function Accepted({ record }: { record: ItemRecord }) {
  const { person, machine } = record.tags;
  return <>
    {record.accepted.length === 0
      ? <p className="fr-line">No accepted description. {record.pending ? `${waiting(record.pending)}.` : 'No model result has been added.'}</p>
      : <section className="fr-accepted" aria-label="Accepted from models">
        {record.accepted.map(entry => <div key={entry.field} className="fr-entry">
          <h4>{fieldWords(entry.field)[0].toUpperCase() + fieldWords(entry.field).slice(1)}</h4>
          {/* Plain text: rendered as a text node, never as markup. */}
          <p>{entry.text}</p>
          <small>{provenanceWords(entry)}</small>
        </div>)}
        {record.pending > 0 && <p className="fr-line">{waiting(record.pending)}.</p>}
      </section>}
    {machine.length > 0 && <p className="fr-tags"><b>Model tags</b> {machine.join(', ')}</p>}
    {(person.length > 0 || record.notes) && <section className="fr-person" aria-label="Your tags and notes">
      {person.length > 0 && <p className="fr-tags"><b>Your tags</b> {person.join(', ')}</p>}
      {record.notes && <p className="fr-notes"><b>Your notes</b> {record.notes}</p>}
    </section>}
    {record.shortened && <p className="fr-note">Shortened for display; the record holds the full text.</p>}
  </>;
}

function RecordPart({ read, away, recordName }: { read: RecordRead; away: boolean; recordName: string }) {
  if (read.state === 'ready') return <Accepted record={read.record} />;
  const kept = read.state === 'loading' || read.state === 'refused' ? read.held : null;
  if (kept) return <Accepted record={kept} />;
  if (read.state === 'loading') return <p className="fr-note" role="status">Reading its record…</p>;
  if (read.state === 'refused') return away
    ? <p className="fr-note">Its record is kept in {recordName}, and is read again when the folder is reconnected.</p>
    : <p className="fr-note" role="alert">{read.message}</p>;
  return null;
}

function Preview({ item, queue, away }: { item: CollectionItem; queue: PreviewQueue; away: boolean }) {
  const preview = usePreview(queue, item.id, item.previewUrl);
  return <div className="fr-preview">
    {preview?.state === 'ready' ? <img src={preview.url} alt={item.name} /> : <p>{previewNote(item, preview?.state === 'failed', away, preview?.state === 'failed' ? preview.refusal : undefined) ?? 'Preparing preview…'}</p>}
  </div>;
}

/** The inspector of a selection in Files: the original, what its record holds, and the way into work. */
export function FilesInspector({ items, item, queue, read, away, recordName, work, canOpen, onOpen, onReconnect, reconnecting, onClose }: {
  items: CollectionItem[]; item: CollectionItem | null; queue: PreviewQueue; read: RecordRead; away: FilesAway; recordName: string; work: FilesWork | null;
  canOpen: boolean; onOpen: () => void; onReconnect: (folderId: string) => void; reconnecting: boolean; onClose: () => void;
}) {
  const one = items.length === 1 && item ? item : null;
  const record = read.state === 'ready' ? read.record : read.state !== 'none' ? read.held : null;
  return <aside className="mw-browse-inspector fr-inspector" aria-label={one ? 'Selected original' : 'Selected originals'} data-part="inspector">
    <header><h2>{one ? 'Selected original' : 'Selected originals'}</h2><button type="button" aria-label="Close inspector" onClick={onClose}><X size={15} /></button></header>
    <div className="mw-inspector-body">
      {one ? <>
        <Preview item={one} queue={queue} away={!!away} />
        <h3 title={one.name}>{one.name}</h3>
        <p className="fr-kind">{originalWords(one.kind, record?.original ?? null, !!away)}</p>
        <RecordPart read={read} away={!!away} recordName={recordName} />
      </> : <><h3>{plural(items.length, 'original')} selected</h3><ul className="mw-aggregate-list" aria-label="Selected originals">
        {items.slice(0, 12).map(entry => <li key={entry.id} title={entry.name}>{entry.name}</li>)}
        {items.length > 12 && <li className="mw-aggregate-more">and {plural(items.length - 12, 'more original')}</li>}
      </ul></>}
      <div className="fr-actions">
        {one && canOpen && <button type="button" className="mw-inspector-action" disabled={!!away} title={away ? 'The folder of this original is disconnected.' : undefined} onClick={onOpen}><ExternalLink size={14} aria-hidden="true" />Open original</button>}
        {work && <button type="button" className="mw-inspector-action primary" onClick={work.onProcessSelected}>Process selected files</button>}
        {work && <button type="button" className="mw-inspector-action" onClick={work.onProcess}>See what needs work</button>}
      </div>
      {work?.running && <div className="fr-notice" role="status" data-state="working">
        <span>{work.running.name} · {work.running.done.toLocaleString('en-GB')} of {work.running.of.toLocaleString('en-GB')} complete.</span>
        <button type="button" className="vf-link" onClick={work.onProcess}>Show job</button>
      </div>}
      {away && <div className="fr-notice warn" role="status" data-state="away">
        <span>{away.folderName} folder is disconnected.</span>
        <button type="button" className="vf-link" disabled={reconnecting} onClick={() => onReconnect(away.folderId)}>Reconnect source</button>
      </div>}
    </div>
  </aside>;
}

/** The empty gallery of a vault: adding files is an action inside it, not a banner. */
export function FilesEmpty({ onChoose, busy }: { onChoose: () => void; busy: boolean }) {
  return <div className="fo-empty fr-empty" role="status" data-state="empty">
    <b>No originals here yet</b>
    <span className="fo-mut">Choose files to browse them in place.</span>
    <button type="button" className="fo-primary" disabled={busy} onClick={onChoose}>Choose files</button>
  </div>;
}
