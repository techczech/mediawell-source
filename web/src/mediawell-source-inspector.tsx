import { PanelRight, X } from 'lucide-react';
import { fileSize, type CollectionItem } from './mediawell-browse-state';
import { PreviewQueue } from './mediawell-browse-previews';
import { itemMeta, kindLabel, previewNote, usePreview } from './mediawell-source-grid';

const unknown = (value: string | number | null | undefined, text?: string) => value === null || value === undefined || value === '' ? 'Not reported' : text ?? String(value);

/** Minimal source inspection for one item: the checked preview and the known metadata.
 *  Aggregate and text views belong to the inspector ticket; nothing is invented here. */
export function SourceInspector({ item, queue, outside, onClose, onOpenSource }: {
  item: CollectionItem | null; queue: PreviewQueue; outside: boolean; onClose: () => void; onOpenSource?: (id: string) => void;
}) {
  const preview = usePreview(queue, item?.id ?? '', item?.previewUrl ?? null);
  return <aside className="mw-browse-inspector" aria-label="Selected source">
    <header><h2>Selected source</h2><button type="button" aria-label="Close inspector" onClick={onClose}><X size={15} /></button></header>
    {!item ? <p className="mw-inspector-empty"><PanelRight size={20} aria-hidden="true" />Select a source to see its details.</p> : <div className="mw-inspector-body">
      {outside && <p className="mw-inspector-outside" role="status">This source is outside the current filename filter. It stays selected.</p>}
      <div className="mw-inspector-preview">
        {preview?.state === 'ready' ? <img src={preview.url} alt={item.name} /> : <p>{previewNote(item, preview?.state === 'failed') ?? 'Preparing preview…'}</p>}
      </div>
      <h3 title={item.name}>{item.name}</h3>
      <p className="mw-inspector-kind">{itemMeta(item)}</p>
      <dl>
        <dt>Kind</dt><dd>{kindLabel[item.kind]}</dd>
        {item.kind === 'image' && <><dt>Dimensions</dt><dd>{item.width && item.height ? `${item.width.toLocaleString('en-GB')} × ${item.height.toLocaleString('en-GB')} pixels` : 'Not reported'}</dd></>}
        {(item.kind === 'audio' || item.kind === 'video') && <><dt>Length</dt><dd>{unknown(item.duration, `${Math.round(item.duration ?? 0)} seconds`)}</dd></>}
        <dt>File size</dt><dd>{fileSize(item.sizeBytes)}</dd>
        <dt>Location</dt><dd>{item.source === 'catalogue' ? 'Imported library' : item.folder || 'Top level of the opened folder'}</dd>
        <dt>Availability</dt><dd>{item.availability === 'available' ? 'Original available' : previewNote(item, false)}</dd>
        {item.source === 'catalogue' && <><dt>Library state</dt><dd>{unknown(item.status)}</dd></>}
      </dl>
      {item.source === 'catalogue' && onOpenSource && <button type="button" className="mw-inspector-action" onClick={() => onOpenSource(item.id)}>Open in Media view</button>}
      {item.source === 'folder' && <p className="mw-inspector-note">Original stays in its folder. Nothing has been copied or processed.</p>}
    </div>}
  </aside>;
}
