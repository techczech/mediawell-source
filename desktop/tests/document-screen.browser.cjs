'use strict';
// The Document screen in chrome-headless-shell: the real folder screen, controller and PDF.js worker, generated PDFs,
// and a fake engine over HTTP that sends the app's own page policy, so a blocked worker, font or decoder fails here.
// Run: `node desktop/tests/document-screen.browser.cjs [folder for screenshots]`. Not part of `npm test`: it builds.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const pdfs = require('./fixtures/pdf-fixtures.cjs');
const { ENGINE_CSP } = require('../archive-security.cjs');

const root = path.resolve(__dirname, '../..');
const PASSWORD = 'made-up secret';
const LOCATION = 'a'.repeat(32);
const hex = (n, width) => n.toString(16).padStart(width, '0');

function chromeShell() {
  if (process.env.CHROME_HEADLESS_SHELL) return process.env.CHROME_HEADLESS_SHELL;
  const found = spawnSync('/usr/bin/find', [path.join(os.homedir(), 'Library/Caches/ms-playwright'), path.join(os.homedir(), '.cache/puppeteer'), '-type', 'f', '-name', 'chrome-headless-shell'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
  if (!found.length) throw new Error('Set CHROME_HEADLESS_SHELL to a chrome-headless-shell binary.');
  return found[0];
}

function listing() {
  const files = { 'Essay.pdf': pdfs.textPdf(24), 'Scan.pdf': pdfs.scanPdf(3), 'Locked.pdf': pdfs.textPdf(3, { password: PASSWORD }), 'Broken.pdf': pdfs.garbagePdf(), 'Web page.pdf': Buffer.from('<!doctype html><script>alert(1)</script>'), 'Scripted.pdf': pdfs.scriptedPdf(), 'Huge page.pdf': pdfs.hugePagePdf(), 'Slides.pptx': Buffer.from('PK made up'), 'Old scan.pdf': pdfs.jpxScanPdf(), 'Slow.pdf': pdfs.textPdf(2), 'Dies.pdf': pdfs.textPdf(3000) };
  const items = Object.entries(files).map(([name, bytes], index) => ({ locationId: LOCATION, itemId: hex(index + 1, 32), revision: hex(index + 1, 64), name, folder: '', kind: 'document', availability: 'available', sizeBytes: bytes.length, width: null, height: null, duration: null, catalogueId: null, previewState: 'unsupported' }));
  const id = name => items.find(item => item.name === name).itemId;
  return { items, bytes: new Map(items.map(item => [item.itemId, files[item.name]])), slow: id('Slow.pdf'), dies: id('Dies.pdf') };
}

function serve(dist, { items, bytes, slow, dies }) {
  const requests = [];
  let readsOfDies = 0;
  const answer = (item, url) => {
    const data = bytes.get(item), offset = Number(url.searchParams.get('offset')), part = data.subarray(offset, offset + Number(url.searchParams.get('length')));
    return { mime: 'application/pdf', offset, length: part.length, sizeBytes: data.length, eof: offset + part.length >= data.length, data: part.toString('base64') };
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
      if (!data.subarray(0, 1024).includes('%PDF-')) return json(415, { detail: 'This file is not a PDF, so MultiWell does not read it.' });
      if (length > 1024 * 1024) return json(413, { detail: 'Ask for at most 1 MiB at a time.' });
      return json(200, answer(read[1], url));
    }
    if (url.pathname.startsWith('/api/')) return json(200, { association: null, target: {} });
    const file = path.join(dist, url.pathname === '/' ? 'src/document-screens.test.html' : decodeURIComponent(url.pathname));
    if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404, headers); res.end(); return; }
    res.writeHead(200, { ...headers, 'Content-Type': types[path.extname(file)] ?? 'application/octet-stream' });
    res.end(fs.readFileSync(file));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, requests, origin: `http://127.0.0.1:${server.address().port}` })));
}

async function browser(profile) {
  const child = spawn(chromeShell(), ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--window-size=1440,960', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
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
  return { child, page, evaluate, until, events, stop: () => { socket.close(); child.kill('SIGKILL'); } };
}

const CAP = `document.querySelector('.do-cap')?.textContent`;
const PAINTED = `(() => { const c = document.querySelector('.do-sheet canvas'); if (!c || !c.width) return false; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let i = 0; i < d.length; i += 4) if (d[i] < 245 || d[i + 3] < 245 && d[i + 3] > 0) return true; return false; })()`;

async function main() {
  const shots = process.argv[2] ? path.resolve(process.argv[2]) : null;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'document-screen-'));
  const dist = path.join(scratch, 'dist');
  let chrome, engine;
  try {
    const built = spawnSync('npx', ['vite', 'build', '--config', 'vite.fixture.config.ts'], { cwd: path.join(root, 'web'), env: { ...process.env, MW_FIXTURE_OUT: dist }, encoding: 'utf8' });
    if (built.status !== 0) throw new Error('Fixture build failed: ' + built.stderr);
    const files = listing();
    engine = await serve(dist, files);
    chrome = await browser(path.join(scratch, 'profile'));
    const { page, evaluate, until, events } = chrome;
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
    assert.equal(await evaluate(`document.querySelector('.do-loc').textContent`), `Document ${files.items.findIndex(item => item.name === 'Essay.pdf') + 1} of ${files.items.length}`);
    assert.equal(await evaluate(`[...document.querySelectorAll('.do-acts button')].map(button => button.textContent + ':' + button.disabled).join()`), 'Add to a selection:true,Show figures:true');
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
    // Scanned.
    await openFile('Scan.pdf');
    await until(`document.querySelector('.do-scan')?.textContent.includes('This is a scan, so its words cannot be searched yet.')`, 'scan banner');
    await until(PAINTED, 'scan painted');
    assert.equal(await evaluate(`document.querySelector('.do-scan button').textContent`), 'Make this folder searchable…');
    await until(`(async () => { const picture = document.querySelector('.do-pgw.sel img'); if (!picture) return false; await picture.decode(); const c = document.createElement('canvas'); c.width = picture.naturalWidth; c.height = picture.naturalHeight; const x = c.getContext('2d'); x.drawImage(picture, 0, 0); const d = x.getImageData(0, 0, c.width, c.height).data; for (let i = 0; i < d.length; i += 4) if (d[i] < 200) return true; return false; })()`, 'the thumbnail shows the page');
    await shot('document-scan');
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
    // Other documents keep selecting.
    await openFile('Slides.pptx');
    await until(`document.querySelector('.mw-tile.selected')?.textContent.includes('Slides.pptx')`, 'selected');
    assert.ok(!(await evaluate(`!!document.querySelector('.do')`)));
    // Dark theme of the two states with most of their own colour.
    await load('?theme=dark');
    await openFile('Essay.pdf');
    await until(PAINTED, 'dark page');
    await shot('document-text-dark');

    const worker = engine.requests.filter(url => /pdf\.worker/.test(url));
    assert.ok(worker.length, 'the worker file was fetched from the same origin');
    const noise = events.filter(event => event.method === 'Log.entryAdded' && !/favicon/.test(event.params.entry.url ?? '') && (event.params.entry.level === 'error' || event.params.entry.source === 'security')).map(event => `${event.params.entry.text} ${event.params.entry.url ?? ''}`);
    const expected = text => /status of (404|409|415)/.test(text);
    assert.deepEqual(noise.filter(text => !expected(text)), [], 'no page policy violation or error');
    assert.ok(!events.some(event => event.method === 'Runtime.consoleAPICalled' && /fake worker/i.test(JSON.stringify(event.params.args))), 'PDF.js stayed in its worker');
    const missing = engine.requests.filter(url => /^\/pdfjs\//.test(url));
    process.stdout.write(`document screen: pass. ${engine.requests.length} requests, all same-origin; PDF.js data files used: ${[...new Set(missing)].join(' ')}\n`);
  } finally {
    chrome?.stop();
    engine?.server.closeAllConnections();
    engine?.server.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
main().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
