// The document read verbs: open a PDF, read a page's facts, read a page's text. The window and the CLI both use
// this one seam (decision-multiwell-pdf-reader.md). Bytes arrive only through the caller's `read(offset, length)`,
// which in both cases is the engine's checked read of an issued reference, so nothing here takes a path or a URL.
//
// A PDF is untrusted and possibly malformed. PDF.js gets no way to reach the outside: no URL to fetch, no scripting
// (the sandbox bundle is never loaded and no annotation layer exists), no XFA, no system fonts and no font handed to
// the browser's font engine. Everything it does is under a deadline, and a deadline that passes destroys the
// document, which ends its worker. Passwords stay in memory here and in PDF.js; verbosity 0 keeps PDF.js silent.
// What PDF.js decodes for a page is held only while `withPage` work is running on that page.
//
// Text, Markdown, HTML, RTF, Word and ODT documents (ticket 25) go through the same seam: `openTextDocument` below gives
// the same `page` and `text` verbs, on one page. Their bytes come through the same checked `read`; Word, RTF and ODT
// reach macOS textutil in the engine through `convert`, and every piece of HTML, from a file or from textutil, passes
// the one sanitiser in document-html.mjs before it is shown or turned into text.
//
// Presentations, spreadsheets, old word processors and EPUB (tickets 35 and 36) are read through what LibreOffice and pandoc
// make in the engine: a presentation's PDF goes to `openPdf` and a text to `openTextDocument` as Markdown, each with a `read`
// of that made file. `untilPrepared` waits for it, and each slide is a page like any other.
export const DOCUMENT_LIMITS = Object.freeze({
  bytes: 2 ** 30, pages: 100_000, readBytes: 1024 * 1024, rangeBytes: 256 * 1024, textBytes: 512 * 1024, textItems: 50_000,
  cleanupEvery: 8, imagePixels: 200_000_000, openMs: 60_000, pageMs: 60_000, scanSample: 6, scanTextChars: 16,
  plainBytes: 1024 * 1024, htmlBytes: 2 * 1024 * 1024,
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
  unsupported: 'This kind of file is not a document MultiWell reads.',
  unreadable: 'This document could not be read. It may be damaged. The original is unchanged.',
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

// ---- Text, Markdown, HTML, RTF, Word and ODT -------------------------------------------------------------------------

// `.html001` and `.html002` are the CARE archive's variants of HTML. `.sql` is not a document and never will be one here.
const HTML_SUFFIX = /^\.(?:html?|shtml)[0-9]{0,4}$/;
// A name with a `sql` segment anywhere is never a document (mirrors browse_documents.has_sql_name).
const FAMILIES = {
  slides: ['.ppt', '.pptx', '.pptm', '.pps', '.ppsx', '.key', '.odp'],
  sheet: ['.xls', '.xlsx', '.xlsm', '.ods', '.wk1', '.wk3', '.wk4', '.123'],
  wordproc: ['.wpd', '.wp', '.wp5', '.wp6', '.602', '.wps'],
  epub: ['.epub'],
};
const SUFFIXES = { '.pdf': 'pdf', '.txt': 'text', '.md': 'markdown', '.rtf': 'rtf', '.doc': 'doc', '.docx': 'docx', '.odt': 'odt',
  ...Object.fromEntries(Object.entries(FAMILIES).flatMap(([family, suffixes]) => suffixes.map(suffix => [suffix, family]))) };
/** The format a file name lists: 'pdf', 'text', 'markdown', 'html', 'rtf', 'doc', 'docx', 'odt', 'slides', 'sheet', 'wordproc', 'epub', or null. */
export function documentFormat(name) {
  if (String(name).toLowerCase().split('.').slice(1).includes('sql')) return null;
  const suffix = /\.[^./\\]*$/.exec(String(name))?.[0].toLowerCase() ?? '';
  return HTML_SUFFIX.test(suffix) ? 'html' : SUFFIXES[suffix] ?? null;
}
/** Formats read as bytes through the checked reader, and formats the engine converts with textutil. */
export const BYTE_FORMATS = Object.freeze(['text', 'markdown', 'html']);
export const CONVERTED_FORMATS = Object.freeze(['rtf', 'doc', 'docx', 'odt']);
/** Formats read only through what the engine makes with LibreOffice and pandoc. */
export const DERIVED_FORMATS = Object.freeze(Object.keys(FAMILIES));

/**
 * Asks the engine for a file's prepared form until there is an answer. `prepare()` always answers at once, so waiting here
 * holds nothing in the engine; `onWait` runs once, the first time the answer is to wait. Rejects with DocumentRefused
 * ('cancelled' or 'timeout'), or with `prepare`'s own error.
 */
export async function untilPrepared({ prepare, onWait, signal, everyMs = 700, withinMs = 900_000, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  const end = Date.now() + withinMs;
  for (let told = false; ;) {
    if (signal?.aborted) throw new DocumentRefused('cancelled');
    const answer = await prepare();
    if (answer?.state !== 'preparing') return answer;
    if (!told) { told = true; onWait?.(); }
    if (Date.now() >= end) throw new DocumentRefused('timeout');
    await sleep(everyMs);
  }
}

const CONTROLS = /[\u0000-\u0008\u000B\u000E-\u001F\u007F]/g;
const LABELS = { 'utf-8': 'UTF-8', 'utf-16le': 'UTF-16', 'utf-16be': 'UTF-16', 'windows-1252': 'Windows-1252' };
const labelOf = encoding => LABELS[encoding] ?? encoding.toUpperCase();

/**
 * Text from bytes: UTF-8 first; failing that the encoding an HTML file declares; failing that Windows-1252, a guess. A
 * byte-order mark settles UTF-8 or UTF-16. `basis` says how sure: 'utf-8' and 'bom' are certain enough to say nothing,
 * 'declared' is the file's own word, 'guessed' is ours and must be shown as a guess. With `cut` the input is the start of
 * a longer file and may end mid-character: that tail is dropped rather than read as damage. Without it, a tail like that
 * is damage, which is how a Latin-1 file ending in an accented letter is told from UTF-8.
 */
export function decodeText(bytes, { html = false, cut = false } = {}) {
  let body = bytes, name = null, basis = 'utf-8';
  if (body[0] === 0xEF && body[1] === 0xBB && body[2] === 0xBF) body = body.subarray(3);
  else if (body[0] === 0xFF && body[1] === 0xFE) { name = 'utf-16le'; basis = 'bom'; body = body.subarray(2); }
  else if (body[0] === 0xFE && body[1] === 0xFF) { name = 'utf-16be'; basis = 'bom'; body = body.subarray(2); }
  let text = null;
  if (name) text = new TextDecoder(name).decode(body.subarray(0, body.length - (body.length % 2)));
  else {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(body, { stream: cut }); name = 'utf-8'; } catch { /* not UTF-8 */ }
  }
  if (text === null) {
    const declared = html ? /<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9_.:-]+)/i.exec(new TextDecoder('latin1').decode(body.subarray(0, 2048)))?.[1] : null;
    let decoder = null;
    try { decoder = declared ? new TextDecoder(declared) : null; } catch { /* a label this browser does not know */ }
    if (decoder && !/^(utf-8|utf-16|utf-16le|utf-16be|x-user-defined|replacement)$/.test(decoder.encoding)) { name = decoder.encoding; basis = 'declared'; text = decoder.decode(body); }
    else { name = 'windows-1252'; basis = 'guessed'; text = new TextDecoder('windows-1252').decode(body); }
  }
  return { text: text.replace(/\r\n?/g, '\n').replace(CONTROLS, ''), encoding: { name, label: labelOf(name), basis } };
}

const letterCount = text => text.replace(/\s/g, '').length;

/**
 * Opens one text-like document of `size` bytes. `format` is documentFormat's answer for a name in BYTE_FORMATS or
 * CONVERTED_FORMATS. `read(offset, length)` is the checked byte read; `convert()` asks the engine for textutil's HTML of
 * a converted format and resolves `{ html, truncated }`. Only the start of a long file is read (`plainBytes` of text,
 * `htmlBytes` of HTML) and `truncated` says so. Rejects with DocumentRefused; a failure of `read` or `convert` rejects
 * with that error, so the engine's own calm refusal reaches the person.
 *
 * `content.html` is sanitised HTML for html and converted formats and null for text and Markdown, which are shown as
 * they are written. `content.text` is the words either way.
 */
export async function openTextDocument({ format, size, read, convert, signal }) {
  const stopped = () => { if (signal?.aborted) throw new DocumentRefused('cancelled'); };
  const wait = promise => within(promise, DOCUMENT_LIMITS.openMs, () => {});
  stopped();
  let html = null, text, truncated = false, encoding = null;
  if (BYTE_FORMATS.includes(format)) {
    if (!Number.isSafeInteger(size) || size < 0) throw new DocumentRefused('unreadable');
    const limit = format === 'html' ? DOCUMENT_LIMITS.htmlBytes : DOCUMENT_LIMITS.plainBytes, want = Math.min(size, limit);
    const bytes = new Uint8Array(want);
    let have = 0;
    while (have < want) {
      const part = await wait(read(have, Math.min(want - have, DOCUMENT_LIMITS.readBytes)));
      stopped();
      if (!part.length) break;
      if (part.length > want - have) throw new DocumentRefused('unreadable');
      bytes.set(part, have);
      have += part.length;
    }
    truncated = size > limit;
    ({ text, encoding } = decodeText(bytes.subarray(0, have), { html: format === 'html', cut: truncated }));
    if (format === 'html') {
      const { sanitiseDocument } = await import('./document-html.mjs');
      ({ html, text } = sanitiseDocument(text));
    }
  } else if (CONVERTED_FORMATS.includes(format)) {
    const answer = await wait(convert());
    stopped();
    if (typeof answer?.html !== 'string') throw new DocumentRefused('unreadable');
    const { sanitiseDocument } = await import('./document-html.mjs');
    ({ html, text } = sanitiseDocument(answer.html));
    truncated = answer.truncated === true;
  } else throw new DocumentRefused('unreadable');
  const content = Object.freeze({ html, text, truncated, encoding });
  const only = number => { if (number !== 1) throw new DocumentRefused('no-page'); };
  return {
    format, pages: 1, content,
    /** page verb: what the one page is. */
    async page(number) { only(number); return { page: 1, pages: 1, format, hasText: letterCount(text) > 0, truncated, encoding }; },
    /** text verb: the words of the document, at most the budget. */
    async text(number) { only(number); return { page: 1, pages: 1, format, text, truncated, encoding }; },
    async close() {},
  };
}
