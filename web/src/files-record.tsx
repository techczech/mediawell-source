// Files (contracts: files raw, working, away, empty): each original with what its record holds, and the way into
// work. The record is read in files-record-reads.ts: a vault id and the item's vault path, read only and bounded,
// refused once access to the vault changes, and readable while the original's folder is away. Accepted model entries, waiting
// results, the person's tags and notes and the models' tags are kept apart here as they are in the record.
// This file owns the words; the folder screen only places the inspector and the captions.
import { ExternalLink, ListChecks, X } from 'lucide-react';
import type { CollectionItem } from './mediawell-browse-state';
import type { PreviewQueue } from './mediawell-browse-previews';
import { previewNote, usePreview } from './mediawell-source-grid';
import type { ItemRecord } from './tasks-api';
import { plural } from './vault-api';
import { fieldWords, waitingTaskReview, waitingWords, type RecordRead } from './files-record-reads';
import { RecognitionProvenance, readingWords } from './recognition-provenance';
import './files-record.css';

/** Where Files hands over to work: the Process place, and the job that is running now, if any. */
export type FilesWork = {
  running: { name: string; done: number; of: number } | null;
  /** Process selected files: Choose files (`scope`) with the selection. */
  onProcessSelected: () => void;
  /** See what needs work, and Show job. */
  onProcess: () => void;
};

// ---- words ----
const KIND_WORDS: Record<CollectionItem['kind'], string> = { image: 'Picture', audio: 'Sound recording', video: 'Video', document: 'Document', text: 'Text file', unsupported: 'File' };

/** The first line of the inspector: the kind, and where the original stands. An original that was found but could
 *  not be compared with its record in full says so. */
export function originalWords(kind: CollectionItem['kind'], record: Pick<ItemRecord, 'original' | 'checked'> | null, away: boolean): string {
  const original = record?.original ?? null;
  const where = away || original === 'away' ? 'original in a disconnected folder' : original === 'missing' ? 'original not found in its folder'
    : original === 'changed' ? 'original changed since its record was made'
    : record && record.checked === false ? 'original kept in place, not checked against its record' : 'original kept in place';
  return `${KIND_WORDS[kind]} · ${where}`;
}

const day = (stamp: string) => { const at = new Date(stamp); return Number.isNaN(at.getTime()) ? '' : at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); };
/** Where an accepted entry came from: the model, the company when it ran elsewhere, the instruction version and the day. */
export function provenanceWords(entry: ItemRecord['accepted'][number]): string {
  return ['Accepted', `${entry.model}${entry.provider ? ` via ${entry.provider}` : ''}`, entry.instructionVersion && `instruction ${entry.instructionVersion}`, day(entry.generatedAt)].filter(Boolean).join(' · ');
}

// ---- the inspector ----
export type FilesAway = { folderId: string; folderName: string } | null;

type ReviewItem = (taskId?: string) => void;

export function ReviewRecordButton({ taskId, reading, onReview }: { taskId?: string; reading?: boolean; onReview: ReviewItem }) {
  return <button type="button" className="sr-btn" onClick={() => onReview(taskId)}>
    <ListChecks size={14} aria-hidden="true" />{reading ? 'Review reading' : 'Review proposal'}
  </button>;
}

function Waiting({ record, onReview }: { record: ItemRecord; onReview?: ReviewItem }) {
  if (record.pending <= 0) return null;
  const taskReview = waitingTaskReview(record);
  return <div className="fr-waiting">
    <p className="fr-line">{waitingWords(record.pending)}.</p>
    {onReview && taskReview.pending > 0 && <ReviewRecordButton taskId={taskReview.taskId} reading={taskReview.reading} onReview={onReview} />}
  </div>;
}

function Accepted({ record, onReview }: { record: ItemRecord; onReview?: ReviewItem }) {
  const { person, machine } = record.tags;
  return <>
    {record.accepted.length === 0
      ? <section className="fr-accepted" aria-label="In the record">
        <h4>In the record</h4>
        <p className="fr-line">Nothing has been accepted for this {record.kind === 'image' ? 'picture' : 'file'} yet.</p>
        <Waiting record={record} onReview={onReview} />
      </section>
      : <section className="fr-accepted" aria-label={record.accepted.some(entry => !entry.pageXml && entry.recognition?.method !== 'page_xml_import') ? 'Accepted from models' : 'Accepted results'}>
        {record.accepted.map(entry => <div key={entry.field} className="fr-entry">
          <h4>{fieldWords(entry.field)[0].toUpperCase() + fieldWords(entry.field).slice(1)}</h4>
          {/* Plain text: rendered as a text node, never as markup. */}
          <p>{entry.recognition ? readingWords(entry.text, entry.recognition.unavailable) : entry.text}</p>
          {entry.recognition && (entry.recognition.stale ?? (record.original === 'changed')) && <p>Original changed since this reading.</p>}
          {entry.recognition ? <RecognitionProvenance value={entry.recognition} hasPositions={Boolean(entry.pageXml?.layout?.lines.some(line => line.polygon_px?.length || line.baseline_px?.length))} acceptedAt={entry.acceptedAt} earlier={entry.earlier} earlierMore={entry.earlierMore} /> : <small>{provenanceWords(entry)}</small>}
        </div>)}
        <Waiting record={record} onReview={onReview} />
      </section>}
    {machine.length > 0 && <p className="fr-tags"><b>Model tags</b> {machine.join(', ')}</p>}
    {(person.length > 0 || record.notes) && <section className="fr-person" aria-label="Your tags and notes">
      {person.length > 0 && <p className="fr-tags"><b>Your tags</b> {person.join(', ')}</p>}
      {record.notes && <p className="fr-notes"><b>Your notes</b> {record.notes}</p>}
    </section>}
    {record.shortened && <p className="fr-note">Shortened for display; the record holds the full text.</p>}
  </>;
}

function RecordPart({ read, onReview }: { read: RecordRead; onReview?: ReviewItem }) {
  if (read.state === 'ready') return <Accepted record={read.record} onReview={onReview} />;
  if (read.state === 'loading') return <p className="fr-note" role="status">Reading its record…</p>;
  if (read.state === 'refused') return <p className="fr-note" role="alert">{read.message}</p>;
  return null;
}

function Preview({ item, queue, away }: { item: CollectionItem; queue: PreviewQueue; away: boolean }) {
  const preview = usePreview(queue, item.id, item.previewUrl, 'selected');
  return <div className="fr-preview">
    {preview?.state === 'ready' ? <img src={preview.url} alt={item.name} /> : <p>{previewNote(item, preview?.state === 'failed', away, preview?.state === 'failed' ? preview.refusal : undefined) ?? 'Preparing preview…'}</p>}
  </div>;
}

/** The inspector of a selection in Files: the original, what its record holds, and the way into work. */
export function FilesInspector({ items, item, queue, read, away, work, onReview, canOpen, onOpen, onReconnect, reconnecting, onClose }: {
  items: CollectionItem[]; item: CollectionItem | null; queue: PreviewQueue; read: RecordRead; away: FilesAway; work: FilesWork | null; onReview?: ReviewItem;
  canOpen: boolean; onOpen: () => void; onReconnect: (folderId: string) => void; reconnecting: boolean; onClose: () => void;
}) {
  const one = items.length === 1 && item ? item : null;
  const record = read.state === 'ready' ? read.record : null;
  return <aside className="mw-browse-inspector fr-inspector" aria-label={one ? 'Selected original' : 'Selected originals'} data-part="inspector">
    <header><h2>{one ? 'Selected original' : 'Selected originals'}</h2><button type="button" aria-label="Close inspector" onClick={onClose}><X size={15} /></button></header>
    <div className="mw-inspector-body">
      {one ? <>
        <Preview item={one} queue={queue} away={!!away} />
        <h3 className="mw-name" title={one.name}>{one.name}</h3>
        <p className="fr-kind">{originalWords(one.kind, record, !!away)}</p>
        <RecordPart read={read} onReview={onReview} />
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
