// Session-only previews of figures as they appear on a checked PDF page.
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import { DOCUMENT_LIMITS, type OpenDocument } from '../../shared/document-read.mjs';
import { startPdfPreviewWorker } from './document-preview-worker';

type Box = { left: number; top: number; right: number; bottom: number };
type Point = readonly [number, number];

export type PdfFigure = {
  page: number;
  number: number;
  bounds: Box;
  image: string;
  context: string;
};

const FIGURES_PER_PAGE = 48;
const PREVIEW_EDGE = 256;
const PAGE_EDGE = 1400;

function boxOf(points: Point[]): Box {
  const xs = points.map(([x]) => x), ys = points.map(([, y]) => y);
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
}

// PDF.js records three corners per image in fractions of the rendered page.
// Take the visible bounds of all four, including after rotation or skew.
function imageBounds(coords: ArrayLike<number>, index: number): Box | null {
  const [x, y, x2, y2, x3, y3] = Array.from({ length: 6 }, (_, i) => coords[index + i]);
  if (![x, y, x2, y2, x3, y3].every(Number.isFinite)) return null;
  const box = boxOf([[x, y], [x2, y2], [x3, y3], [x2 + x3 - x, y2 + y3 - y]]);
  const clipped = { left: Math.max(0, box.left), top: Math.max(0, box.top),
    right: Math.min(1, box.right), bottom: Math.min(1, box.bottom) };
  return clipped.right > clipped.left && clipped.bottom > clipped.top ? clipped : null;
}

function crop(paper: HTMLCanvasElement, box: Box): string {
  const left = Math.floor(box.left * paper.width), top = Math.floor(box.top * paper.height);
  const width = Math.ceil(box.right * paper.width) - left, height = Math.ceil(box.bottom * paper.height) - top;
  const scale = Math.min(1, PREVIEW_EDGE / Math.max(width, height));
  const preview = document.createElement('canvas');
  preview.width = Math.max(1, Math.round(width * scale));
  preview.height = Math.max(1, Math.round(height * scale));
  try {
    preview.getContext('2d')!.drawImage(paper, left, top, width, height, 0, 0, preview.width, preview.height);
    return preview.toDataURL('image/jpeg', .82);
  } finally { preview.width = preview.height = 0; }
}

function textBox(item: TextItem, point: (x: number, y: number) => Point): Box {
  const [a, b, c, d, x, y] = item.transform;
  const across = item.width / (Math.hypot(a, b) || 1), up = item.height / (Math.hypot(c, d) || 1);
  return boxOf([point(x, y), point(x + a * across, y + b * across), point(x + c * up, y + d * up),
    point(x + a * across + c * up, y + b * across + d * up)]);
}

function near(box: Box, words: { box: Box; text: string }[], width: number, height: number): string {
  return words.map(({ box: word, text }, order) => ({
    order, text,
    distance: Math.hypot(Math.max(0, box.left * width - word.right, word.left - box.right * width),
      Math.max(0, box.top * height - word.bottom, word.top - box.bottom * height)),
  })).filter(word => word.distance <= 80)
    .sort((a, b) => a.distance - b.distance).slice(0, 3)
    .sort((a, b) => a.order - b.order).map(word => word.text).join(' ').trim();
}

type Pdfjs = typeof import('pdfjs-dist');
type Preview = { controller: AbortController; opened: Promise<OpenDocument>; dispose: () => void };

/** Keep the checked preview open between draws while the figure panel is open. */
export function pdfFigurePreviews(
  pdfjs: Pdfjs,
  open: (signal: AbortSignal, worker: InstanceType<Pdfjs['PDFWorker']>) => Promise<OpenDocument>,
) {
  let current: Preview | undefined;
  const release = (preview = current) => {
    if (!preview || preview !== current) return;
    current = undefined;
    preview.controller.abort();
    preview.dispose();
  };

  const start = (): Preview => {
    const controller = new AbortController();
    const { worker, close } = startPdfPreviewWorker(pdfjs);
    const preview = { controller, opened: open(controller.signal, worker), dispose: close };
    void preview.opened.then(document => {
      // PDF.js can fail after a draw, for example if its cache cleanup stalls.
      void document.fatal.then(() => release(preview));
    }, () => release(preview));
    return preview;
  };

  const read = async (number: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    const preview = current ??= start();
    const stop = AbortSignal.any([signal, preview.controller.signal, AbortSignal.timeout(DOCUMENT_LIMITS.pageMs)]);
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => {
        reject(stop.reason);
        // Pending worker replies cannot be relied on to release a superseded draw.
        release(preview);
      };
      stop.addEventListener('abort', cancel, { once: true });
    });
    const draw = preview.opened.then(document => collectFigures(document, number, pdfjs.AnnotationMode.DISABLE, stop));
    try { return await Promise.race([draw, cancelled]); }
    catch (error) { release(preview); throw error; }
    finally { stop.removeEventListener('abort', cancel); }
  };
  return { read, close: () => release() };
}

function collectFigures(reader: OpenDocument, number: number, annotationMode: number, signal: AbortSignal) {
  return reader.withPage(number, async page => {
    if (signal.aborted) return { figures: [], limited: false };
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(2, PAGE_EDGE / Math.max(base.width, base.height)) });
    const paper = document.createElement('canvas');
    paper.width = Math.max(1, Math.ceil(viewport.width));
    paper.height = Math.max(1, Math.ceil(viewport.height));
    const render = page.render({ canvas: paper, viewport, annotationMode, recordImages: true });
    const cancel = () => render.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await reader.bounded(render.promise);
      if (signal.aborted) return { figures: [], limited: false };
      const coords: ArrayLike<number> = page.imageCoordinates ?? [];
      const boxes: Box[] = [];
      let limited = false;
      for (let i = 0; i + 5 < coords.length; i += 6) {
        const bounds = imageBounds(coords, i);
        if (!bounds) continue;
        if (boxes.length === FIGURES_PER_PAGE) { limited = true; break; }
        boxes.push(bounds);
      }
      if (!boxes.length) return { figures: [], limited };
      const content = await reader.content(page);
      if (signal.aborted) return { figures: [], limited: false };
      const words = content.items.filter(item => item.str.trim()).map(item => ({
        box: textBox(item, (x, y) => base.convertToViewportPoint(x, y) as [number, number]),
        text: item.str.trim().replace(/\s+/g, ' ').slice(0, 240),
      }));
      const figures = boxes.map((bounds, index): PdfFigure => ({
        page: number, number: index + 1, bounds, image: crop(paper, bounds),
        context: near(bounds, words, base.width, base.height),
      }));
      return { figures, limited };
    } finally {
      signal.removeEventListener('abort', cancel);
      paper.width = paper.height = 0;
    }
  });
}
