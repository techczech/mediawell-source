import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { documentFormat } from '../../shared/document-read.mjs';
import { File, FileText, Film, Image as ImageIcon, Music } from 'lucide-react';
import type { CollectionItem } from './mediawell-browse-state';
import { PreviewQueue, type PreviewPriority, type PreviewResult } from './mediawell-browse-previews';
import { PDF_COVER_UNAVAILABLE, useFolderPdfCover } from './folder-pdf-cover';
import { anchorAt, columnsFor, scrollToIndex, topFor, windowRange, type Geometry } from './mediawell-browse-window';
import type { GalleryPosition } from './mediawell-browse-state';
import { stamp } from './session-types';

export const CARD = { image: 150, caption: 58, gap: 12, minWidth: 190 } as const;
const ROW = CARD.image + CARD.caption;
const MAX_COLUMNS = 6;

export const kindLabel: Record<CollectionItem['kind'], string> = { image: 'Image', audio: 'Audio', video: 'Video', document: 'Document', text: 'Text file', unsupported: 'Unsupported file' };
const AVAILABILITY: Record<CollectionItem['availability'], string> = { offline: 'Offline · saved preview only', available: '', changed: 'Changed since listed', missing: 'Missing', unreadable: 'Cannot be read safely' };

/** Length of timed media in words a person reads ("18 minutes 32 seconds"). */
export function durationText(seconds: number): string {
  const total = Math.round(seconds), hours = Math.floor(total / 3600), minutes = Math.floor(total / 60) % 60, rest = total % 60;
  const part = (value: number, unit: string) => value ? `${value} ${unit}${value === 1 ? '' : 's'}` : '';
  return [part(hours, 'hour'), part(minutes, 'minute'), part(rest, 'second')].filter(Boolean).join(' ') || '0 seconds';
}

/** One line under a card: images say their pixel size, timed media their length, nothing else invents one. */
export const itemMeta = (item: CollectionItem): string => {
  const dims = item.kind === 'image' && item.width && item.height ? ` · ${item.width.toLocaleString('en-GB')} × ${item.height.toLocaleString('en-GB')}` : '';
  const length = (item.kind === 'audio' || item.kind === 'video') && item.duration !== null ? ` · ${durationText(item.duration)}` : '';
  return `${kindLabel[item.kind]}${dims}${length}`;
};

/** Why there is no picture, in plain words; null when a picture is expected. */
export function previewNote(item: CollectionItem, failed: boolean, rootUnavailable = false, refusal?: string): string | null {
  if (item.availability === 'offline' && item.previewUrl && !failed) return null;
  if (item.availability !== 'available') return AVAILABILITY[item.availability];
  if (rootUnavailable) return 'Folder unavailable';
  if (refusal) return refusal;
  if (item.kind === 'image') return failed || item.previewState === 'failed' ? 'Preview could not be made' : item.previewState === 'unsupported' ? 'No preview for this image type' : null;
  if (item.kind === 'document') return documentFormat(item.name) ? 'Opens in the document reader' : 'No reader for this kind of document yet';
  if (item.kind === 'text') return 'Text file';
  return 'No preview yet';
}

function Glyph({ kind }: { kind: CollectionItem['kind'] }) {
  const Icon = kind === 'image' ? ImageIcon : kind === 'audio' ? Music : kind === 'video' ? Film : kind === 'document' || kind === 'text' ? FileText : File;
  return <Icon size={30} aria-hidden="true" />;
}

/** An inspector can change sources before the previous effect cleans up. Only show this queue's answer for this source. */
export function usePreview(queue: PreviewQueue, id: string, url: string | null, priority?: PreviewPriority) {
  const key = url ? id + url : null;
  const [settled, setSettled] = useState<{ queue: PreviewQueue; key: string; result: PreviewResult } | null>(null);
  useEffect(() => {
    setSettled(null);
    if (!url || !key) return;
    return queue.request(key, url, result => setSettled({ queue, key, result }), priority);
  }, [queue, key, url, priority]);
  if (!key) return null;
  return settled?.queue === queue && settled.key === key ? settled.result : queue.peek(key);
}

/** What a click on a card asks for: Command toggles, Shift extends a range, a plain click selects. */
export type CardClick = { id: string; toggle: boolean; extend: boolean };

function Card({ item, queue, covers, selected, active, tab, rootUnavailable, length, caption, onClick, onOpen }: {
  item: CollectionItem; queue: PreviewQueue; covers?: PreviewQueue; selected: boolean; active: boolean; tab: boolean; rootUnavailable: boolean; length: boolean;
  caption: string | null; onClick: (click: CardClick) => void; onOpen: (id: string) => void;
}) {
  const picture = usePreview(queue, item.id, item.previewUrl);
  const cover = useFolderPdfCover(covers, item);
  const preview = cover.wanted ? cover.result : picture;
  // A picture the browser cannot decode or is not allowed to show falls back to the placeholder, never the broken-image glyph.
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const shown = preview?.state === 'ready' && preview.url !== brokenUrl ? preview : null;
  const failed = preview?.state === 'failed' || (preview?.state === 'ready' && !shown);
  const refusal = preview?.state === 'failed' ? preview.refusal : undefined;
  const note = shown || (cover.wanted && !preview) ? null
    : previewNote(item, failed, rootUnavailable, refusal ?? (cover.wanted && failed ? PDF_COVER_UNAVAILABLE : undefined));
  return <button
    type="button" className={`mw-tile${selected ? ' selected' : ''}${active ? ' active' : ''}`} data-id={item.id} aria-pressed={selected} tabIndex={tab ? 0 : -1}
    style={{ height: ROW }} title={item.name}
    onClick={event => onClick({ id: item.id, toggle: event.metaKey, extend: event.shiftKey && !event.metaKey })}
    onDoubleClick={event => { if (!event.metaKey && !event.shiftKey) onOpen(item.id); }}>
    <span className="mw-tile-art" style={{ height: CARD.image }}>
      {shown ? <img className={cover.wanted ? "mw-pdf-cover" : undefined} src={shown.url} alt="" draggable={false} onError={() => setBrokenUrl(shown.url)} /> : <span className="mw-tile-placeholder">
        <Glyph kind={item.kind} />
        {note && <small>{note}</small>}
        {!note && (item.previewUrl || cover.wanted) && <small>Preparing preview…</small>}
      </span>}
      {length && (item.kind === 'audio' || item.kind === 'video') && item.duration !== null && <span className="mw-tile-length">{stamp(item.duration)}</span>}
    </span>
    <strong>{item.name}</strong>
    <small>{caption ?? <>{itemMeta(item)}{item.status && item.status !== 'indexed' ? ` · ${item.status}` : ''}</>}</small>
  </button>;
}

export type GridPosition = {
  /** Where to return to when the gallery mounts (after Picture and strip), or null. */
  restore: GalleryPosition | null;
  queryRevision: string;
  /** Receives the first item in view as the person scrolls; kept outside rendering. */
  report: (anchorId: string | null, offset: number) => void;
};

export function SourceGrid({ items, selectedIds, activeId, queue, covers, onClick, onMove, onOpen, onClear, label, rootUnavailable = false, position, lengthBadge = false, caption, onShown }: {
  items: CollectionItem[]; selectedIds: readonly string[]; activeId: string | null; queue: PreviewQueue; covers?: PreviewQueue;
  onClick: (click: CardClick) => void; onMove: (id: string, extend: boolean) => void; onOpen: (id: string) => void; onClear: () => void;
  label: string; rootUnavailable?: boolean; position?: GridPosition; lengthBadge?: boolean;
  /** A caption in place of the tile's own line (a vault's record state), or null to keep it. */
  caption?: (item: CollectionItem) => string | null;
  /** The tiles mounted now, each time that changes: what a caption needs read. */
  onShown?: (items: CollectionItem[]) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ width: 900, height: 600, measured: false });
  const [top, setTop] = useState(0);
  const restored = useRef(false);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => setBox({ width: Math.max(200, element.clientWidth - 32), height: element.clientHeight || 600, measured: true });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const columns = Math.min(MAX_COLUMNS, columnsFor(box.width, CARD.minWidth, CARD.gap));
  const geometry: Geometry = { columns, rowHeight: ROW, gap: CARD.gap };
  const range = windowRange(items.length, geometry, top, box.height);
  const mounted = items.slice(range.start, range.end);
  const inView = covers && box.measured ? windowRange(items.length, geometry, top, box.height, 0) : null;
  const mountedIds = mounted.map(item => item.id).join(' ');
  useEffect(() => { onShown?.(mounted); }, [mountedIds, onShown]); // eslint-disable-line react-hooks/exhaustive-deps
  const selected = new Set(selectedIds);
  const activeIndex = activeId ? items.findIndex(item => item.id === activeId) : -1;

  // Returning from Picture and strip: the remembered first item and offset under the same filter
  // and sort, found by id; then the active item is brought into view if it moved off screen.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || restored.current || !box.measured) return;
    restored.current = true;
    const restore = position?.restore;
    const at = restore?.anchorId ? items.findIndex(item => item.id === restore.anchorId) : -1;
    let next = at >= 0 ? topFor(at, restore!.queryRevision === position!.queryRevision ? restore!.offset : 0, geometry) : element.scrollTop;
    if (at < 0 && activeIndex >= 0) next = scrollToIndex(activeIndex, geometry, next, element.clientHeight || box.height);
    element.scrollTop = next;
    setTop(element.scrollTop);
  }, [box.measured, columns]); // eslint-disable-line react-hooks/exhaustive-deps

  // A restored viewport wins on mount; subsequent keyboard moves reveal the new item.
  const previouslyActive = useRef(activeId);
  useEffect(() => {
    if (previouslyActive.current === activeId) return;
    previouslyActive.current = activeId;
    const element = scroller.current;
    if (!element || activeIndex < 0 || !restored.current) return;
    const next = scrollToIndex(activeIndex, geometry, element.scrollTop, element.clientHeight || box.height);
    if (next !== element.scrollTop) element.scrollTop = next;
  }, [activeIndex, columns]); // eslint-disable-line react-hooks/exhaustive-deps

  // Opening an adjacent panel changes the column count without necessarily firing scroll.
  // Capture the visible identity in the measured geometry, not the previous grid's columns.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !box.measured || !restored.current) return;
    const at = anchorAt(element.scrollTop, geometry);
    position?.report(items[Math.min(at.index, items.length - 1)]?.id ?? null, at.offset);
  }, [columns, box.measured, items]);

  function scrolled(event: React.UIEvent<HTMLDivElement>) {
    const scrollTop = event.currentTarget.scrollTop;
    setTop(scrollTop);
    const at = anchorAt(scrollTop, geometry);
    position?.report(items[Math.min(at.index, items.length - 1)]?.id ?? null, at.offset);
  }

  function key(event: React.KeyboardEvent) {
    if ((event.target as HTMLElement).closest('input,textarea,select')) return;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
    if (event.key === 'Escape') { event.preventDefault(); onClear(); return; }
    if (!items.length || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'Enter' && activeIndex >= 0) { event.preventDefault(); onOpen(items[activeIndex].id); return; }
    let next: number | null = null;
    if (step !== undefined) next = activeIndex < 0 ? 0 : Math.min(items.length - 1, Math.max(0, activeIndex + step));
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    if (next === null) return;
    event.preventDefault();
    onMove(items[next].id, event.shiftKey);
    requestAnimationFrame(() => scroller.current?.querySelector<HTMLElement>(`[data-id="${items[next!].id}"]`)?.focus());
  }

  const tabId = activeIndex >= 0 ? activeId : items[range.start]?.id;
  return <div ref={scroller} className="mw-gallery-scroll" onScroll={scrolled} onKeyDown={key} role="group" aria-label={label}>
    <div className="mw-gallery-spacer" style={{ height: range.totalHeight, paddingTop: range.padTop }}>
      <div className="mw-gallery-grid" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gap: CARD.gap }} data-mounted={mounted.length}>
        {mounted.map((item, index) => <Card key={item.id} item={item} queue={queue}
          covers={inView && range.start + index >= inView.start && range.start + index < inView.end ? covers : undefined} selected={selected.has(item.id)} active={item.id === activeId} tab={item.id === tabId}
          rootUnavailable={rootUnavailable} length={lengthBadge} caption={caption?.(item) ?? null} onClick={onClick} onOpen={onOpen} />)}
      </div>
    </div>
  </div>;
}
