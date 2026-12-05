'use strict';
// The Document screen in chrome-headless-shell or hidden Electron: the real folder screen, controller and PDF.js worker, generated PDFs,
// and a fake engine over HTTP that sends the app's own page policy, so a blocked worker, font or decoder fails here.
// Run: `node desktop/tests/document-screen.browser.cjs [folder for screenshots]`. Not part of `npm test`: it builds.
// For Electron, set MW_DOCUMENT_FIXTURE_SCRATCH to a fresh absolute directory and run this file with the dev Electron binary.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const pdfs = require('./fixtures/pdf-fixtures.cjs');
const { installFigureStall, checkFigureStalls } = require('./fixtures/document-figure-stalls.cjs');
const { ENGINE_CSP } = require('../archive-security.cjs');

const root = path.resolve(__dirname, '../..');
const electron = process.versions.electron ? require('electron') : null;
const PASSWORD = 'made-up secret';
const LOCATION = 'a'.repeat(32);
const hex = (n, width) => n.toString(16).padStart(width, '0');

function chromeShell() {
  if (process.env.CHROME_HEADLESS_SHELL) return process.env.CHROME_HEADLESS_SHELL;
  const found = spawnSync('/usr/bin/find', [path.join(os.homedir(), 'Library/Caches/ms-playwright'), path.join(os.homedir(), '.cache/puppeteer'), '-type', 'f', '-name', 'chrome-headless-shell'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
  if (!found.length) throw new Error('Set CHROME_HEADLESS_SHELL to a chrome-headless-shell binary.');
  return found[0];
}

// A server standing for "the internet": a page that loads anything from it is a failure.
const REMOTE_PAGE = name => `<!doctype html><html><head><title>Hidden title</title><meta http-equiv="refresh" content="0;url=http://127.0.0.1:{{PORT}}/refresh"><base href="http://127.0.0.1:{{PORT}}/"><link rel="stylesheet" href="http://127.0.0.1:{{PORT}}/style.css"><script>window.__ran = 1; fetch('http://127.0.0.1:{{PORT}}/script')</script></head><body onload="window.__ran = 2"><h1>Quarterly notes</h1><p>Plain <b>bold</b> and <i>italic</i> words, <a href="http://127.0.0.1:{{PORT}}/link" onclick="window.__ran = 3">a link</a>.</p><img src="http://127.0.0.1:{{PORT}}/pic.png" alt="Remote picture"><iframe src="http://127.0.0.1:{{PORT}}/frame">frame text</iframe><ul><li>First point</li><li>Second point</li></ul><table><tr><th>Name</th><th>Count</th></tr><tr><td>Boats</td><td>4</td></tr></table></body></html>`;
const BIG_TEXT = Buffer.from('A line of made-up words in a very long file.\n'.repeat(30_000));

function listing(remotePort) {
  const kinds = { 'Notes.md': 'text', 'Old.txt': 'text', 'Big.txt': 'text', 'dump.sql': 'unsupported' };
  const more = { 'Page.html': Buffer.from(REMOTE_PAGE().replaceAll('{{PORT}}', remotePort)), 'Notes.md': Buffer.from('# Notes\n\nSome *made-up* words.\n'), 'Old.txt': Buffer.from('caf\xe9 \x93quoted\x94 words', 'latin1'), 'Big.txt': BIG_TEXT,
    'Many.html': Buffer.from('<html><body>' + '<p>a</p>'.repeat(240_000) + '</body></html>'), 'Letter.docx': Buffer.from('PK made up'), 'Broken.docx': Buffer.from('PK made up too'), 'dump.sql': Buffer.from('DROP TABLE people;'), 'Legacy.html001': Buffer.from('<html><head><meta charset="iso-8859-1"></head><body><p>caf\xe9 legacy</p></body></html>', 'latin1') };
  const files = { 'Essay.pdf': pdfs.textPdf(24), 'Figures.pdf': pdfs.figuresPdf(), 'Scan.pdf': pdfs.scanPdf(3), 'Locked.pdf': pdfs.textPdf(3, { password: PASSWORD }), 'Broken.pdf': pdfs.garbagePdf(), 'Web page.pdf': Buffer.from('<!doctype html><script>alert(1)</script>'), 'Scripted.pdf': pdfs.scriptedPdf(), 'Huge page.pdf': pdfs.hugePagePdf(), 'Slides.pages': Buffer.from('PK made up'), 'Deck.pptx': Buffer.from('PK made up deck'), 'Words only.pptx': Buffer.from('PK made up words'), 'Old deck.ppt': Buffer.from('made up old deck'), 'Stuck.ppt': Buffer.from('made up stuck deck'), 'Book.xls': Buffer.from('made up book'), 'Old scan.pdf': pdfs.jpxScanPdf(), 'Slow.pdf': pdfs.textPdf(2), 'Dies.pdf': pdfs.textPdf(3000), ...more };
  const items = Object.entries(files).map(([name, bytes], index) => ({ locationId: LOCATION, itemId: hex(index + 1, 32), revision: hex(index + 1, 64), name, folder: '', kind: kinds[name] ?? 'document', availability: 'available', sizeBytes: bytes.length, width: null, height: null, duration: null, catalogueId: null, previewState: 'unsupported' }));
  const id = name => items.find(item => item.name === name).itemId;
  return { items, bytes: new Map(items.map(item => [item.itemId, files[item.name]])), names: new Map(items.map(item => [item.itemId, item.name])), slow: id('Slow.pdf'), dies: id('Dies.pdf') };
}

const DECK = pdfs.textPdf(3);
const MADE_TEXT = { 'Words only.pptx': Buffer.from('## Slide 1\n\nThe words of a slide.\n'), 'Book.xls': Buffer.from('## First\n\nharbour,12\n') };

function serve(dist, { items, bytes, names, slow, dies }) {
  const requests = [];
  const asked = new Map();
  // What the engine answers about a presentation or sheet: at once, whatever the conversion is doing.
  const form = name => {
    const times = (asked.get(name) ?? 0) + 1;
    asked.set(name, times);
    if (name === 'Deck.pptx') return times < 3 ? { state: 'preparing' } : { state: 'ready', pdfBytes: DECK.length, textBytes: 10 };
    if (name === 'Words only.pptx') return { state: 'ready', pdfBytes: 0, textBytes: MADE_TEXT[name].length, message: 'LibreOffice is not installed. With it, MultiWell can read presentations as slides, spreadsheets and old word-processor files.', missing: ['LibreOffice'] };
    if (name === 'Book.xls') return { state: 'ready', pdfBytes: 0, textBytes: MADE_TEXT[name].length };
    if (name === 'Old deck.ppt') return { state: 'needs-tool', missing: ['LibreOffice'], message: 'LibreOffice is not installed. With it, MultiWell can read presentations as slides, spreadsheets and old word-processor files.' };
    if (name === 'Stuck.ppt') return { state: 'failed', message: 'This document took too long to read. The original is unchanged.' };
    throw new Error(`the window asked to prepare ${name}, which it reads itself`);
  };
  let readsOfDies = 0;
  const answer = (item, url) => {
    const data = bytes.get(item), offset = Number(url.searchParams.get('offset')), part = data.subarray(offset, offset + Number(url.searchParams.get('length')));
    return { mime: /\.pdf$/.test(names.get(item)) ? 'application/pdf' : 'text/plain', offset, length: part.length, sizeBytes: data.length, eof: offset + part.length >= data.length, data: part.toString('base64') };
  };
  const state = { locationId: LOCATION, engineEpoch: 'epoch-1', name: 'Exhibition research', displayPath: '/made/up/Exhibition research', discovery: 'complete', inventoryComplete: true, foundCount: items.length, foundBytes: 1000, skipped: 0, limitReached: false };
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.pfb': 'application/octet-stream', '.bcmap': 'application/octet-stream', '.wasm': 'application/wasm' };
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    const headers = { 'Content-Security-Policy': ENGINE_CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
    const json = (status, value) => { res.writeHead(status, { ...headers, 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const url = new URL(req.url, 'http://fixture');
    if (url.pathname === `/api/browse/locations/${LOCATION}`) return json(200, state);
    if (url.pathname === `/api/browse/locations/${LOCATION}/availability`) return json(200, { locationId: LOCATION, engineEpoch: 'epoch-1', root: 'available' });
    if (url.pathname === `/api/browse/locations/${LOCATION}/items`) return json(200, { locationId: LOCATION, engineEpoch: 'epoch-1', cursor: null, foundCount: items.length, discovery: 'complete', inventoryComplete: true, items });
    const read = url.pathname.match(/^\/api\/browse\/items\/[0-9a-f]{32}\/([0-9a-f]{32})\/read$/);
    if (read) {
      if (read[1] === slow) return setTimeout(() => json(200, answer(read[1], url)), 400);
      if (read[1] === dies && ++readsOfDies > 3) return json(409, { detail: 'The source changed since it was listed. Open the folder again to refresh it.' });
      const data = bytes.get(read[1]), length = Number(url.searchParams.get('length'));
      if (/\.sql$/.test(names.get(read[1]))) return json(415, { detail: 'This file kind is not supported for this view.' });
      if (/\.pdf$/.test(names.get(read[1])) && !data.subarray(0, 1024).includes('%PDF-')) return json(415, { detail: 'This file is not a PDF, so MultiWell does not read it.' });
      if (length > 1024 * 1024) return json(413, { detail: 'Ask for at most 1 MiB at a time.' });
      return json(200, answer(read[1], url));
    }
    const prepared = url.pathname.match(/^\/api\/browse\/items\/[0-9a-f]{32}\/([0-9a-f]{32})\/prepare$/);
    if (prepared) { assert.equal(req.method, 'POST'); return json(200, form(names.get(prepared[1]))); }
    const derived = url.pathname.match(/^\/api\/browse\/items\/[0-9a-f]{32}\/([0-9a-f]{32})\/derived$/);
    if (derived) {
      const data = url.searchParams.get('output') === 'pdf' ? DECK : MADE_TEXT[names.get(derived[1])];
      const offset = Number(url.searchParams.get('offset')), part = data.subarray(offset, offset + Number(url.searchParams.get('length')));
      return json(200, { offset, length: part.length, sizeBytes: data.length, eof: offset + part.length >= data.length, data: part.toString('base64') });
    }
    const converted = url.pathname.match(/^\/api\/browse\/items\/[0-9a-f]{32}\/([0-9a-f]{32})\/convert$/);
    if (converted) {
      const name = names.get(converted[1]);
      if (name === 'Broken.docx') return json(422, { detail: 'This document could not be read. It may be damaged. The original is unchanged.' });
      // What textutil makes: styled paragraphs, a title, a remote image and a script nobody asked for.
      return json(200, { locationId: LOCATION, itemId: converted[1], revision: hex(1, 64), format: 'docx', mime: 'text/html', truncated: false,
        html: '<html><head><title>Hidden</title><style>p.p1{font:12px Times}</style></head><body><p class="p1" style="color:red"><span class="s1">Dear colleague, the <b>Word</b> letter says hello.</span></p><img src="http://remote.invalid/x.png"><script>window.__ran = 9</script></body></html>' });
    }
    if (url.pathname.startsWith('/api/')) return json(200, { association: null, target: {} });
    const file = path.join(dist, url.pathname === '/' ? 'src/document-screens.test.html' : decodeURIComponent(url.pathname));
    if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404, headers); res.end(); return; }
    res.writeHead(200, { ...headers, 'Content-Type': types[path.extname(file)] ?? 'application/octet-stream' });
    res.end(fs.readFileSync(file));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, requests, origin: `http://127.0.0.1:${server.address().port}` })));
}

function remoteServer() {
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('remote'); });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, hits, port: server.address().port })));
}

async function browser(profile, extra = []) {
  const child = spawn(chromeShell(), ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--window-size=1440,960', ...extra, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const socketUrl = await new Promise((resolve, reject) => {
    let text = '';
    child.stderr.on('data', chunk => { text += chunk; const found = text.match(/DevTools listening on (ws:\S+)/); if (found) resolve(found[1]); });
    child.once('exit', () => reject(new Error('chrome-headless-shell ended early: ' + text.slice(-400))));
  });
  const socket = new WebSocket(socketUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let next = 0;
  const waiting = new Map(), events = [];
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id && waiting.has(message.id)) { const { resolve, reject } = waiting.get(message.id); waiting.delete(message.id); message.error ? reject(new Error(message.error.message)) : resolve(message.result); }
    else if (message.method) events.push(message);
  };
  const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const id = ++next; waiting.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params, sessionId })); });
  const { targetId } = await call('Target.createTarget', { url: 'about:blank', width: 1440, height: 960 });
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => call(method, params, sessionId);
  return connectPage(page, events, () => { socket.close(); child.kill('SIGKILL'); });
}

async function hiddenElectron(profile) {
  fs.mkdirSync(profile, { recursive: true });
  electron.app.setPath('userData', profile);
  electron.app.setPath('sessionData', profile);
  electron.app.enableSandbox();
  await electron.app.whenReady();
  electron.app.dock?.hide();
  const win = new electron.BrowserWindow({
    width: 1440, height: 960, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true },
  });
  assert.equal(win.isVisible(), false);
  await win.loadURL('about:blank');
  const devtools = win.webContents.debugger;
  const events = [];
  devtools.attach('1.3');
  devtools.on('message', (_event, method, params) => events.push({ method, params }));
  const page = async (method, params) => {
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Electron ${method} did not return: ${params?.expression?.slice(0, 100) ?? ''}`)), 15_000);
    });
    try { return await Promise.race([devtools.sendCommand(method, params), expired]); }
    finally { clearTimeout(timer); }
  };
  return connectPage(page, events, () => win.destroy());
}

async function connectPage(page, events, stop) {
  for (const domain of ['Runtime', 'Log', 'Page']) await page(`${domain}.enable`);
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 2, mobile: false });
  const evaluate = async expression => {
    const { result, exceptionDetails } = await page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const until = async (expression, label, ms = 20_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await evaluate(expression);
      if (value) return value;
      if (Date.now() > end) throw new Error(`Timed out: ${label}\n${await evaluate('document.body.innerText.slice(0, 600)')}`);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  };
  return { page, evaluate, until, events, stop };
}

const CAP = `document.querySelector('.do-cap')?.textContent`;
const PAINTED = `(() => { const c = document.querySelector('.do-sheet canvas'); if (!c || !c.width) return false; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let i = 0; i < d.length; i += 4) if (d[i] < 245 || d[i + 3] < 245 && d[i + 3] > 0) return true; return false; })()`;

async function main() {
  const shots = process.argv[2] ? path.resolve(process.argv[2]) : null;
  const keptScratch = process.env.MW_DOCUMENT_FIXTURE_SCRATCH;
  if (electron && !keptScratch) throw new Error('Set MW_DOCUMENT_FIXTURE_SCRATCH for the Electron run.');
  if (keptScratch && (!path.isAbsolute(keptScratch) || fs.readdirSync(keptScratch).length)) {
    throw new Error('MW_DOCUMENT_FIXTURE_SCRATCH must be an empty directory with an absolute path.');
  }
  const scratch = keptScratch || fs.mkdtempSync(path.join(os.tmpdir(), 'document-screen-'));
  const dist = path.join(scratch, 'dist');
  let chrome, engine, remote;
  try {
    const built = spawnSync('node', ['node_modules/vite/bin/vite.js', 'build', '--config', 'vite.fixture.config.ts'], { cwd: path.join(root, 'web'), env: { ...process.env, MW_FIXTURE_OUT: dist }, encoding: 'utf8' });
    if (built.status !== 0) throw new Error('Fixture build failed: ' + built.stderr);
    remote = await remoteServer();
    const files = listing(remote.port);
    engine = await serve(dist, files);
    chrome = await (electron ? hiddenElectron : browser)(path.join(scratch, 'profile'));
    const { page, evaluate, until, events } = chrome;
    await page('Page.addScriptToEvaluateOnNewDocument', { source: `(${installFigureStall})()` });
    const shot = async name => { if (shots) { fs.mkdirSync(shots, { recursive: true }); fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from((await page('Page.captureScreenshot', { format: 'png' })).data, 'base64')); } };
    const tile = name => `[...document.querySelectorAll('.mw-tile')].find(card => card.textContent.includes(${JSON.stringify(name)}))`;
    const openFile = async name => { await until(tile(name) + ' && true', `tile ${name}`); await evaluate(`${tile(name)}.click()`); };
    const back = async () => { await evaluate(`document.querySelector('.aw-back').click()`); await until(`!!document.querySelector('.mw-tile')`, 'back at the folder'); };
    const load = async query => { await page('Page.navigate', { url: `${engine.origin}/${query}` }); await until(`!!document.querySelector('.mw-tile')`, 'folder'); };

    await load('');
    await shot('folder');
    // Has text: page 1, thumbnails, a real text layer, page turns, and the way back.
    await openFile('Essay.pdf');
    assert.equal(await until(CAP + ` === 'Essay.pdf, page 1 of 24' && ${CAP}`, 'page 1'), 'Essay.pdf, page 1 of 24');
    await until(PAINTED, 'page painted');
    await until(`document.querySelector('.textLayer')?.textContent.includes('Exhibition essay')`, 'text layer');
    await until(`document.querySelectorAll('.do-pg img').length >= 3`, 'thumbnails');
    assert.ok(await evaluate(`document.querySelectorAll('.do-pgw').length < 16`), 'only nearby thumbnails exist');
    assert.equal(await evaluate(`document.querySelector('.aw-back').textContent`), 'Back to Exhibition research');
    assert.equal(await evaluate(`document.querySelector('.do-loc').textContent`), `Document ${files.items.findIndex(item => item.name === 'Essay.pdf') + 1} of ${files.items.filter(item => item.kind !== 'unsupported').length}`);
    assert.equal(await evaluate(`[...document.querySelectorAll('.do-acts button')].map(button => button.textContent + ':' + button.disabled).join()`), 'Add to a selection:true,Show figures:false');
    assert.ok(await evaluate(`parseFloat(getComputedStyle(document.querySelector('.do-sheet canvas')).width) >= 800`), 'the page reads at a comfortable size');
    await shot('document-text');
    await evaluate(`document.querySelector('[aria-label="Next page"]').click()`);
    await until(CAP + ` === 'Essay.pdf, page 2 of 24'`, 'next page');
    await until(`document.querySelector('.textLayer')?.textContent.includes('page 2')`, 'text follows the page');
    // The old words go at once, and quick turns end with this page's words alone.
    const seen = await evaluate(`(async () => { document.querySelector('[aria-label="Next page"]').click(); await new Promise(requestAnimationFrame); return document.querySelector('.do-words').textContent; })()`);
    assert.ok(!seen.includes('page 2'), 'old words left over a new page');
    await until(CAP + ` === 'Essay.pdf, page 3 of 24'`, 'quick turn');
    await evaluate(`(async () => { for (let turn = 0; turn < 6; turn++) { document.querySelector('[aria-label="Next page"]').click(); await new Promise(requestAnimationFrame); } })()`);
    await until(CAP + ` === 'Essay.pdf, page 9 of 24'`, 'quick turns');
    await until(`document.querySelector('.textLayer')?.textContent.includes('page 9')`, 'the last page turned to');
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(await evaluate(`document.querySelectorAll('.textLayer').length + ':' + document.querySelector('.textLayer').textContent.includes('page 8')`), '1:false');
    await evaluate(`window.fixtureBrowse.openDocument(${JSON.stringify(files.items[0].itemId)}, 2)`);
    await until(CAP + ` === 'Essay.pdf, page 2 of 24'`, 'back to page 2');
    await page('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await until(CAP + ` === 'Essay.pdf, page 3 of 24'`, 'arrow key');
    await evaluate(`document.querySelector('[aria-label="Page 5"]').click()`);
    await until(CAP + ` === 'Essay.pdf, page 5 of 24'`, 'thumbnail turns the page');
    await back();
    // A requested page, as a search result asks for it, and past the end stops at the last page.
    const essay = files.items[0].itemId;
    await evaluate(`window.fixtureBrowse.openDocument(${JSON.stringify(essay)}, 8)`);
    await until(CAP + ` === 'Essay.pdf, page 8 of 24'`, 'requested page');
    await until(`document.querySelector('.do-pgw.sel em')?.textContent === '8'`, 'its thumbnail is selected');
    await until(`document.querySelector('.textLayer')?.textContent.includes('page 8')`, 'its words');
    await until(`document.querySelector('.do-pgw.sel img')?.complete`, 'its thumbnail');
    await shot('document-requested-page');
    await back();
    await evaluate(`window.fixtureBrowse.openDocument(${JSON.stringify(essay)}, 99)`);
    await until(CAP + ` === 'Essay.pdf, page 24 of 24'`, 'past the end');
    await back();
    // The checked reader shows real crops and nearby words from the selected PDF page.
    await openFile('Figures.pdf');
    await until(CAP + ` === 'Figures.pdf, page 1 of 3'`, 'the illustrated PDF');
    assert.equal(await evaluate(`document.querySelector('[data-part="figures"]') === null`), true);
    const toggleFigures = () => evaluate(`[...document.querySelectorAll('.do-acts button')].find(button => button.textContent === 'Show figures').click()`);
    const figurePanel = "document.querySelector('[data-part=figures]')";
    const figures = async (length) => {
      await until(`${figurePanel}?.querySelectorAll('img').length === ${length}`, 'the figures for the current page');
      return evaluate(`Promise.all([...(${figurePanel}).querySelectorAll('img')].map(async image => {
        await image.decode();
        const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
        const ctx = canvas.getContext('2d'); ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        const pixel = [...ctx.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data];
        return [image.closest('li').textContent, pixel.indexOf(Math.max(...pixel.slice(0, 3)))];
      }))`);
    };
    const beforeStalls = events.length;
    await checkFigureStalls(chrome, {
      panel: figurePanel, toggle: toggleFigures, figures,
      next: () => evaluate(`document.querySelector('[aria-label="Next page"]').click()`),
      previous: () => evaluate(`document.querySelector('[aria-label="Previous page"]').click()`),
    });
    assert.deepEqual(events.slice(beforeStalls).filter(event => event.method === 'Runtime.exceptionThrown'), [], 'the figure stalls caused no uncaught renderer errors');
    await until(CAP + ` === 'Figures.pdf, page 1 of 3'`, 'back on page 1 after the stall checks');
    const previewWorkers = 'window.figureStall.previewWorkers()';
    const beforeDraws = await evaluate(previewWorkers);
    await toggleFigures();
    let cards = await figures(2);
    assert.match(cards[0][0], /The red boat at the harbour.*Figures.pdf, page 1/s);
    assert.match(cards[1][0], /The blue shed beside the pier.*Figures.pdf, page 1/s);
    assert.doesNotMatch(cards[0][0], /blue shed/);
    assert.doesNotMatch(cards[1][0], /red boat/);
    assert.deepEqual(cards.map(card => card[1]), [0, 2], 'each figure preview contains the right picture');
    await evaluate(`(${figurePanel}).querySelectorAll('li button')[1].click()`);
    await until(`${CAP} === 'Figures.pdf, page 1 of 3' &&
      document.querySelector('.do-figure-focus')?.getBoundingClientRect().bottom <= document.querySelector('.do-mid').getBoundingClientRect().bottom`,
    'picking the lower figure scrolls to its source on page 1');
    await shot('document-figures');
    await evaluate(`document.querySelector('[aria-label="Next page"]').click()`);
    await until(`${CAP} === 'Figures.pdf, page 2 of 3' && (${figurePanel}).textContent.includes('No figures on this page.')`, 'a page without figures');
    await evaluate(`document.querySelector('[aria-label="Next page"]').click()`);
    await until(CAP + ` === 'Figures.pdf, page 3 of 3'`, 'the third page');
    cards = await figures(1);
    assert.match(cards[0][0], /The red boat seen from the south.*Figures.pdf, page 3/s);
    assert.equal(cards[0][1], 0, 'the rotated reuse has its own crop');
    await evaluate(`(${figurePanel}).querySelector('li button').click()`);
    await until(`${CAP} === 'Figures.pdf, page 3 of 3' && !!document.querySelector('.do-figure-focus')`, 'the selected figure points to page 3');
    assert.deepEqual(await evaluate(previewWorkers), { opens: beforeDraws.opens + 1, live: 1 },
      'three successful page draws prepare the checked preview PDF once');
    await toggleFigures();
    assert.equal(await evaluate(`${figurePanel} === null`), true);
    await until(`${previewWorkers}.live === 0`, 'closing the panel releases the idle preview worker');
    await toggleFigures();
    await figures(1);
    assert.deepEqual(await evaluate(previewWorkers), { opens: beforeDraws.opens + 2, live: 1 },
      'reopening the panel prepares a fresh preview PDF');
    const scan = files.items.find(item => item.name === 'Scan.pdf').itemId;
    await evaluate(`window.fixtureOpenCitedPage(${JSON.stringify(scan)}, 1)`);
    await until(`${CAP} === 'Scan.pdf, page 1 of 3' && ${previewWorkers}.live === 0`, 'changing documents releases the preview worker');
    await back();
    // Scanned.
    await openFile('Scan.pdf');
    await until(`document.querySelector('.do-scan')?.textContent.includes('This is a scan, so its words cannot be searched yet.')`, 'scan banner');
    await until(PAINTED, 'scan painted');
    const missingPage = `[...document.querySelectorAll('.do-scan')].find(node => node.textContent.includes('is no longer in this PDF.'))?.textContent ?? ''`;
    assert.equal(await evaluate(missingPage), '', 'opening a scan from Files has no missing citation');
    assert.equal(await evaluate(`document.querySelector('.do-scan button').textContent`), 'Make this folder searchable…');
    await until(`(async () => { const picture = document.querySelector('.do-pgw.sel img'); if (!picture) return false; await picture.decode(); const c = document.createElement('canvas'); c.width = picture.naturalWidth; c.height = picture.naturalHeight; const x = c.getContext('2d'); x.drawImage(picture, 0, 0); const d = x.getImageData(0, 0, c.width, c.height).data; for (let i = 0; i < d.length; i += 4) if (d[i] < 200) return true; return false; })()`, 'the thumbnail shows the page');
    await shot('document-scan');
    await back();
    await evaluate(`window.fixtureOpenCitedPage(${JSON.stringify(scan)}, 2)`);
    await until(CAP + ` === 'Scan.pdf, page 2 of 3'`, 'existing cited page');
    await evaluate(`document.querySelector('[aria-label="Next page"]').click()`);
    await until(CAP + ` === 'Scan.pdf, page 3 of 3'`, 'turn after a valid citation');
    assert.equal(await evaluate(missingPage), '', 'turning away from a valid citation does not make it missing');
    await back();
    await evaluate(`window.fixtureOpenCitedPage(${JSON.stringify(scan)}, 9)`);
    await until(CAP + ` === 'Scan.pdf, page 3 of 3'`, 'a missing cited page falls back to the last page');
    assert.equal(await evaluate(missingPage), 'The page this search result pointed to is no longer in this PDF. Search again to find the current reading.');
    await back();
    await openFile('Old scan.pdf');
    await until(`!!document.querySelector('.do-scan')`, 'JPEG 2000 scan banner');
    await until(PAINTED, 'JPEG 2000 painted under the page policy');
    await back();
    // Leaving while it opens ends the reading: no further reads of that file.
    const readsOf = item => engine.requests.filter(url => url.includes(`/${item}/read`)).length;
    await openFile('Slow.pdf');
    await until(`!!document.querySelector('.do-wait')`, 'opening');
    await new Promise(resolve => setTimeout(resolve, 100));
    await back();
    await new Promise(resolve => setTimeout(resolve, 600));
    const after = readsOf(files.slow);
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(readsOf(files.slow), after, 'reads went on after leaving');
    // The file going away under a reading screen says so; it does not sit there looking normal.
    await openFile('Dies.pdf');
    await until(`document.querySelector('.do-failed')?.textContent.includes('changed since it was listed')`, 'a dead reader shows');
    await back();
    // Password.
    await openFile('Locked.pdf');
    await until(`document.querySelector('.do-lock')?.textContent.includes('The password is not saved.')`, 'password card');
    assert.equal(await evaluate(CAP), 'Locked.pdf');
    await shot('document-locked');
    const type = value => evaluate(`(() => { const input = document.querySelector('.do-pw input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await type('not the one');
    await evaluate(`document.querySelector('.do-lock button[type=submit]').click()`);
    await until(`document.querySelector('.do-wrong')?.textContent.includes('did not open')`, 'wrong password');
    await until(`document.querySelector('.do-pw input') && !document.querySelector('.do-pw input').disabled`, 'asks again');
    assert.equal(await evaluate(`document.querySelector('.do-pw input').value`), '');
    await shot('document-locked-wrong');
    await type(PASSWORD);
    await evaluate(`document.querySelector('[aria-label="Show password"]').click()`);
    assert.equal(await evaluate(`document.querySelector('.do-pw input').type`), 'text');
    await evaluate(`document.querySelector('.do-lock button[type=submit]').click()`);
    await until(CAP + ` === 'Locked.pdf, page 1 of 3'`, 'unlocked');
    await until(`document.querySelector('.textLayer')?.textContent.includes('page 1')`, 'unlocked words');
    await toggleFigures();
    await until(`${figurePanel}?.textContent.includes('No figures on this page.')`, 'figure previews can read the unlocked PDF');
    assert.ok(!(await evaluate(`document.documentElement.outerHTML + JSON.stringify({ ...localStorage, ...sessionStorage }) + location.href`)).includes(PASSWORD), 'password left the form');
    await back();
    assert.ok(!engine.requests.some(url => decodeURIComponent(url).includes(PASSWORD)), 'password in a request');
    // Damaged or not a PDF: a calm message, and the app carries on.
    await openFile('Broken.pdf');
    await until(`document.querySelector('.do-failed')?.textContent.includes('could not be read')`, 'damaged message');
    await shot('document-damaged');
    await back();
    await openFile('Web page.pdf');
    await until(`document.querySelector('.do-failed')?.textContent.includes('is not a PDF')`, 'refusal message');
    await back();
    // Scripts and forms in a PDF do nothing, and a huge page stays inside the canvas limit.
    await openFile('Scripted.pdf');
    await until(PAINTED, 'scripted painted');
    await back();
    await openFile('Huge page.pdf');
    await until(PAINTED, 'huge page painted');
    assert.ok(await evaluate(`(() => { const c = document.querySelector('.do-sheet canvas'); return c.width * c.height <= 16000000; })()`), 'canvas bounded');
    await back();
    // Text-like documents (ticket 25): sanitised, read-only, no thumbnails, no page turning, nothing requested from outside.
    const BODY = `document.querySelector('.do-text')?.textContent ?? ''`;
    await openFile('Page.html');
    await until(`(${BODY}).includes('Quarterly notes')`, 'html text');
    assert.equal(await evaluate(CAP), 'Page.html');
    const html = await evaluate(`(() => { const doc = document.querySelector('.do-html'); return { text: doc.textContent, anchors: doc.querySelectorAll('a,img,script,iframe,link,meta,base,style,title,[href],[src],[style],[onclick],[class],[id]').length, tags: [...doc.querySelectorAll('*')].map(node => node.tagName).sort().filter((tag, at, all) => all.indexOf(tag) === at).join(), ran: window.__ran ?? null }; })()`);
    assert.match(html.text, /Remote picture/, 'alt text stays');
    assert.match(html.text, /a link/, 'link words stay');
    assert.doesNotMatch(html.text, /Hidden title|frame text/);
    assert.equal(html.anchors, 0, 'nothing loadable or active survives');
    assert.deepEqual(html.tags.split(',').filter(tag => !['H1', 'P', 'B', 'I', 'SPAN', 'UL', 'LI', 'TABLE', 'TBODY', 'TR', 'TH', 'TD', 'DIV'].includes(tag)), []);
    assert.equal(html.ran, null, 'the script did not run');
    assert.equal(await evaluate(`document.querySelectorAll('.do-pages, .do-pgw, [aria-label="Previous page"], [aria-label="Next page"]').length`), 0, 'no thumbnails or page buttons');
    assert.equal(await evaluate(`[...document.querySelectorAll('.do-acts button')].map(button => button.textContent + ':' + button.disabled).join()`), 'Add to a selection:true,Show figures:true');
    assert.equal(await evaluate(`document.querySelectorAll('.do-note').length`), 0, 'no note for a plain UTF-8 file');
    assert.equal(await evaluate(`location.href.startsWith(${JSON.stringify(engine.origin)})`), true);
    await evaluate(`document.querySelector('.do-html span')?.click()`);
    await shot('document-html');
    await back();
    assert.deepEqual(remote.hits, [], 'nothing was requested from outside');
    await openFile('Notes.md');
    await until(`(${BODY}).includes('Some *made-up* words.')`, 'markdown shown as written');
    await back();
    await openFile('Old.txt');
    await until(`(${BODY}).includes('café “quoted” words')`, 'legacy text readable');
    assert.match(await evaluate(`document.querySelector('.do-note')?.textContent`), /guessed Windows-1252\. Some characters may look wrong\./);
    await shot('document-guessed-encoding');
    await back();
    await openFile('Legacy.html001');
    await until(`(${BODY}).includes('café legacy')`, 'html001 variant, declared encoding');
    assert.equal(await evaluate(`document.querySelectorAll('.do-note').length`), 0, 'a declared encoding is not a guess');
    await back();
    await openFile('Big.txt');
    await until(`(${BODY}).length > 1000`, 'big text');
    assert.match(await evaluate(`document.querySelector('.do-note')?.textContent`), /Only the start of this document is shown\. The rest is not shown\./);
    assert.ok(await evaluate(`(${BODY}).length`) <= 1024 * 1024, 'bounded');
    assert.equal(await evaluate(`(() => { const page = document.querySelector('.do-text'), text = page.firstElementChild; return text.getBoundingClientRect().bottom <= page.getBoundingClientRect().bottom + 1; })()`), true, 'the page holds all its text');
    await back();
    await openFile('Many.html');
    await until(`document.querySelectorAll('.do-html p').length > 1000`, 'many paragraphs');
    assert.ok(await evaluate(`document.querySelectorAll('.do-html p').length`) <= 60_000, 'node budget');
    assert.equal(await evaluate(`[...document.querySelectorAll('.do-html p')].slice(0, -1).filter(p => !p.textContent).length`), 0, 'the start keeps its words');
    assert.match(await until(`document.querySelector('.do-note')?.textContent`, 'cut note'), /The rest is not shown\./);
    assert.equal(await evaluate(`!!document.querySelector('.do-failed')`), false);
    await back();
    await openFile('Letter.docx');
    await until(`(${BODY}).includes('the Word letter says hello')`, 'word letter');
    assert.equal(await evaluate(`document.querySelectorAll('.do-html img, .do-html script, .do-html style, .do-html [style]').length + ':' + (window.__ran ?? '')`), '0:');
    await shot('document-word');
    await back();
    await openFile('Broken.docx');
    await until(`document.querySelector('.do-failed')?.textContent.includes('could not be read')`, 'damaged document message');
    await back();
    if (await evaluate(`!!${tile('dump.sql')}`)) {
      await evaluate(`${tile('dump.sql')}.click()`);
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.equal(await evaluate(`!!document.querySelector('.do')`), false, 'sql is not a document');
    }
    assert.deepEqual(remote.hits, [], 'still nothing requested from outside');
    // A presentation: a quiet note while the engine prepares it, then slides as pages, read from what was made.
    await openFile('Deck.pptx');
    await until(`document.querySelector('.do-wait')?.textContent.includes('Preparing this document')`, 'preparing note');
    await shot('document-preparing');
    await until(PAINTED, 'slide drawn');
    await until(`document.querySelector('.do-tool .do-cap')?.textContent === 'Deck.pptx, page 1 of 3'`, 'slide addressed as a page');
    assert.equal(await evaluate(`document.querySelectorAll('.do-pgw').length`), 3);
    assert.ok(engine.requests.some(url => /\/derived\?.*output=pdf/.test(url)), 'the PDF came from what was made');
    await back();
    await openFile('Words only.pptx');
    await until(`(${BODY}).includes('The words of a slide.')`, 'words without LibreOffice');
    assert.match(await until(`document.querySelector('.do-note')?.textContent`, 'what is missing'), /LibreOffice is not installed/);
    assert.equal(await evaluate(`!!document.querySelector('[aria-label="Next page"]')`), false, 'one page of text has no page turning');
    await shot('document-words-only');
    await back();
    await openFile('Old deck.ppt');
    await until(`document.querySelector('.do-failed')?.textContent.includes('LibreOffice is not installed')`, 'the missing tool is named');
    await shot('document-needs-tool');
    await back();
    await openFile('Stuck.ppt');
    await until(`document.querySelector('.do-failed')?.textContent.includes('took too long')`, 'the reason is given');
    await back();
    await openFile('Book.xls');
    await until(`(${BODY}).includes('harbour,12')`, 'a sheet as text');
    await back();
    // Other documents keep selecting.
    await openFile('Slides.pages');
    await until(`document.querySelector('.mw-tile.selected')?.textContent.includes('Slides.pages')`, 'selected');
    assert.ok(!(await evaluate(`!!document.querySelector('.do')`)));
    // Dark theme of the two states with most of their own colour.
    await load('?theme=dark');
    await openFile('Essay.pdf');
    await until(PAINTED, 'dark page');
    await shot('document-text-dark');

    const worker = engine.requests.filter(url => /pdf\.worker/.test(url));
    assert.ok(worker.length, 'the worker file was fetched from the same origin');
    const noise = events.filter(event => event.method === 'Log.entryAdded' && !/favicon/.test(event.params.entry.url ?? '') && (event.params.entry.level === 'error' || event.params.entry.source === 'security')).map(event => `${event.params.entry.text} ${event.params.entry.url ?? ''}`);
    const expected = text => /status of (404|409|415|422)/.test(text);
    assert.deepEqual(noise.filter(text => !expected(text)), [], 'no page policy violation or error');
    assert.ok(!events.some(event => event.method === 'Runtime.consoleAPICalled' && /fake worker/i.test(JSON.stringify(event.params.args))), 'PDF.js stayed in its worker');
    const missing = engine.requests.filter(url => /^\/pdfjs\//.test(url));
    process.stdout.write(`document screen: pass. ${engine.requests.length} requests, all same-origin; PDF.js data files used: ${[...new Set(missing)].join(' ')}\n`);
  } finally {
    chrome?.stop();
    remote?.server.closeAllConnections();
    remote?.server.close();
    engine?.server.closeAllConnections();
    engine?.server.close();
    if (!keptScratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}
// The Files-to-PDF journey waits on a real PDF.js worker too. Chrome's virtual clock can
// exhaust the renderer's page deadlines before that worker has had time on the CPU.
async function checkVault(pageUrl, profile) {
  const chrome = await browser(profile, ['--allow-file-access-from-files']);
  const diagnostics = () => {
    const messages = chrome.events.flatMap(({ method, params }) => {
      if (method === 'Runtime.exceptionThrown') {
        const details = params.exceptionDetails;
        return [details.exception?.description ?? details.text];
      }
      if (method === 'Log.entryAdded' && ['error', 'warning'].includes(params.entry.level)) return [params.entry.text];
      if (method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(params.type)) {
        return [params.args.map(arg => arg.value ?? arg.description ?? arg.type).join(' ')];
      }
      return [];
    });
    return messages.slice(-8).map(message => `Browser: ${message.slice(0, 500)}`).join('\n');
  };
  try {
    await chrome.page('Page.navigate', { url: pageUrl });
    const fixtureResult = `(() => {
      const node = document.getElementById('result');
      return node?.dataset.state === 'done' ? node.textContent.trim() : null;
    })()`;
    let result = await chrome.until(`${fixtureResult} ||
      (document.getElementById('result')?.dataset.comparisonEnter === 'waiting' && 'comparison-enter')`,
      'Vault renderer fixture', 120_000);
    if (result === 'comparison-enter') {
      const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
      await chrome.page('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter });
      await chrome.page('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
      result = await chrome.until(fixtureResult, 'Vault renderer fixture after caption activation', 120_000);
    }
    const detail = /^PASS(?: \d+)?$/.test(result) ? '' : diagnostics();
    process.stdout.write([result, detail].filter(Boolean).join('\n') + '\n');
  } catch (error) {
    const active = await chrome.evaluate(`JSON.stringify(document.getElementById('result')?.dataset)`).catch(() => '');
    throw new Error([error.message, active && `Fixture progress: ${active}`, diagnostics()].filter(Boolean).join('\n'), { cause: error });
  } finally {
    chrome.stop();
  }
}

const entry = process.argv[2] === '--check-vault'
  ? checkVault(process.argv[3], process.argv[4])
  : main();
entry.then(() => electron?.app.exit(0), error => {
  process.stderr.write(error.stack + '\n');
  if (electron) electron.app.exit(1);
  else process.exitCode = 1;
});
