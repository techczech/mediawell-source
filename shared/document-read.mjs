// The document read verbs: open a PDF, read a page's facts, read a page's text. The window and the CLI both use
// this one seam (decision-multiwell-pdf-reader.md). Bytes arrive only through the caller's `read(offset, length)`,
// which in both cases is the engine's checked read of an issued reference, so nothing here takes a path or a URL.
//
// A PDF is untrusted and possibly malformed. PDF.js gets no way to reach the outside: no URL to fetch, no scripting
// (the sandbox bundle is never loaded and no annotation layer exists), no XFA, no system fonts and no font handed to
// the browser's font engine. Everything it does is under a deadline, and a deadline that passes destroys the
// document, which ends its worker. Passwords stay in memory here and in PDF.js; verbosity 0 keeps PDF.js silent.
// What PDF.js decodes for a page is held only while `withPage` work is running on that page.
export const DOCUMENT_LIMITS = Object.freeze({
  bytes: 2 ** 30, pages: 100_000, readBytes: 1024 * 1024, rangeBytes: 256 * 1024, textBytes: 512 * 1024, textItems: 50_000,
  cleanupEvery: 8, imagePixels: 200_000_000, openMs: 60_000, pageMs: 60_000, scanSample: 6, scanTextChars: 16,
});

const REFUSALS = {
  password: 'This PDF has a password.',
  'wrong-password': 'That password did not open this PDF.',
  damaged: 'This PDF could not be read. It may be damaged. The original is unchanged.',
  'too-large': 'This PDF is too large for MultiWell to read. The original is unchanged.',
  'too-many-pages': 'This PDF has more pages than MultiWell can read. The original is unchanged.',
  timeout: 'This PDF took too long to read. The original is unchanged.',
  'no-page': 'This PDF has no such page.',
  cancelled: 'Reading this PDF was stopped.',
};

/** A fixed, path-free refusal the window and the CLI may show as it stands. `reason` is a key of REFUSALS. */
export class DocumentRefused extends Error {
  constructor(reason) { super(REFUSALS[reason]); this.name = 'DocumentRefused'; this.reason = reason; }
}

const within = (promise, ms, onLate) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { reject(new DocumentRefused('timeout')); onLate(); }, ms);
  promise.then(resolve, reject).finally(() => clearTimeout(timer));
});

const inWords = content => content.items.map(item => item.str + (item.hasEOL ? '\n' : '')).join('');
const letters = text => text.replace(/\s/g, '').length;

/** Pages to sample for the scan check: evenly spaced, first page always in. */
export const samplePages = (pages, count = DOCUMENT_LIMITS.scanSample) =>
  [...new Set(Array.from({ length: Math.min(pages, count) }, (_, index) => 1 + Math.floor(index * pages / Math.min(pages, count))))];

/**
 * Opens one PDF of `size` bytes. `pdfjs` is the PDF.js build for this environment (window or Node) and `options` its
 * asset locations. Rejects with DocumentRefused for a password, a damaged or oversized file, or a deadline; a failure
 * of `read` itself rejects with that error, so the engine's own refusal reaches the person. `signal` stops the document
 * at any point, while it opens too. `fatal` resolves with the error if the document itself dies after opening, which
 * no single page's failure does; closing or stopping it on purpose is not fatal.
 */
export async function openPdf({ pdfjs, size, read, password, signal, options = {} }) {
  if (signal?.aborted) throw new DocumentRefused('cancelled');
  if (!Number.isSafeInteger(size) || size <= 0) throw new DocumentRefused('damaged');
  if (size > DOCUMENT_LIMITS.bytes) throw new DocumentRefused('too-large');
  let failure = null, task = null, ended = false, abort;
  // Destroying PDF.js does not settle what it still owes, so whatever is waiting on it waits on this too.
  const aborted = new Promise((_, reject) => { abort = reject; });
  aborted.catch(() => {});
  let reportFatal;
  const fatal = new Promise(resolve => { reportFatal = resolve; });
  const close = async () => { if (ended) return; ended = true; abort(new DocumentRefused('cancelled')); await task?.destroy().catch(() => {}); };
  const fail = error => { if (ended) return; failure = error; reportFatal(error); abort(error); void close(); };
  const stop = () => { if (ended) return; failure = new DocumentRefused('cancelled'); abort(failure); void close(); };
  signal?.addEventListener('abort', stop, { once: true });
  const span = async (begin, end) => {
    const whole = new Uint8Array(end - begin);
    for (let at = begin; at < end;) {
      const part = await read(at, Math.min(end - at, DOCUMENT_LIMITS.readBytes));
      if (!part.length || part.length > end - at) throw new DocumentRefused('damaged');
      whole.set(part, at - begin);
      at += part.length;
    }
    return whole;
  };
  class Source extends pdfjs.PDFDataRangeTransport {
    requestDataRange(begin, end) { span(begin, end).then(data => { if (!ended) this.onDataRange(begin, data); }, fail); }
  }
  task = pdfjs.getDocument({
    range: new Source(size, null), password, rangeChunkSize: DOCUMENT_LIMITS.rangeBytes, disableAutoFetch: true, disableStream: true,
    enableXfa: false, useSystemFonts: false, disableFontFace: true, maxImageSize: DOCUMENT_LIMITS.imagePixels, verbosity: 0, ...options,
  });
  const late = () => fail(new DocumentRefused('timeout'));
  const bounded = async (work, ms = DOCUMENT_LIMITS.pageMs) => {
    Promise.resolve(work).catch(() => {}); // what is refused here still rejects later, unheard
    if (ended) throw failure ?? new DocumentRefused('cancelled');
    try { return await within(Promise.race([work, aborted]), ms, late); }
    catch (error) { throw failure ?? error; }
  };
  let pdf;
  try {
    pdf = await bounded(task.promise, DOCUMENT_LIMITS.openMs);
    if (pdf.numPages > DOCUMENT_LIMITS.pages) throw new DocumentRefused('too-many-pages');
    if (pdf.numPages < 1) throw new DocumentRefused('damaged');
  } catch (error) {
    await close();
    if (error?.name === 'PasswordException') throw new DocumentRefused(error.code === pdfjs.PasswordResponses.INCORRECT_PASSWORD ? 'wrong-password' : 'password');
    if (error instanceof DocumentRefused || failure === error) throw error;
    throw new DocumentRefused('damaged');
  }
  const pages = pdf.numPages;
  // PDF.js hands out one proxy per page, so a page is released when the last work on it ends. Every few releases, with no
  // page in use, the document's shared images and the worker's caches go too. PDF.js refuses that if a page starts
  // rendering meanwhile, so new work waits for it, and for nothing less than its end: PDF.js has no way to stop one. A
  // refusal leaves the cleanup owed, to be tried again after another `cleanupEvery` releases, not on every page. A worker
  // that does not answer within `pageMs` is stalled like any other, and the document ends, which ends the wait too.
  const leases = new Map();
  let released = 0, retryAt = DOCUMENT_LIMITS.cleanupEvery, cleaning = null;
  const sweep = () => {
    cleaning = within(Promise.race([pdf.cleanup(true), aborted]), DOCUMENT_LIMITS.pageMs, late)
      .then(() => { released = 0; retryAt = DOCUMENT_LIMITS.cleanupEvery; }, () => { retryAt = released + DOCUMENT_LIMITS.cleanupEvery; })
      .finally(() => { cleaning = null; });
  };
  const withPage = async (number, work) => {
    if (!Number.isInteger(number) || number < 1 || number > pages) throw new DocumentRefused('no-page');
    while (cleaning) await cleaning;
    leases.set(number, (leases.get(number) ?? 0) + 1);
    let page = null;
    try {
      page = await bounded(pdf.getPage(number));
      return await work(page);
    } finally {
      const left = leases.get(number) - 1;
      if (left) leases.set(number, left);
      else {
        leases.delete(number);
        if (!ended) {
          page?.cleanup();
          if (++released >= retryAt && !leases.size && !cleaning) sweep();
        }
      }
    }
  };
  /** A page's text content, read from PDF.js's stream only as far as the budget: `textBytes` of UTF-8 and `textItems` items. */
  const content = async page => {
    const stream = page.streamTextContent().getReader(), encoder = new TextEncoder();
    const result = { items: [], styles: {}, lang: null, truncated: false };
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await bounded(stream.read());
        if (done) return result;
        Object.assign(result.styles, value.styles);
        result.lang ??= value.lang;
        for (const item of value.items) {
          if (!('str' in item)) continue;
          const room = DOCUMENT_LIMITS.textBytes - bytes - (item.hasEOL ? 1 : 0), size = encoder.encode(item.str).length;
          if (size > room || result.items.length >= DOCUMENT_LIMITS.textItems) {
            // Cut at a whole character: encodeInto never writes part of one.
            if (room > 0 && result.items.length < DOCUMENT_LIMITS.textItems) result.items.push({ ...item, str: item.str.slice(0, encoder.encodeInto(item.str, new Uint8Array(room)).read), hasEOL: false });
            result.truncated = true;
            return result;
          }
          bytes += size + (item.hasEOL ? 1 : 0);
          result.items.push(item);
        }
      }
    } finally { stream.cancel(new Error('Enough text.')).catch(() => {}); } // PDF.js requires an Error here to stop the worker
  };
  const pageWords = number => withPage(number, async page => { const words = await content(page); return { text: inWords(words), truncated: words.truncated }; });
  const IMAGES = new Set([pdfjs.OPS.paintImageXObject, pdfjs.OPS.paintInlineImageXObject, pdfjs.OPS.paintImageMaskXObject, pdfjs.OPS.paintImageXObjectRepeat, pdfjs.OPS.paintImageMaskXObjectRepeat, pdfjs.OPS.paintInlineImageXObjectGroup, pdfjs.OPS.paintImageMaskXObjectGroup].filter(Boolean));
  const imageOnly = number => withPage(number, async page => {
    if (letters(inWords(await content(page))) >= DOCUMENT_LIMITS.scanTextChars) return false;
    return (await bounded(page.getOperatorList())).fnArray.some(op => IMAGES.has(op));
  });
  let assessed = null;
  return {
    pages, withPage, content, bounded, close, fatal,
    /** page verb: what one page is, without drawing it. */
    async page(number) {
      const { text } = await pageWords(number);
      return withPage(number, async page => {
        const { width, height } = page.getViewport({ scale: 1 });
        return { page: number, pages, width: Math.round(width), height: Math.round(height), rotation: page.rotate, hasText: letters(text) > 0 };
      });
    },
    /** text verb: the words of one page, at most `textBytes` of them as UTF-8. */
    async text(number) { return { page: number, pages, ...await pageWords(number) }; },
    /** A scan: at least half the sampled pages that could be read hold pictures and next to no words. One bad page is left
     *  out of the count; a document that died rejects, and `fatal` has already said why. */
    scanned() {
      return assessed ??= (async () => {
        let found = 0, read = 0;
        for (const number of samplePages(pages)) {
          try { if (await imageOnly(number)) found++; read++; }
          catch (error) { if (ended) throw error; }
        }
        return read > 0 && found * 2 >= read;
      })();
    },
  };
}
