import { useEffect, useRef, useState } from 'react';
import { openReader, type Reader } from './document-reader';
import { refOf } from './mediawell-browse-text';
import type { CollectionItem } from './mediawell-browse-state';
import type { Original } from './process-triage-queue';

/** A bounded preview of the named page through the same checked source reader as Files. */
function PagePreview({ item, page }: { item: CollectionItem; page: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<'opening' | 'shown' | 'unavailable'>('opening');
  useEffect(() => {
    const ref = refOf(item), target = canvas.current;
    if (!ref || item.sizeBytes === null || !target) { setState('unavailable'); return; }
    const stop = new AbortController();
    let reader: Reader | null = null;
    let cancel: (() => void) | undefined;
    void openReader(ref, item.sizeBytes, undefined, stop.signal).then(async opened => {
      if (stop.signal.aborted) { await opened.close(); return; }
      reader = opened;
      try {
        const drawing = opened.draw(page, target, 320);
        cancel = drawing.cancel;
        const drawn = await drawing.done;
        if (!stop.signal.aborted) setState(drawn ? 'shown' : 'unavailable');
      } finally {
        reader = null;
        await opened.close();
      }
    }).catch(() => { if (!stop.signal.aborted) setState('unavailable'); });
    return () => { stop.abort(); cancel?.(); if (reader) void reader.close(); };
  }, [item, page]);
  return <>
    <canvas ref={canvas} role="img" aria-label={`Page ${page}`} hidden={state !== 'shown'} />
    {state === 'unavailable' && <small>Page preview unavailable. Open the PDF to inspect it.</small>}
    {state === 'opening' && <small role="status">Opening page preview…</small>}
  </>;
}

export function ReadingSourcePreview({ source, page }: { source: Original | null; page?: number | null }) {
  if (page != null) {
    return source?.item ? <PagePreview key={`${source.item.id}:${source.item.revision}:${page}`} item={source.item} page={page} /> : null;
  }
  return source?.previewUrl ? <img src={source.previewUrl} alt="" /> : null;
}
