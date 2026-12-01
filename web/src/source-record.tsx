// Opening an item (contracts: source picture, document, audio, away; C3, C5, C6): the evidence beside its readable
// record. The record is ticket 03's read (`tasks.itemRecord`, files-record-reads.ts), held by the vault frame for the
// one item in view; this file only says what it holds. Accepted model content keeps its provenance (model, this Mac or
// the company it ran at, instruction version, day); a result waiting for review is counted and leads to triage; the
// person's note and categories are drawn apart from the models'. When the original's folder is away, the evidence area
// says so and offers Reconnect, with no stand-in preview, and the record stays readable. Nothing here writes.
import type { ReactNode } from 'react';
import { ArrowLeft, ListChecks, PlugZap } from 'lucide-react';
import type { CollectionItem } from './mediawell-browse-state';
import type { AcceptedEntry, ItemRecord, Organisation, SourcePlace } from './tasks-api';
import type { Anchor } from './playlists';
import { fieldWords, useItemRecord, waitingWords, type RecordRead } from './files-record-reads';
import { originalWords } from './files-record';
import { RecognitionProvenance, readingWords } from './recognition-provenance';
import type { Command } from './session-types';
import type { PageXmlTarget } from './page-xml-review';
import type { SelectionChooserLook } from './selection-add';
import './source-record.css';

/** Where the record panel leads, given by the app: triage for a waiting result, and back to where the item was opened from. */
export type SourceRoutes = {
  /** The accepted revision a literal-search result cited, while its source is open. */
  readingAnchor?: { itemId: string; page?: number; revision: string } | null;
  /** Review proposal: Process and triage, at `taskId`, the task with most of this item's waiting results, when the record names one. */
  onReview?: (taskId?: string) => void;
  /** Back to the place the item was opened from (Explore, or triage), when it was not Files. */
  returnTo?: { label: string; go: () => void } | null;
  /** A saved place (a link's other end) opened in its viewer, after its record says the original is the one it was saved on. */
  onOpenAnchor?: (anchor: Anchor) => void;
  /** A playlist or gallery that includes this item, opened where it is kept: Organise, or Explore. */
  onOpenOrganisation?: (entry: Organisation) => void;
  onPageXmlCommands?: (commands: Command[]) => void;
};

/** What a viewer shows beside its evidence: the record of the item in view, and whether its original can be reached. */
export type SourceEvidence = SourceRoutes & {
  read: RecordRead;
  recordTarget?: { vaultId: string; path: string; refresh: string };
  /** The original's folder is disconnected: the evidence area says so instead of showing the original. */
  away: { folderName: string; onReconnect: () => void; reconnecting: boolean } | null;
  /** The playlists and galleries that include this item, and its links (playlists.tsx), drawn after its categories. */
  organisation?: ReactNode;
  /** Add to playlist… and Link to… for the place in view: a moment, a page or slide, or none for a whole item. A viewer outside a vault has none. */
  actions?: (place: SourcePlace | undefined, look: { className: string; up?: boolean; start?: boolean }) => ReactNode;
  addSelection?: (place: SourcePlace | undefined, look: SelectionChooserLook, moment?: boolean) => ReactNode;
  pageXml?: PageXmlTarget;
  readingReview?: ReactNode;
};

// ---- words ----
const day = (stamp: string) => { const at = new Date(stamp); return Number.isNaN(at.getTime()) ? '' : at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); };
/** Where an accepted entry came from: the model, where it ran (this Mac, or the company), the instruction version and the day. */
export function sourceProvenance(entry: AcceptedEntry): string {
  return [entry.model || 'Unnamed model', entry.provider ? `via ${entry.provider}` : 'on this Mac', entry.instructionVersion && `instruction ${entry.instructionVersion}`, day(entry.generatedAt)].filter(Boolean).join(' · ');
}
const heading = (field: string) => { const words = fieldWords(field); return words.charAt(0).toUpperCase() + words.slice(1); };
const yamlList = (values: string[]) => `[${values.map(value => JSON.stringify(value)).join(', ')}]`;

/** The shape of the record file, as Details shows it: its front matter by part, with counts for what is long. Raw path and revision belong here, not in the main record. */
export function recordStructure(record: ItemRecord): string {
  const lines = ['---', `path: ${record.path}`, `kind: ${record.kind}`, 'person:', `  tags: ${yamlList(record.tags.person)}`, `  notes: ${record.notes ? `${record.notes.length.toLocaleString('en-GB')} characters` : 'none'}`, 'machine:', '  entries:'];
  if (!record.accepted.length) lines.push('    none accepted');
  for (const entry of record.accepted) lines.push(`    ${entry.field}:`, `      model: ${entry.model}${entry.provider ? ` (${entry.provider})` : ''}`, `      instruction_version: ${entry.instructionVersion || 'not recorded'}`, `      generated_at: ${entry.generatedAt || 'not recorded'}`);
  lines.push(`proposals: ${record.pending.toLocaleString('en-GB')} pending`, '---', `revision: ${record.revision ?? 'no record file yet'}`);
  return lines.join('\n');
}

// ---- the panel ----
function Machine({ record }: { record: ItemRecord }) {
  const model = record.accepted.some(entry => !entry.pageXml && entry.recognition?.method !== 'page_xml_import');
  const label = model ? 'Accepted from models' : record.accepted.length ? 'Accepted results' : 'In the record';
  return <section className="sr-part" data-part="machine" aria-label={label}>
    <h3>{label}{model && <span className="sr-by machine">Made by a model</span>}</h3>
    {record.accepted.length === 0
      ? <p className="sr-none">Nothing has been accepted for this {record.kind === 'image' ? 'picture' : 'file'} yet.</p>
      : record.accepted.map(entry => <div key={entry.field} className="sr-entry">
        <h4>{heading(entry.field)}</h4>
        {/* Plain text: rendered as a text node, never as markup. */}
        <p>{entry.recognition ? readingWords(entry.text, entry.recognition.unavailable) : entry.text}</p>
          {entry.recognition && (entry.recognition.stale ?? (record.original === 'changed')) && <p>Original changed since this reading.</p>}
          {entry.recognition?.stale === false && record.original === 'changed' && <p>This reading uses the current original.</p>}
        {entry.recognition ? <RecognitionProvenance value={entry.recognition} hasPositions={Boolean(entry.pageXml?.layout?.lines.some(line => line.polygon_px?.length || line.baseline_px?.length))} acceptedAt={entry.acceptedAt} earlier={entry.earlier} earlierMore={entry.earlierMore} /> : <small data-part="provenance">{sourceProvenance(entry)}</small>}
      </div>)}
  </section>;
}

function Waiting({ pending, taskId, reading, onReview }: { pending: number; taskId?: string; reading?: boolean; onReview?: (taskId?: string) => void }) {
  if (!pending) return null;
  return <section className="sr-part sr-waiting" data-part="pending" aria-label="Waiting for review">
    <p><b>{reading ? pending === 1 ? '1 reading waits for review' : `${pending} readings wait for review` : waitingWords(pending)}.</b> {pending === 1 ? reading ? 'It is not in the record until you accept it.' : 'It is not part of the record until you accept it.' : 'They are not part of the record until you accept them.'}</p>
    {onReview && <button type="button" className="sr-btn" onClick={() => onReview(taskId)}><ListChecks size={14} aria-hidden="true" />{reading ? 'Review reading' : 'Review proposal'}</button>}
  </section>;
}

function Person({ record }: { record: ItemRecord }) {
  return <section className="sr-part sr-person" data-part="note" aria-label="Your note">
    <h3>Your note{record.notes && <span className="sr-by person">Written by you</span>}</h3>
    {record.notes ? <p className="sr-note">{record.notes}</p> : <p className="sr-none">You have not written a note.</p>}
  </section>;
}

function Categories({ record }: { record: ItemRecord }) {
  const { person, machine } = record.tags;
  return <section className="sr-part" data-part="categories" aria-label="Categories">
    <h3>Categories</h3>
    {!person.length && !machine.length ? <p className="sr-none">No categories yet.</p> : <dl className="sr-cats">
      <dt>Yours</dt><dd data-part="person-categories">{person.length ? person.join(' · ') : 'None'}</dd>
      <dt>From models</dt><dd data-part="machine-categories">{machine.length ? machine.join(' · ') : 'None'}</dd>
    </dl>}
  </section>;
}

/** The readable record beside the evidence. The item's kind names it on the first line, before the record is read too. */
export function SourceRecord({ item, evidence, page }: { item: CollectionItem; evidence: SourceEvidence; page?: number }) {
  const { away, onReview, returnTo, organisation, recordTarget, readingAnchor } = evidence;
  const pageRead = useItemRecord(recordTarget?.vaultId ?? '', page == null ? null : recordTarget?.path ?? null,
                                 recordTarget?.refresh ?? '', page);
  const read = page != null && recordTarget ? pageRead : evidence.read;
  const record = read.state === 'ready' ? read.record : null;
  const cited = readingAnchor?.itemId === item.id && readingAnchor.page === page ? readingAnchor.revision : null;
  const staleCitation = record && cited && !record.accepted.some(entry =>
    entry.recognition?.record_entry === cited && entry.recognition.stale === false && !entry.recognition.unavailable);
  return <aside className="sr" aria-label="Readable record" data-part="record">
    <header className="sr-head"><h2>Readable record</h2><p className="sr-kind">{originalWords(item.kind, record, !!away)}</p></header>
    <div className="sr-body">
      {read.state === 'loading' && <p className="sr-none" role="status">Reading its record…</p>}
      {read.state === 'refused' && <p className="sr-none" role="alert">{read.message}</p>}
      {read.state === 'none' && <p className="sr-none">This item is not in a folder of this vault, so it has no record here.</p>}
      {record && <>
        {staleCitation && <p className="sr-none" role="status">The cited reading is no longer current. Search again for the current reading.</p>}
        <Machine record={record} />
        {evidence.readingReview}
        <Waiting pending={record.pending - (record.pageXmlProposal ? 1 : 0)} taskId={record.pendingTasks?.[0]?.taskId} reading={record.pendingTasks?.[0]?.reading} onReview={onReview} />
        <Person record={record} />
        <Categories record={record} />
        {organisation}
        {record.shortened && <p className="sr-none">Shortened for display; the record holds the full text.</p>}
        <details className="sr-details" data-part="details">
          <summary>Details: record structure</summary>
          <pre>{recordStructure(record)}</pre>
        </details>
      </>}
    </div>
    {returnTo && <footer className="sr-foot"><button type="button" className="sr-btn" onClick={returnTo.go}><ArrowLeft size={14} aria-hidden="true" />{returnTo.label}</button></footer>}
  </aside>;
}

/** The evidence area while the original's folder is disconnected: what is true, and Reconnect. No preview stands in for the original. */
export function SourceAway({ away }: { away: NonNullable<SourceEvidence['away']> }) {
  return <div className="sr-away" role="status" data-state="away">
    <PlugZap size={28} aria-hidden="true" />
    <p><b>Original not connected; record remains readable.</b></p>
    <p className="sr-awayname">{away.folderName} folder is disconnected.</p>
    <button type="button" className="sr-btn pri" disabled={away.reconnecting} onClick={away.onReconnect}>Reconnect</button>
  </div>;
}
