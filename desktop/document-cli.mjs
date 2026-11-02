// `mediawell content document page|text`: the document read verbs (shared/document-read.mjs) for agents and scripts, for
// PDFs, for text, Markdown, HTML, RTF, Word and ODT files, and for presentations, sheets, old word processors and EPUB,
// read through what the engine makes of them with LibreOffice and pandoc.
// The file's bytes come over the content socket through the same checked read the window uses, in this process, so
// PDF.js never runs in the app's privileged main process. A password arrives on stdin and goes no further than this
// process: it is never an argument, and it never crosses the socket.
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DERIVED_FORMATS, DocumentRefused, documentFormat, openPdf, openTextDocument, untilPrepared } from '../shared/document-read.mjs';

const VERBS = ['page', 'text'];
const FLAGS = ['--revision', '--page', '--agent'];
const MAX_PASSWORD_BYTES = 4096;

export function parseDocumentArgs(args) {
  const [verb, ...rest] = args, values = {}, positional = [];
  let passwordStdin = false;
  if (!VERBS.includes(verb)) throw new Error('Unknown document operation.');
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--json') continue;
    if (arg === '--password-stdin') { passwordStdin = true; continue; }
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    if (!FLAGS.includes(arg) || i + 1 === rest.length || rest[i + 1].startsWith('--') || Object.hasOwn(values, arg)) throw new Error('Invalid document option.');
    values[arg] = rest[++i];
  }
  if (positional.length !== 2 || values['--revision'] === undefined) throw new Error('Unexpected document argument.');
  const page = values['--page'] ?? '1';
  if (!/^[1-9][0-9]{0,8}$/.test(page)) throw new Error('Use a page number.');
  return { verb, location: positional[0], item: positional[1], revision: values['--revision'], page: Number(page), passwordStdin, agent: values['--agent'] ?? 'cli' };
}

export async function readPassword(stream) {
  const parts = [];
  let size = 0;
  for await (const part of stream) { size += part.length; if (size > MAX_PASSWORD_BYTES) throw new Error('The password is too long.'); parts.push(part); }
  return Buffer.concat(parts).toString('utf8').replace(/\r?\n$/, '');
}

const library = async () => {
  // PDF.js writes its load-time notes (no canvas, which text needs no canvas for) to stdout, which belongs to the JSON answer.
  const log = console.log;
  console.log = () => {};
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs').finally(() => { console.log = log; });
  // Loaded here rather than found by PDF.js at run time, so it also works from inside the packaged app's archive.
  globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  // Character maps for text, and the image decoders the scan check needs: a JPEG 2000 or JBIG2 picture PDF.js cannot
  // decode is left out of the page, and a scan of them would look like an empty document.
  const assets = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  return { pdfjs, options: { cMapUrl: path.join(assets, 'cmaps') + path.sep, cMapPacked: true, wasmUrl: path.join(assets, 'wasm') + path.sep, iccUrl: path.join(assets, 'iccs') + path.sep } };
};

/** `request` is requestContent bound to this app's support folder. */
export async function runDocument(args, { request, stdin = process.stdin }) {
  const { verb, location, item, revision, page, passwordStdin, agent } = parseDocumentArgs(args);
  const ref = { location, item, revision };
  // The listed name says which reader: the engine checks the file's own bytes again on every read.
  const listed = await request({ action: 'browse-inspect', agent, input: ref });
  const format = documentFormat(listed.name);
  const answered = { locationId: location, itemId: item, revision };
  const refused = error => { if (error instanceof DocumentRefused) Object.assign(error, { code: 'MEDIAWELL_CONTENT_REFUSED' }); return error; };
  if (!format) throw refused(new DocumentRefused('unsupported'));
  if (DERIVED_FORMATS.includes(format)) {
    let document;
    try {
      const form = await untilPrepared({ prepare: () => request({ action: 'browse-prepare', agent, input: ref }) });
      if (form.state !== 'ready') throw Object.assign(new Error(form.message ?? 'This document could not be read.'), { code: 'MEDIAWELL_CONTENT_REFUSED' });
      const made = output => async (offset, length) => Buffer.from((await request({ action: 'browse-derived', agent, input: { ...ref, output, offset, length } })).data, 'base64');
      document = form.pdfBytes ? await openPdf({ ...await library(), size: form.pdfBytes, read: made('pdf') })
        : await openTextDocument({ format: 'markdown', size: form.textBytes ?? 0, read: made('text') });
      return { ...answered, ...(verb === 'text' ? await document.text(page) : await document.page(page)) };
    } catch (error) { throw refused(error); } finally { await document?.close(); }
  }
  const chunk = (offset, length) => request({ action: 'browse-read', agent, input: { ...ref, offset, length } });
  if (format !== 'pdf') {
    // Text and HTML arrive as checked bytes; Word, RTF and ODT arrive as textutil's HTML from the engine. The same
    // sanitiser cleans every HTML before its words are read.
    let document;
    try {
      document = await openTextDocument({
        format, size: listed.sizeBytes, convert: () => request({ action: 'browse-convert', agent, input: ref }),
        read: async (offset, length) => Buffer.from((await chunk(offset, length)).data, 'base64'),
      });
      return { ...answered, ...(verb === 'text' ? await document.text(page) : await document.page(page)) };
    } catch (error) { throw refused(error); } finally { await document?.close(); }
  }
  const password = passwordStdin ? await readPassword(stdin) : undefined;
  const { sizeBytes } = await chunk(0, 1);
  const read = async (offset, length) => Buffer.from((await chunk(offset, length)).data, 'base64');
  let document;
  try {
    document = await openPdf({ ...await library(), size: sizeBytes, read, password });
    return { ...answered, ...(verb === 'text' ? await document.text(page) : { ...await document.page(page), scanned: await document.scanned() }) };
  } catch (error) {
    throw refused(error);
  } finally { await document?.close(); }
}
