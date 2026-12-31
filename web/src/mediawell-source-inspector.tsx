import { Link2, ShieldCheck, Unlink, X } from 'lucide-react';
import { documentFormat } from '../../shared/document-read.mjs';
import { fileSize, type CollectionItem } from './mediawell-browse-state';
import { PreviewQueue } from './mediawell-browse-previews';
import { ORIGIN_LABEL, type SourceTextState } from './mediawell-browse-text';
import { durationText, itemMeta, kindLabel, previewNote, usePreview } from './mediawell-source-grid';

/** What the person can rely on about the original, from the engine's checked answers only. */
export function availabilityText(item: CollectionItem, rootUnavailable: boolean, refusal?: string): string {
  if (item.availability === 'offline') return 'Original offline. Any displayed image is a saved preview.';
  if (rootUnavailable) return 'Original unavailable. The folder was moved, renamed or replaced. Put it back, or open the folder again.';
  if (item.availability !== 'available') return previewNote(item, false) ?? '';
  if (refusal) return refusal;
  return 'Original available';
}

const unknown = (value: string | number | null | undefined, text?: string) => value === null || value === undefined || value === '' ? 'Not reported' : text ?? String(value);

/** The one measurement each kind has: pixels for pictures, length for timed media, pages for
 *  documents (known only from a reader, which does not exist yet). Text and other files have none. */
function Measurement({ item }: { item: CollectionItem }) {
  if (item.kind === 'image') return <><dt>Dimensions</dt><dd>{item.width && item.height ? `${item.width.toLocaleString('en-GB')} × ${item.height.toLocaleString('en-GB')} pixels` : 'Not reported'}</dd></>;
  if (item.kind === 'audio' || item.kind === 'video') return <><dt>Duration</dt><dd>{unknown(item.duration, item.duration === null ? undefined : durationText(item.duration))}</dd></>;
  if (item.kind === 'document') return <><dt>Pages</dt><dd>{documentFormat(item.name) ? 'Shown when it is opened' : 'Not known: MultiWell cannot read this kind of document yet'}</dd></>;
  return null;
}

type Tab = 'details' | 'text';
export type InspectorActions = {
  onView: (view: Tab) => void; onClose: () => void; onOpenSource?: (id: string) => void;
  onOpenPicture?: (id: string) => void; onLinkText?: () => void; onUnlinkText?: () => void; onClearSelection: () => void;
};

function Tabs({ view, onView }: { view: Tab; onView: (view: Tab) => void }) {
  return <div className="mw-inspector-tabs" role="tablist" aria-label="Inspector">
    <button type="button" role="tab" aria-selected={view === 'details'} onClick={() => onView('details')}>Details</button>
    <button type="button" role="tab" aria-selected={view === 'text'} onClick={() => onView('text')}>Text</button>
  </div>;
}

function TextView({ item, text, actions }: { item: CollectionItem; text: SourceTextState; actions: InspectorActions }) {
  const value = text.text;
  const linkable = item.source === 'folder' && item.kind !== 'text' && item.kind !== 'unsupported';
  return <section className="mw-inspector-text" aria-label="Source text">
    {value.state === 'ready' && <>
      <p className={`mw-text-origin origin-${value.origin}`}><strong>{ORIGIN_LABEL[value.origin]}</strong> · {value.method}</p>
      {/* Plain text only: rendered as a text node, so markup in it is shown, never interpreted. */}
      <pre className="mw-text-body">{value.body}</pre>
      {value.truncated && <p className="mw-inspector-note">Shortened for display; the library holds the full text.</p>}
    </>}
    {(value.state === 'loading' || value.state === 'idle') && <p className="mw-inspector-note" role="status">Reading text…</p>}
    {value.state === 'none' && <p className="mw-inspector-note">{value.message}</p>}
    {value.state === 'refused' && <p className="mw-inspector-refusal" role="alert">{value.message}</p>}
    {linkable && (text.link
      ? <button type="button" className="mw-inspector-action" onClick={actions.onUnlinkText}><Unlink size={14} />Remove link</button>
      : <button type="button" className="mw-inspector-action" onClick={actions.onLinkText}><Link2 size={14} />Link accompanying text…</button>)}
    {item.source === 'folder' && <p className="mw-inspector-note">Text stays linked to its source. Extracted and generated text would carry their own labels.</p>}
  </section>;
}

function Single({ item, view, queue, outside, rootUnavailable, picture, text, actions }: {
  item: CollectionItem; view: Tab; queue: PreviewQueue; outside: boolean; rootUnavailable: boolean; picture: boolean; text: SourceTextState; actions: InspectorActions;
}) {
  const preview = usePreview(queue, item.id, item.previewUrl, 'selected');
  const refusal = preview?.state === 'failed' ? preview.refusal : undefined;
  const link = text.link;
  return <div className="mw-inspector-body">
    {outside && <p className="mw-inspector-outside" role="status">This source is outside the current filename filter. It stays selected.</p>}
    {!picture && <div className="mw-inspector-preview">
      {preview?.state === 'ready' ? <img src={preview.url} alt={item.name} /> : <p>{previewNote(item, preview?.state === 'failed', rootUnavailable, refusal) ?? 'Preparing preview…'}</p>}
      {preview?.state === 'ready' && rootUnavailable && <p className="mw-inspector-cached" role="status">Cached preview. The original is unavailable.</p>}
    </div>}
    <h3 className="mw-name" title={item.name}>{item.name}</h3>
    <p className="mw-inspector-kind">{itemMeta(item)}</p>
    <Tabs view={view} onView={actions.onView} />
    {view === 'text' ? <TextView item={item} text={text} actions={actions} /> : <>
      <dl>
        <dt>Kind</dt><dd>{kindLabel[item.kind]}</dd>
        <Measurement item={item} />
        <dt>File size</dt><dd>{fileSize(item.sizeBytes)}</dd>
        <dt>Location</dt><dd>{item.source === 'catalogue' ? 'Imported library' : item.folder || 'Top level of the opened folder'}</dd>
        <dt>Availability</dt><dd>{availabilityText(item, rootUnavailable, refusal)}</dd>
        {item.source === 'catalogue' && <><dt>Library state</dt><dd>{unknown(item.status)}</dd></>}
      </dl>
      {item.source === 'folder' && <p className="mw-source-badge"><ShieldCheck size={14} aria-hidden="true" />Original stays in its folder. Nothing has been copied or processed.</p>}
      {!picture && actions.onOpenPicture && <button type="button" className="mw-inspector-action primary" onClick={() => actions.onOpenPicture!(item.id)}>View picture and strip</button>}
      {item.source === 'catalogue' && actions.onOpenSource && <button type="button" className="mw-inspector-action" onClick={() => actions.onOpenSource!(item.id)}>Open in Media view</button>}
      {item.source === 'folder' && item.kind !== 'text' && item.kind !== 'unsupported' && <section className="mw-related" aria-label="Related material">
        <h4>Related material</h4>
        {link ? <>
          <button type="button" className="mw-related-link" onClick={() => actions.onView('text')}><span className="mw-name" title={link.text.name ?? undefined}>{link.text.name ?? 'Linked text'}</span><small>{link.text.locationName ?? ''}{link.text.folder ? ` / ${link.text.folder}` : ''}</small></button>
          <small>{link.availability === 'available' ? link.remembered ? 'Remembered association · freshly validated sources' : 'Linked by you · Not remembered after this folder or MultiWell closes' : link.availability === 'changed' ? 'Linked text changed after it was linked' : 'Linked text is not available'}</small>
        </> : <>
          <small>{text.linkError ?? 'No accompanying text is linked.'}</small>
          <button type="button" className="mw-inspector-action" onClick={actions.onLinkText}><Link2 size={14} />Link accompanying text…</button>
        </>}
      </section>}
    </>}
  </div>;
}

const plural = (count: number, one: string, many = one + 's') => `${count.toLocaleString('en-GB')} ${count === 1 ? one : many}`;
const KIND_NAMES: Record<CollectionItem['kind'], [string, string]> = { image: ['image', 'images'], audio: ['sound recording', 'sound recordings'], video: ['video', 'videos'],
  document: ['document', 'documents'], text: ['text file', 'text files'], unsupported: ['other file', 'other files'] };
const LISTED = 12;

/** The whole selection, named as a group: its count, kinds, known sizes and availability. */
function Aggregate({ items, hidden, rootUnavailable, view, actions }: { items: CollectionItem[]; hidden: number; rootUnavailable: boolean; view: Tab; actions: InspectorActions }) {
  const kinds = Object.entries(items.reduce<Record<string, number>>((counts, item) => ({ ...counts, [item.kind]: (counts[item.kind] ?? 0) + 1 }), {}))
    .map(([kind, count]) => plural(count, ...KIND_NAMES[kind as CollectionItem['kind']]));
  const sized = items.filter(item => item.sizeBytes !== null);
  const bytes = sized.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0);
  const unavailable = rootUnavailable ? items.filter(item => item.source === 'folder').length : items.filter(item => item.availability !== 'available').length;
  return <div className="mw-inspector-body">
    <h3>{plural(items.length, 'source')} selected</h3>
    <p className="mw-inspector-kind">{kinds.join(', ')}</p>
    <Tabs view={view} onView={actions.onView} />
    {view === 'text' ? <p className="mw-inspector-note">{plural(items.length, 'source')} selected. Text belongs to each source: select one source to read its own text.</p> : <>
      <dl>
        <dt>Scope</dt><dd>{plural(items.length, 'selected source')}{hidden ? `, ${hidden.toLocaleString('en-GB')} outside the filename filter` : ''}</dd>
        <dt>Kinds</dt><dd>{kinds.join(', ')}</dd>
        <dt>Total size</dt><dd>{sized.length ? fileSize(bytes) : 'Not reported'}{sized.length < items.length && sized.length ? ` (${plural(items.length - sized.length, 'size')} not reported)` : ''}</dd>
        <dt>Availability</dt><dd>{unavailable ? `${plural(unavailable, 'original')} unavailable` : 'All originals available'}</dd>
      </dl>
      <ul className="mw-aggregate-list" aria-label="Selected sources">
        {items.slice(0, LISTED).map(item => <li key={item.id} title={item.name}>{item.name}</li>)}
        {items.length > LISTED && <li className="mw-aggregate-more">and {plural(items.length - LISTED, 'more source')}</li>}
      </ul>
    </>}
    <button type="button" className="mw-inspector-action" onClick={actions.onClearSelection}>Clear selection</button>
  </div>;
}

/** Source inspection for the current selection; it is not mounted with no selection. One item
 *  shows its details or text; several show what the group actually contains. */
export function SourceInspector({ items, active, view, queue, outside, hidden = 0, rootUnavailable = false, picture = false, text, actions }: {
  items: CollectionItem[]; active: CollectionItem | null; view: Tab; queue: PreviewQueue; outside: boolean; hidden?: number; rootUnavailable?: boolean;
  picture?: boolean; text: SourceTextState; actions: InspectorActions;
}) {
  const many = items.length > 1;
  return <aside className="mw-browse-inspector" aria-label={many ? 'Selected sources' : 'Selected source'}>
    <header><h2>{many ? 'Selected sources' : 'Selected source'}</h2><button type="button" aria-label="Close inspector" onClick={actions.onClose}><X size={15} /></button></header>
    {many || !active ? <Aggregate items={items} hidden={hidden} rootUnavailable={rootUnavailable} view={view} actions={actions} />
      : <Single item={active} view={view} queue={queue} outside={outside} rootUnavailable={rootUnavailable} picture={picture} text={text} actions={actions} />}
  </aside>;
}
