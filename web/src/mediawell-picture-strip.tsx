// Picture and strip: the active source at a useful size above a strip of the current browse
// result. The strip, Previous/Next and the gallery share one visible ordering and one selection
// (mediawell-browse-state); this view keeps no selection of its own. Pictures are the engine's
// checked previews (at most 1,024 pixels); documents, recordings and other files are named
// truthfully, with no simulated reader or player.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, FileWarning } from 'lucide-react';
import type { CollectionItem } from './mediawell-browse-state';
import type { PreviewQueue } from './mediawell-browse-previews';
import { itemMeta, previewNote, usePreview, type CardClick } from './mediawell-source-grid';

export const STRIP = { thumb: 112, gap: 8, overscan: 4, maxMounted: 60 } as const;
const PITCH = STRIP.thumb + STRIP.gap;

/** Strip items [start, end) to mount for a horizontal scroll position; never more than the cap. */
export function stripRange(count: number, scrollLeft: number, width: number) {
  const start = Math.max(0, Math.floor(scrollLeft / PITCH) - STRIP.overscan);
  const end = Math.min(count, Math.max(start, Math.ceil((scrollLeft + width) / PITCH) + STRIP.overscan), start + STRIP.maxMounted);
  return { start, end, padLeft: start * PITCH, total: count ? count * PITCH - STRIP.gap : 0 };
}

const NO_PICTURE: Partial<Record<CollectionItem['kind'], string>> = {
  document: 'No reader for documents yet. The original stays where it is.',
  audio: 'Playback is not part of this view yet. The original stays where it is.',
  video: 'Playback is not part of this view yet. The original stays where it is.',
  text: 'This is a text file. Read it in the inspector’s Text tab.',
  unsupported: 'MultiWell has no view for this kind of file.',
};

export function Picture({ item, queue, rootUnavailable, onReopen, overlay }: { item: CollectionItem; queue: PreviewQueue; rootUnavailable: boolean; onReopen?: () => void; overlay?: PictureOverlay }) {
  const [attempt, setAttempt] = useState(0);
  return <PictureAttempt key={`${item.id}:${attempt}`} item={item} queue={queue} rootUnavailable={rootUnavailable} overlay={overlay} onRetry={() => setAttempt(value => value + 1)} onReopen={onReopen} />;
}

type PictureOverlay = (image: HTMLImageElement | null) => ReactNode;

function PictureAttempt({ item, queue, rootUnavailable, onRetry, onReopen, overlay }: { item: CollectionItem; queue: PreviewQueue; rootUnavailable: boolean; onRetry: () => void; onReopen?: () => void; overlay?: PictureOverlay }) {
  const preview = usePreview(queue, item.id, item.previewUrl, 'selected');
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  if (preview?.state === 'ready') return <figure className="mw-picture-figure">
    <img ref={overlay ? setImage : undefined} src={preview.url} alt={item.name} draggable={false} />
    {overlay?.(image)}
    {rootUnavailable && <figcaption className="mw-picture-cached" role="status">Cached preview. The original is unavailable while its folder is unavailable.</figcaption>}
  </figure>;
  const unreadable = item.availability !== 'available' || rootUnavailable || preview?.state === 'failed' || (item.kind === 'image' && item.previewState === 'failed');
  if (item.kind === 'image' && unreadable) {
    const reason = previewNote(item, preview?.state === 'failed', rootUnavailable, preview?.state === 'failed' ? preview.refusal : undefined);
    return <div className="mw-picture-error" role="alert">
      <FileWarning size={30} aria-hidden="true" />
      <h2>Preview unavailable</h2>
      <p>{reason ?? 'The original could not be read.'} No file was changed.</p>
      <div className="mw-picture-error-actions">
        <button type="button" onClick={onRetry}>Try again</button>
        {onReopen && (rootUnavailable || item.availability !== 'available') && <button type="button" onClick={onReopen}>Open folder again…</button>}
      </div>
    </div>;
  }
  if (item.kind === 'image') return <p className="mw-picture-note" role="status">{item.previewUrl ? 'Preparing preview…' : previewNote(item, false, rootUnavailable) ?? 'No preview for this picture.'}</p>;
  return <p className="mw-picture-note" role="status">{item.availability !== 'available' ? `${previewNote(item, false)}. ` : ''}{NO_PICTURE[item.kind]}</p>;
}

function Thumb({ item, queue, selected, active, rootUnavailable, onClick }: { item: CollectionItem; queue: PreviewQueue; selected: boolean; active: boolean; rootUnavailable: boolean; onClick: (click: CardClick) => void }) {
  const preview = usePreview(queue, item.id, item.previewUrl);
  return <button type="button" className={`mw-strip-thumb${selected ? ' selected' : ''}${active ? ' active' : ''}`} data-id={item.id} aria-label={item.name} aria-pressed={selected} aria-current={active ? 'true' : undefined}
    title={`${item.name} · ${itemMeta(item)}`} style={{ width: STRIP.thumb }} tabIndex={active ? 0 : -1}
    onClick={event => onClick({ id: item.id, toggle: event.metaKey, extend: event.shiftKey && !event.metaKey })}>
    {preview?.state === 'ready' ? <img src={preview.url} alt="" draggable={false} /> : <span>{rootUnavailable || item.availability !== 'available' ? 'Unavailable' : item.kind === 'image' ? '' : itemMeta(item)}</span>}
    <small>{item.name}</small>
  </button>;
}

/** The strip of neighbours: only the thumbnails near the scroll position are mounted, and the active one stays in view. */
export function Strip({ items, active, selectedIds, queue, rootUnavailable, onClick, className, empty }: {
  items: CollectionItem[]; active: CollectionItem; selectedIds: readonly string[]; queue: PreviewQueue; rootUnavailable: boolean;
  onClick: (click: CardClick) => void; className?: string; empty?: string;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ left: 0, width: 900 });
  const index = items.findIndex(item => item.id === active.id);
  const range = stripRange(items.length, scroll.left, scroll.width);
  const selected = new Set(selectedIds);

  useLayoutEffect(() => {
    const element = strip.current;
    if (!element) return;
    const measure = () => setScroll({ left: element.scrollLeft, width: element.clientWidth || 900 });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // The active source stays in view in the strip.
  useEffect(() => {
    const element = strip.current;
    if (!element || index < 0) return;
    const left = index * PITCH, right = left + STRIP.thumb;
    if (left < element.scrollLeft) element.scrollLeft = left;
    else if (right > element.scrollLeft + element.clientWidth) element.scrollLeft = right - element.clientWidth;
    setScroll({ left: element.scrollLeft, width: element.clientWidth || 900 });
  }, [index]);
  return <div ref={strip} className={className ?? 'mw-strip'} aria-label="Source strip" onScroll={event => setScroll({ left: event.currentTarget.scrollLeft, width: event.currentTarget.clientWidth || 900 })}>
    {items.length ? <div className="mw-strip-track" style={{ width: range.total, paddingLeft: range.padLeft }} data-mounted={range.end - range.start}>
      {items.slice(range.start, range.end).map(item => <Thumb key={item.id} item={item} queue={queue} selected={selected.has(item.id)} active={item.id === active.id} rootUnavailable={rootUnavailable} onClick={onClick} />)}
    </div> : <p className="mw-strip-empty">{empty ?? 'No matching filenames. The selected source stays selected.'}</p>}
  </div>;
}

export function PictureStrip({ items, active, selectedIds, queue, outside, rootUnavailable, onClick, onStep, onGallery, onReopen }: {
  items: CollectionItem[]; active: CollectionItem; selectedIds: readonly string[]; queue: PreviewQueue; outside: boolean; rootUnavailable: boolean;
  onClick: (click: CardClick) => void; onStep: (delta: number) => void; onGallery: () => void; onReopen?: () => void;
}) {
  const view = useRef<HTMLDivElement>(null);
  const index = items.findIndex(item => item.id === active.id);
  // Focus lands in the picture view so arrow keys and Escape act on it at once.
  useEffect(() => { if (!view.current?.contains(document.activeElement)) view.current?.focus({ preventScroll: true }); }, []);

  function key(event: React.KeyboardEvent) {
    if ((event.target as HTMLElement).closest('input,textarea,select,[role=dialog]') || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') { event.preventDefault(); onStep(-1); }
    else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') { event.preventDefault(); onStep(1); }
    else if (event.key === 'Escape') { event.preventDefault(); onGallery(); }
  }

  const position = index >= 0 ? `${(index + 1).toLocaleString('en-GB')} of ${items.length.toLocaleString('en-GB')}` : outside ? 'Outside filename results' : `${items.length.toLocaleString('en-GB')} in view`;
  return <div ref={view} className="mw-picture-view" tabIndex={-1} onKeyDown={key} role="group" aria-label="Picture and strip">
    <div className="mw-picture-toolbar">
      <button type="button" aria-label="Previous source" onClick={() => onStep(-1)} disabled={!items.length || index === 0}><ChevronLeft size={16} /></button>
      <span className="mw-picture-position" aria-live="polite">{position}</span>
      <button type="button" aria-label="Next source" onClick={() => onStep(1)} disabled={!items.length || index === items.length - 1}><ChevronRight size={16} /></button>
      <span className="mw-picture-file" title={active.name}>{active.name}</span>
      <span className="mw-picture-meta">{itemMeta(active)}</span>
    </div>
    <div className="mw-picture-canvas"><Picture item={active} queue={queue} rootUnavailable={rootUnavailable} onReopen={onReopen} /></div>
    <Strip items={items} active={active} selectedIds={selectedIds} queue={queue} rootUnavailable={rootUnavailable} onClick={onClick} />
  </div>;
}
