// The window's half of the document seam: PDF.js in its worker, drawing one source read through the checked reader.
// shared/document-read.mjs owns the rules (what is opened, how, under which limits); this file adds what only a window
// can do: a page on a canvas, its text layer and thumbnails. It holds no path and no URL of the source.
import { DERIVED_FORMATS, DocumentRefused, documentFormat, openPdf, openTextDocument, untilPrepared, type OpenDocument, type OpenTextDocument } from '../../shared/document-read.mjs';
import { withPdfPreviewWorker } from './document-preview-worker';
import { readPdfFigures, type PdfFigure } from './document-figures';
import { browseApi } from './mediawell-browse-api';
import type { BrowseItemRef, BrowsePrepared } from './mediawell-browse-types';

const CANVAS_PIXELS = 16_000_000;
const CANVAS_EDGE = 8192;
const THUMB_WIDTH = 176;
const THUMBS_KEPT = 256;

type Pdfjs = typeof import('pdfjs-dist');
let library: Promise<Pdfjs> | null = null;
/** Loaded on first use: the app's first screens do not carry PDF.js. Its worker and data files sit beside the build (vite.pdfjs.ts). */
const pdfjs = () => library ??= import('pdfjs-dist').then(loaded => { loaded.GlobalWorkerOptions.workerSrc = new URL('pdfjs/pdf.worker.min.mjs', document.baseURI).href; return loaded; });

const decoded = (data: string) => {
  const raw = atob(data), bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
  return bytes;
};

/** The largest scale at or below `wanted` that keeps a page of this size inside the canvas limits. */
export const boundedScale = (width: number, height: number, wanted: number) =>
  Math.min(wanted, Math.sqrt(CANVAS_PIXELS / (width * height)), CANVAS_EDGE / Math.max(width, height));

function checkedPdf(library: Pdfjs, ref: BrowseItemRef, size: number, password?: string, made = false) {
  const assets = new URL('pdfjs/', document.baseURI).href;
  const options = {
    standardFontDataUrl: `${assets}standard_fonts/`, cMapUrl: `${assets}cmaps/`, cMapPacked: true, iccUrl: `${assets}iccs/`, wasmUrl: `${assets}wasm/`,
  };
  return (signal: AbortSignal, worker?: InstanceType<Pdfjs['PDFWorker']>) => openPdf({
    pdfjs: library, size, password, signal, options: worker ? { ...options, worker } : options,
    read: async (offset, length) => decoded((await (made
      ? browseApi.derived(ref, 'pdf', offset, length, signal)
      : browseApi.read(ref, offset, length, signal))).data),
  });
}

function thumbnailBlob(opened: OpenDocument, number: number, edge?: number) {
  return opened.withPage(number, async page => {
    const base = page.getViewport({ scale: 1 });
    const fit = edge ? edge / Math.max(base.width, base.height) : THUMB_WIDTH / base.width;
    const viewport = page.getViewport({ scale: boundedScale(base.width, base.height, fit) });
    const paper = document.createElement('canvas');
    paper.width = Math.max(1, Math.floor(viewport.width)); paper.height = Math.max(1, Math.floor(viewport.height));
    const render = page.render({ canvas: paper, viewport });
    try {
      await opened.bounded(render.promise);
      return await opened.bounded(new Promise<Blob | null>(resolve => paper.toBlob(resolve, 'image/jpeg', .8)));
    } finally {
      render.cancel();
      paper.width = paper.height = 0;
    }
  });
}

/** The first page through the native PDF reader, without a password prompt or a prepared form. */
export async function readPdfCover(ref: BrowseItemRef, size: number, signal: AbortSignal, timeout: number) {
  const library = await pdfjs();
  const open = checkedPdf(library, ref, size);
  return withPdfPreviewWorker(library, signal, timeout, async (stop, worker) => {
    const opened = await open(stop, worker);
    try { return await thumbnailBlob(opened, 1, THUMB_WIDTH); }
    finally { await opened.close(); }
  });
}

export type Reader = OpenDocument & {
  /** Draws one page into `canvas` at `width` CSS pixels. `drawn.cancel()` stops it; a cancelled draw never settles as a failure. */
  draw(number: number, canvas: HTMLCanvasElement, width: number): { done: Promise<boolean>; cancel: () => void };
  /** Puts the page's selectable words, at `width` CSS pixels, into `slot`, whole and only if `signal` has not fired by then. */
  textLayer(number: number, slot: HTMLElement, width: number, signal: AbortSignal): Promise<void>;
  /** A small picture of a page. `wanted` is asked again at the page's turn, so pages scrolled past are skipped. */
  thumbnail(number: number, wanted: () => boolean): Promise<string | null>;
  figures(number: number, signal: AbortSignal): Promise<{ figures: PdfFigure[]; limited: boolean }>;
};

/** `signal` stops the reading, while it opens too: its requests end and its worker goes. With `made`, the PDF read is the one
 *  the engine made of this file, not the file. */
export async function openReader(ref: BrowseItemRef, size: number, password: string | undefined, signal: AbortSignal, made = false): Promise<Reader> {
  const library = await pdfjs();
  const controller = new AbortController();
  signal.addEventListener('abort', () => controller.abort(), { once: true });
  if (signal.aborted) controller.abort();
  const openChecked = checkedPdf(library, ref, size, password, made);
  const opened = await openChecked(controller.signal);
  const pictures = new Map<number, string>();
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;

  const draw: Reader['draw'] = (number, canvas, width) => {
    let task: { cancel: () => void } | null = null, stopped = false;
    const done = opened.withPage(number, async page => {
      if (stopped) return false;
      const base = page.getViewport({ scale: 1 });
      const fit = width / base.width;
      const viewport = page.getViewport({ scale: boundedScale(base.width, base.height, fit * Math.min(window.devicePixelRatio || 1, 2)) });
      const paper = document.createElement('canvas');
      paper.width = Math.floor(viewport.width); paper.height = Math.floor(viewport.height);
      try {
        const rendering = page.render({ canvas: paper, viewport });
        task = rendering;
        await opened.bounded(rendering.promise);
        if (stopped) return false;
        // Swapped in whole, so a page turn never shows a half-drawn sheet.
        canvas.width = paper.width; canvas.height = paper.height;
        canvas.getContext('2d')!.drawImage(paper, 0, 0);
        canvas.style.width = `${Math.round(base.width * fit)}px`;
        canvas.style.height = `${Math.round(base.height * fit)}px`;
        return true;
      } catch (error) {
        if ((error as Error)?.name === 'RenderingCancelledException') return false;
        throw error;
      } finally { paper.width = paper.height = 0; }
    });
    return { done, cancel: () => { stopped = true; task?.cancel(); } };
  };

  const textLayer: Reader['textLayer'] = (number, slot, width, signal) => opened.withPage(number, async page => {
    const scale = width / page.getViewport({ scale: 1 }).width;
    const words = await opened.content(page);
    if (signal.aborted) return;
    // Built apart from the page, so work that has gone stale never touches what is on screen.
    const layer = document.createElement('div');
    layer.className = 'textLayer';
    layer.style.setProperty('--scale-factor', String(scale));
    layer.style.setProperty('--total-scale-factor', String(scale));
    const building = new library.TextLayer({ textContentSource: words, container: layer, viewport: page.getViewport({ scale }) });
    const cancel = () => building.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try { await opened.bounded(building.render()); }
    catch (error) { if (signal.aborted) return; throw error; }
    finally { signal.removeEventListener('abort', cancel); }
    if (!signal.aborted) slot.replaceChildren(layer);
  });

  const makeThumbnail = async (number: number) => {
    const blob = await thumbnailBlob(opened, number);
    if (!blob || closed) return null;
    const url = URL.createObjectURL(blob);
    pictures.set(number, url);
    if (pictures.size > THUMBS_KEPT) { const [oldest, stale] = pictures.entries().next().value!; pictures.delete(oldest); URL.revokeObjectURL(stale); }
    return url;
  };
  // One at a time, in the order asked: the open page's own drawing stays ahead of a long column of thumbnails.
  const thumbnail: Reader['thumbnail'] = (number, wanted) => {
    const held = pictures.get(number);
    if (held) return Promise.resolve(held);
    const turn = queue.then(() => closed || !wanted() ? null : pictures.get(number) ?? makeThumbnail(number));
    queue = turn.catch(() => null);
    return turn;
  };

  return {
    ...opened, draw, textLayer, thumbnail,
    // The preview reads the same checked source with its own lifetime and worker.
    figures: (number, signal) =>
      readPdfFigures(library, openChecked, number, AbortSignal.any([controller.signal, signal])),
    close: async () => {
      if (closed) return;
      closed = true;
      controller.abort();
      await opened.close();
      for (const url of pictures.values()) URL.revokeObjectURL(url);
      pictures.clear();
    },
  };
}

/** A text-like document: text, Markdown, HTML, RTF, Word or ODT, one page, shown without a canvas or thumbnails. */
export type TextReader = OpenTextDocument & {
  /** Puts the sanitised HTML into `slot`. Only for documents that have HTML (`content.html`); text and Markdown are shown as written. */
  show(slot: HTMLElement): { cut: boolean };
};

/** What the window reads as a text-like document, by its listed name. */
export const isTextFormat = (name: string) => { const format = documentFormat(name); return !!format && format !== 'pdf' && !DERIVED_FORMATS.includes(format); };
/** What the window reads through a form the engine makes with LibreOffice or pandoc. */
export const isMadeFormat = (name: string) => { const format = documentFormat(name); return !!format && DERIVED_FORMATS.includes(format); };
/** Whether this name opens as slides, so its pages are drawn while it is prepared. */
export const isSlides = (name: string) => documentFormat(name) === 'slides';

/** Waits for the engine's answer on this file's prepared form. `onWait` runs if there is a wait. */
export const preparedForm = (ref: BrowseItemRef, signal: AbortSignal, onWait?: () => void): Promise<BrowsePrepared> =>
  untilPrepared({ prepare: () => browseApi.prepare(ref, signal), onWait, signal });

/** The text the engine made of a file, shown as it was written. */
export async function openMadeText(ref: BrowseItemRef, size: number, signal: AbortSignal): Promise<TextReader> {
  const read = async (offset: number, length: number) => decoded((await browseApi.derived(ref, 'text', offset, length, signal)).data);
  const opened = await openTextDocument({ format: 'markdown', size, read, signal });
  return { ...opened, show: () => ({ cut: false }) };
}

/** `signal` stops the reading, while it opens too. The same checked reads as a PDF's; Word, RTF and ODT go through the engine's textutil. */
export async function openTextReader(ref: BrowseItemRef, name: string, size: number, signal: AbortSignal): Promise<TextReader> {
  const format = documentFormat(name);
  if (!format || format === 'pdf') throw new DocumentRefused('unsupported');
  const view = await import('./document-html-view');
  const read = async (offset: number, length: number) => decoded((await browseApi.read(ref, offset, length, signal)).data);
  const opened = await openTextDocument({ format, size, read, convert: () => browseApi.convert(ref, signal), signal });
  return { ...opened, show: slot => opened.content.html === null ? { cut: false } : view.showDocumentHtml(slot, opened.content.html) };
}

export { DocumentRefused };
