'use strict';
// The document read verbs through the seam the window and the CLI share, on generated PDFs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const pdfs = require('./fixtures/pdf-fixtures.cjs');

const load = async () => {
  const seam = await import('../../shared/document-read.mjs');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  return { ...seam, pdfjs };
};
const source = bytes => {
  const log = [];
  return { size: bytes.length, log, read: async (offset, length) => { log.push(length); return new Uint8Array(bytes.subarray(offset, offset + length)); } };
};
async function reading(bytes, work, password) {
  const { openPdf, pdfjs } = await load();
  const document = await openPdf({ pdfjs, ...source(bytes), password });
  try { return await work(document); } finally { await document.close(); }
}
const refusal = (reason, work) => assert.rejects(work, error => error.name === 'DocumentRefused' && error.reason === reason);
const open = async (bytes, password) => { const { openPdf, pdfjs } = await load(); return openPdf({ pdfjs, ...source(bytes), password }); };

test('a 24-page PDF gives any requested page and its text', async () => {
  await reading(pdfs.textPdf(24), async document => {
    assert.equal(document.pages, 24);
    assert.deepEqual(await document.page(1), { page: 1, pages: 24, width: 595, height: 842, rotation: 0, hasText: true });
    const eighth = await document.text(8);
    assert.match(eighth.text, /Words on page 8 of the made-up catalogue/);
    assert.equal(eighth.truncated, false);
    assert.match((await document.text(24)).text, /page 24/);
    await refusal('no-page', async () => document.text(25));
    await refusal('no-page', async () => document.page(0));
    assert.equal(await document.scanned(), false);
  });
});

test('reads stay within the engine limit of one read', async () => {
  const { openPdf, pdfjs } = await load();
  const file = source(pdfs.textPdf(400));
  const document = await openPdf({ pdfjs, ...file });
  await document.text(400);
  await document.close();
  assert.ok(file.log.every(length => length <= 1024 * 1024));
});

test('a scan is identified, and a page of pictures with no words has no text', async () => {
  await reading(pdfs.scanPdf(3), async document => {
    assert.equal(await document.scanned(), true);
    assert.equal((await document.page(2)).hasText, false);
    assert.equal((await document.text(2)).text.trim(), '');
  });
});

test('a password PDF asks, refuses a wrong password and opens with the right one', async () => {
  const locked = pdfs.textPdf(3, { password: 'made-up secret' });
  await refusal('password', () => open(locked));
  await refusal('wrong-password', () => open(locked, 'not it'));
  await reading(locked, async document => {
    assert.equal(document.pages, 3);
    assert.match((await document.text(2)).text, /Words on page 2/);
  }, 'made-up secret');
});

test('damaged and hostile files give a calm refusal or stay bounded', async () => {
  await refusal('damaged', () => open(pdfs.garbagePdf()));
  await refusal('damaged', () => open(pdfs.truncatedPdf()));
  const { openPdf, pdfjs } = await load();
  await refusal('too-large', () => openPdf({ pdfjs, size: 2 ** 31, read: async () => new Uint8Array() }));
  await reading(pdfs.lyingCountPdf(), async document => assert.equal(document.pages, 1));
  const counted = { ...pdfjs, PDFDataRangeTransport: class {}, getDocument: () => ({ promise: Promise.resolve({ numPages: 100_001 }), destroy: async () => {} }) };
  await refusal('too-many-pages', () => openPdf({ pdfjs: counted, size: 100, read: async () => new Uint8Array(100) }));
  await reading(pdfs.scriptedPdf(), async document => assert.match((await document.text(1)).text, /Words on page 1/));
  assert.equal((await reading(pdfs.hugePagePdf(), document => document.page(1))).width, 14400);
});

test('a refused read reaches the caller as it is, and ends the document', async () => {
  const { openPdf, pdfjs } = await load();
  const refused = new Error('The source changed since it was listed.');
  await assert.rejects(openPdf({ pdfjs, size: 5000, read: async () => { throw refused; } }), error => error === refused);
});

test('a page is released when the last work on it ends', async () => {
  await reading(pdfs.textPdf(12), async document => {
    let cleaned = 0;
    await document.withPage(1, async page => { const original = page.cleanup.bind(page); page.cleanup = (...args) => { cleaned++; return original(...args); }; });
    cleaned = 0;
    let finish;
    const held = document.withPage(1, () => new Promise(resolve => { finish = resolve; }));
    await new Promise(resolve => setTimeout(resolve, 20));
    await document.text(1);
    assert.equal(cleaned, 0, 'still in use');
    finish();
    await held;
    assert.equal(cleaned, 1);
  });
});

// A stand-in for PDF.js whose document cleanup the test settles by hand.
async function cleaningDocument(cleanup) {
  const { openPdf, pdfjs } = await load();
  const fake = { ...pdfjs, PDFDataRangeTransport: class {}, getDocument: () => ({ promise: Promise.resolve({ numPages: 40, getPage: async () => ({ cleanup: () => true }), cleanup }), destroy: async () => {} }) };
  return openPdf({ pdfjs: fake, size: 100, read: async () => new Uint8Array(100) });
}
const release = async (document, count) => { for (let turn = 0; turn < count; turn++) await document.withPage(turn + 1, async () => {}); };
const settled = (promise, ms = 20) => Promise.race([promise.then(() => 'settled', () => 'settled'), new Promise(resolve => setTimeout(() => resolve('waiting'), ms))]);

test('new page work waits for a document cleanup, and a cleanup that succeeds is not owed again', async () => {
  const calls = [];
  const document = await cleaningDocument(keepFonts => new Promise(resolve => calls.push({ keepFonts, resolve })));
  await release(document, 8);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].keepFonts, true);
  let ran = false;
  const next = document.withPage(9, async () => { ran = true; });
  assert.equal(await settled(next), 'waiting');
  assert.equal(ran, false);
  calls[0].resolve();
  await next;
  assert.equal(ran, true);
  await release(document, 6);
  assert.equal(calls.length, 1, 'counting restarted after success');
  await release(document, 1);
  assert.equal(calls.length, 2);
  calls[1].resolve();
  await document.close();
});

test('a refused cleanup stays owed, and does not stop reading', async () => {
  let calls = 0;
  const document = await cleaningDocument(async () => { if (++calls === 1) throw new Error('Page 3 is currently rendering.'); });
  await release(document, 8);
  await document.withPage(9, async () => {});
  assert.equal(calls, 1, 'not on every page');
  await release(document, 8);
  assert.equal(calls, 2, 'tried again');
  await release(document, 6);
  assert.equal(calls, 2, 'paid off');
  await document.close();
});

test('a cleanup that never ends holds new work until the document ends, and no render starts beside it', async t => {
  const closing = await cleaningDocument(() => new Promise(() => {}));
  await release(closing, 8);
  const waiter = closing.withPage(9, async () => 'read');
  assert.equal(await settled(waiter), 'waiting');
  await closing.close();
  await refusal('cancelled', () => waiter);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stuck = await cleaningDocument(() => new Promise(() => {}));
  await release(stuck, 8);
  const next = stuck.withPage(9, async () => 'read');
  await Promise.resolve();
  t.mock.timers.tick(59_999);
  assert.equal(await settled(Promise.race([next, Promise.resolve('held')]).then(value => { assert.equal(value, 'held'); })), 'settled');
  t.mock.timers.tick(1);
  await refusal('timeout', () => next);
  assert.equal((await stuck.fatal).reason, 'timeout');
  t.mock.timers.reset();
  await stuck.close();
});

test('text stops at its budget in encoded bytes, and the stream is cancelled there', async () => {
  await reading(pdfs.densePdf(), async document => {
    let cancelled = 0;
    await document.withPage(1, async page => {
      const original = page.streamTextContent.bind(page);
      page.streamTextContent = (...args) => { const stream = original(...args); const reader = stream.getReader(); const cancel = reader.cancel.bind(reader); reader.cancel = (...more) => { cancelled++; return cancel(...more); }; stream.getReader = () => reader; return stream; };
    });
    const { text, truncated } = await document.text(1);
    assert.equal(truncated, true);
    assert.ok(Buffer.byteLength(text) <= 512 * 1024);
    assert.ok(Buffer.byteLength(text) > 500 * 1024);
    assert.ok(text.length < 300 * 1024, 'bytes were counted, not characters');
    assert.ok(!text.includes('\ufffd'));
    assert.equal(cancelled, 1);
  });
});

test('stopping while it opens ends the document', async () => {
  const { openPdf, pdfjs } = await load();
  const stop = new AbortController();
  let reads = 0;
  const opening = openPdf({ pdfjs, size: 5000, signal: stop.signal, read: () => { reads++; return new Promise(() => {}); } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(reads > 0);
  stop.abort();
  await refusal('cancelled', () => opening);
  await refusal('cancelled', () => openPdf({ pdfjs, size: 5000, signal: stop.signal, read: async () => new Uint8Array() }));
});

test('one bad sampled page is left out; a dead document is reported, and a closed one is not', async () => {
  await reading(pdfs.scanPdf(3), async document => {
    await document.withPage(2, async page => { page.getOperatorList = async () => { throw new Error('bad page'); }; });
    assert.equal(await document.scanned(), true);
    assert.equal((await document.text(1)).page, 1, 'the document lives on');
  });
  const { openPdf, pdfjs } = await load();
  const closed = await openPdf({ pdfjs, ...source(pdfs.scanPdf(3)) });
  await closed.close();
  assert.equal(await Promise.race([closed.fatal, new Promise(resolve => setTimeout(() => resolve('quiet'), 20))]), 'quiet');
  const dying = await openPdf({ pdfjs, ...source(pdfs.scanPdf(3)) });
  await refusal('timeout', () => dying.bounded(new Promise(() => {}), 5));
  assert.equal((await dying.fatal).reason, 'timeout');
  await refusal('timeout', () => dying.scanned());
});

test('the scan check sees pictures only a decoder can read, from the CLI', async () => {
  const { runDocument } = await import('../document-cli.mjs');
  const ids = ['a'.repeat(32), 'b'.repeat(32)], revision = 'c'.repeat(64);
  for (const bytes of [pdfs.jpxScanPdf(), pdfs.inlineJpxScanPdf()]) {
    const request = async ({ action, input: { offset, length } }) => action === 'browse-inspect' ? { name: 'Scan.pdf', sizeBytes: bytes.length } : { sizeBytes: bytes.length, data: bytes.subarray(offset, offset + length).toString('base64') };
    assert.equal((await runDocument(['page', ...ids, '--revision', revision], { request })).scanned, true);
  }
});

test('the CLI reads a page through issued references, with the password on stdin only', async () => {
  const { parseDocumentArgs, runDocument } = await import('../document-cli.mjs');
  const ids = ['a'.repeat(32), 'b'.repeat(32)], revision = 'c'.repeat(64);
  const locked = pdfs.textPdf(4, { password: 'made-up secret' });
  const requests = [];
  const request = async input => {
    requests.push(input);
    if (input.action === 'browse-inspect') return { name: 'Locked.PDF', sizeBytes: locked.length };
    const { offset, length } = input.input;
    return { sizeBytes: locked.length, data: locked.subarray(offset, offset + length).toString('base64') };
  };
  const result = await runDocument(['text', ...ids, '--revision', revision, '--page', '3', '--password-stdin'], { request, stdin: Readable.from([Buffer.from('made-up secret\n')]) });
  assert.match(result.text, /Words on page 3/);
  assert.equal(result.pages, 4);
  assert.ok(requests.every(({ action }) => action === 'browse-read' || action === 'browse-inspect'));
  assert.ok(!JSON.stringify(requests).includes('made-up'));
  const facts = await runDocument(['page', ...ids, '--revision', revision, '--password-stdin'], { request, stdin: Readable.from([Buffer.from('made-up secret')]) });
  assert.equal(facts.page, 1);
  assert.equal(facts.scanned, false);
  assert.throws(() => parseDocumentArgs(['text', ...ids, '--revision', revision, '--password', 'x']), /Invalid document option/);
  await assert.rejects(runDocument(['text', ...ids, '--revision', revision], { request }), error => error.reason === 'password' && error.code === 'MEDIAWELL_CONTENT_REFUSED');
});

test('text, HTML and converted documents read through the same verbs, sanitised, with an honest encoding', async () => {
  const { openTextDocument, decodeText, documentFormat } = await import('../../shared/document-read.mjs');
  const { runDocument } = await import('../document-cli.mjs');
  assert.equal(documentFormat('a.html002'), 'html');
  assert.equal(documentFormat('dump.sql'), null);
  assert.deepEqual(decodeText(Buffer.from('caf\xe9', 'latin1')).encoding, { name: 'windows-1252', label: 'Windows-1252', basis: 'guessed' });
  assert.equal(decodeText(Buffer.from('café')).encoding.basis, 'utf-8');
  assert.equal(decodeText(Buffer.from('<meta charset="iso-8859-2"><p>\xe9', 'latin1'), { html: true }).encoding.basis, 'declared');
  const page = '<p onclick="x()">Hi <a href="http://e.invalid/">link</a><img src="http://e.invalid/i.png" alt="Pic"><script>alert(1)</script></p><iframe src="http://e.invalid/">no</iframe>';
  const ids = ['a'.repeat(32), 'b'.repeat(32)], revision = 'c'.repeat(64);
  const make = (name, bytes, html) => async ({ action, input }) => {
    if (action === 'browse-inspect') return { name, sizeBytes: bytes.length };
    if (action === 'browse-convert') return { html, truncated: false };
    return { sizeBytes: bytes.length, data: bytes.subarray(input.offset, input.offset + input.length).toString('base64') };
  };
  for (const [name, bytes, html] of [['x.html', Buffer.from(page)], ['x.docx', Buffer.from('PK'), page]]) {
    const result = await runDocument(['text', ...ids, '--revision', revision], { request: make(name, bytes, html) });
    assert.equal(result.text, 'Hi link Pic');
    assert.equal(result.pages, 1);
  }
  const plain = await runDocument(['text', ...ids, '--revision', revision], { request: make('n.txt', Buffer.from('caf\xe9', 'latin1')) });
  assert.equal(plain.encoding.basis, 'guessed');
  assert.equal((await runDocument(['page', ...ids, '--revision', revision], { request: make('n.md', Buffer.from('# hi')) })).hasText, true);
  await assert.rejects(runDocument(['text', ...ids, '--revision', revision], { request: make('dump.sql', Buffer.from('x')) }), error => error.reason === 'unsupported');
  const big = Buffer.alloc(3 * 1024 * 1024, 'a');
  const cut = await openTextDocument({ format: 'text', size: big.length, read: async (o, l) => big.subarray(o, o + l) });
  assert.equal(cut.content.truncated, true);
  assert.equal(cut.content.text.length, 1024 * 1024);
});

test('made documents wait in the engine, never here, and read through the same verbs', async () => {
  const { DERIVED_FORMATS, documentFormat, untilPrepared, DocumentRefused } = await import('../../shared/document-read.mjs');
  const { runDocument } = await import('../document-cli.mjs');
  assert.deepEqual([...DERIVED_FORMATS], ['slides', 'sheet', 'wordproc', 'epub']);
  for (const [name, format] of [['a.PPT', 'slides'], ['a.key', 'slides'], ['a.odp', 'slides'], ['a.xls', 'sheet'], ['a.602', 'wordproc'], ['a.wpd', 'wordproc'], ['a.epub', 'epub'], ['a.sql.ppt', null], ['a.pages', null]]) assert.equal(documentFormat(name), format, name);
  let asked = 0, waits = 0;
  const answer = await untilPrepared({ prepare: async () => ({ state: ++asked < 3 ? 'preparing' : 'ready' }), onWait: () => waits++, sleep: async () => {} });
  assert.deepEqual([answer.state, asked, waits], ['ready', 3, 1]);
  await assert.rejects(untilPrepared({ prepare: async () => ({ state: 'preparing' }), withinMs: 0, sleep: async () => {} }), error => error instanceof DocumentRefused && error.reason === 'timeout');
  const stopped = AbortSignal.abort();
  await assert.rejects(untilPrepared({ prepare: async () => assert.fail('asked'), signal: stopped }), error => error.reason === 'cancelled');
  const ids = ['a'.repeat(32), 'b'.repeat(32)], revision = 'c'.repeat(64), made = Buffer.from('## First\n\nharbour,12\n');
  const request = async ({ action, input }) => {
    if (action === 'browse-inspect') return { name: 'book.xls', sizeBytes: 9 };
    if (action === 'browse-prepare') return { state: 'ready', pdfBytes: 0, textBytes: made.length };
    assert.deepEqual([action, input.output], ['browse-derived', 'text']);
    return { data: made.subarray(input.offset, input.offset + input.length).toString('base64') };
  };
  assert.match((await runDocument(['text', ...ids, '--revision', revision], { request })).text, /harbour,12/);
  await assert.rejects(runDocument(['text', ...ids, '--revision', revision], { request: async ({ action }) => action === 'browse-inspect' ? { name: 'old.ppt' } : { state: 'needs-tool', message: 'LibreOffice is not installed.' } }),
    error => /LibreOffice is not installed/.test(error.message) && error.code === 'MEDIAWELL_CONTENT_REFUSED');
});

test('the desktop package carries the CLI, the shared seam and the library', async () => {
  const builder = require('../archive-builder.cjs');
  for (const file of ['shared/document-read.mjs', 'desktop/document-cli.mjs']) assert.ok(builder.files.includes(file), file);
  assert.ok(builder.files.some(file => file.startsWith('node_modules/pdfjs-dist/')));
  assert.ok(builder.files.includes('!node_modules/@napi-rs/**'));
  // The named files the package inspector requires, and which the builder's glob must reach.
  const glob = builder.files.find(file => file.startsWith('node_modules/pdfjs-dist/'));
  const { requiredPdfjsFiles, missingPdfjsFiles } = require('../tools/pdfjs-package-files.cjs');
  const root = path.join(__dirname, '../..');
  const required = requiredPdfjsFiles(root);
  for (const folder of ['cmaps', 'wasm', 'iccs']) assert.equal(required.filter(file => file.includes(`/${folder}/`)).length, (await fs.readdir(path.join(root, 'node_modules/pdfjs-dist', folder))).length, folder);
  assert.ok(required.includes('node_modules/pdfjs-dist/cmaps/UniJIS-UTF16-H.bcmap'));
  for (const file of required) {
    const inside = file.slice('node_modules/pdfjs-dist/'.length);
    assert.ok(glob.includes(`${path.dirname(inside)}/*`) || glob.includes(inside), file);
  }
  assert.deepEqual(missingPdfjsFiles(root, required), []);
  const lost = 'node_modules/pdfjs-dist/cmaps/Adobe-Korea1-2.bcmap';
  assert.deepEqual(missingPdfjsFiles(root, required.filter(file => file !== lost)), [lost]);
  const lock = JSON.parse(await fs.readFile(path.join(__dirname, '../../package.json'), 'utf8'));
  assert.match(lock.dependencies['pdfjs-dist'], /^\d+\.\d+\.\d+$/);
});
