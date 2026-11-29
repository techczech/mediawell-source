import { useEffect, useState } from 'react';
import { documentFormat, DocumentRefused } from '../../shared/document-read.mjs';
import { readPdfCover } from './document-reader';
import { browseApi } from './mediawell-browse-api';
import { STATE_CHECK_MS } from './mediawell-browse-controller';
import { PreviewRefused, type PreviewQueue, type PreviewResult } from './mediawell-browse-previews';
import type { CollectionItem } from './mediawell-browse-state';
import type { BrowseItemRef } from './mediawell-browse-types';

const COVER_MS = 8000;
const COVER_BYTES = 512 * 1024;
export const PDF_COVER_UNAVAILABLE = 'Cover could not be previewed';

async function checkSource(ref: BrowseItemRef, signal: AbortSignal) {
  let row;
  try { row = await browseApi.inspect(ref, signal); }
  catch { throw new PreviewRefused(409, PDF_COVER_UNAVAILABLE); }
  if (row.locationId !== ref.locationId || row.itemId !== ref.itemId || row.revision !== ref.revision || row.availability === 'changed')
    throw new PreviewRefused(409, 'Changed since listed');
  if (row.availability !== 'available')
    throw new PreviewRefused(409, row.availability === 'missing' ? 'Missing' : PDF_COVER_UNAVAILABLE);
}

async function loadCover(ref: BrowseItemRef, size: number, signal: AbortSignal) {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(COVER_MS)]);
  await checkSource(ref, stop);
  let blob;
  try { blob = await readPdfCover(ref, size, stop, COVER_MS); }
  catch (error) {
    if (error instanceof DocumentRefused && error.reason === 'password')
      throw new PreviewRefused(422, error.message);
    // A range can be refused if the file changed after the initial check.
    await checkSource(ref, stop);
    throw new PreviewRefused(422, PDF_COVER_UNAVAILABLE);
  }
  await checkSource(ref, stop);
  if (!blob || blob.size > COVER_BYTES) throw new PreviewRefused(422, PDF_COVER_UNAVAILABLE);
  return blob;
}

/** A cached cover is only shown after checking its source, and rechecked while the tile is in view. */
export function useFolderPdfCover(queue: PreviewQueue | undefined, item: CollectionItem) {
  const { id, locationId, revision, sizeBytes } = item;
  const key = queue && item.source === 'folder' && item.kind === 'document' && item.availability === 'available'
    && documentFormat(item.name) === 'pdf' && locationId && revision && sizeBytes !== null ? `${locationId}:${id}:${revision}` : null;
  const [settled, setSettled] = useState<{ queue: PreviewQueue; key: string; result: PreviewResult } | null>(null);
  useEffect(() => {
    setSettled(null);
    if (!queue || !key || !locationId || !revision || sizeBytes === null) return;
    const ref = { locationId, itemId: id, revision };
    const controller = new AbortController();
    let cancel = () => {};
    let timer: ReturnType<typeof setTimeout>;
    const report = (result: PreviewResult) => {
      if (controller.signal.aborted) return;
      setSettled({ queue, key, result });
      if (result.state === 'ready') timer = setTimeout(() => void recheck(), STATE_CHECK_MS);
    };
    const check = () => checkSource(ref, AbortSignal.any([controller.signal, AbortSignal.timeout(COVER_MS)]));
    const refused = (error: unknown) => {
      if (controller.signal.aborted) return;
      queue.forget(key);
      report({ state: 'failed', refusal: error instanceof PreviewRefused ? error.detail ?? PDF_COVER_UNAVAILABLE : PDF_COVER_UNAVAILABLE });
    };
    const recheck = async () => {
      try {
        await check();
        if (!controller.signal.aborted) timer = setTimeout(() => void recheck(), STATE_CHECK_MS);
      } catch (error) { refused(error); }
    };
    const start = async () => {
      try {
        if (queue.peek(key)) await check();
        if (!controller.signal.aborted) cancel = queue.request(key, signal => loadCover(ref, sizeBytes, signal), report);
      } catch (error) { refused(error); }
    };

    void start();
    return () => { controller.abort(); clearTimeout(timer); cancel(); };
  }, [queue, key, locationId, id, revision, sizeBytes]);
  return { wanted: key !== null, result: key && settled?.key === key && settled.queue === queue ? settled.result : null };
}
