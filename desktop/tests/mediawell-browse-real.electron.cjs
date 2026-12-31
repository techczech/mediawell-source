'use strict';
// Hidden Electron check of the real renderer bundle against the real bundled base engine.
// Main owns the engine (ArchiveRuntime) and the native grant (the folder dialog is replaced by a
// stub that names the synthetic tree); the page reaches the engine only through the loopback
// proxy below, which adds the ordinary engine authentication exactly as the app's session does.
// No ML packages, models, network, application support or private library are involved.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { textPdf } = require('./fixtures/pdf-fixtures.cjs');
const root = path.resolve(__dirname, '../..');
const scratch = process.env.MEDIAWELL_BROWSE_TEST_ROOT;
const shots = process.env.MEDIAWELL_BROWSE_SCREENS;
if (!scratch || !scratch.startsWith(path.join(root, '.build/ticket02/')) || !shots) throw new Error('Isolated project scratch required.');
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'profile'));
app.enableSandbox();
const { ArchiveRuntime } = require('../archive-runtime.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// A real PNG (1×1, the one the access tests use) so the engine decodes and re-encodes an actual preview.
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201e2219bc70000000049454e44ae426082', 'hex');
let runtime, server, window;
const passed = [];

app.whenReady().then(async () => {
  app.dock?.hide();
  const BUNDLED = path.join(root, 'desktop/resources/runtime');
  const resources = path.join(scratch, 'r');
  await fs.mkdir(path.join(resources, 'engine/web/dist'), { recursive: true });
  await fs.symlink(BUNDLED, path.join(resources, 'runtime'));
  await fs.symlink(path.join(root, 'rag_worker'), path.join(resources, 'engine/rag_worker'));
  await fs.writeFile(path.join(resources, 'engine/web/dist/index.html'), '<!doctype html><title>MediaWell</title>');
  await fs.copyFile(path.join(root, 'desktop/resources/engine/requirements-desktop.txt'), path.join(resources, 'engine/requirements-desktop.txt'));
  const tree = path.join(scratch, 'tree');
  for (let d = 0; d < 40; d++) {
    const folder = path.join(tree, `set-${String(d).padStart(2, '0')}`);
    await fs.mkdir(folder, { recursive: true });
    await Promise.all(Array.from({ length: 100 }, (_, i) => fs.writeFile(path.join(folder, `photo-${String(i).padStart(3, '0')}.png`), PNG)));
  }
  await fs.writeFile(path.join(tree, 'set-00', 'handout.pdf'), textPdf(1));
  await fs.writeFile(path.join(tree, 'set-00', 'notes.txt'), 'synthetic notes');
  const total = 4002;
  runtime = new ArchiveRuntime({ resources, support: path.join(scratch, 'support'), version: 'browse-real',
    spawnProcess: (executable, args, options) => require('node:child_process').spawn(executable, /python/.test(executable) ? ['-B', ...args] : args, { ...options, env: { ...options.env, PYTHONDONTWRITEBYTECODE: '1' } }) });
  await runtime.initialise();
  await runtime.start();
  assert.equal(runtime.state.status, 'ready', JSON.stringify(runtime.state));
  const { createBrowseAuthority } = await import('../mediawell-browse.mjs');
  const authority = createBrowseAuthority({ runtime, dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [tree] }) }, window: null });

  const proxied = { preview: 0, other: 0 };
  server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/__fixture/open') { const result = await authority.openFolder(); res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(result)); }
      if (url.pathname === '/__fixture/close') { const result = await authority.close(url.searchParams.get('id')); res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(result)); }
      if (url.pathname.startsWith('/api/browse')) {
        /preview/.test(url.pathname) ? proxied.preview++ : proxied.other++;
        let body = '';
        for await (const chunk of req) body += chunk;
        const upstream = await runtime.request(url.pathname + url.search, { method: req.method, ...(req.method === 'POST' ? { body: JSON.parse(body || '{}') } : {}) });
        res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/json' });
        return res.end(Buffer.from(await upstream.arrayBuffer()));
      }
      const file = url.pathname.slice(1) || 'index.html';
      if (!['index.html', 'fixture.js', 'fixture.css'].includes(file)) { res.writeHead(404).end('{}'); return; }
      const data = await fs.readFile(path.join(scratch, file));
      res.writeHead(200, { 'Content-Type': file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' }); res.end(data);
    } catch (error) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ detail: 'proxy failure' })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  window = new BrowserWindow({ width: 1440, height: 900, show: false, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } });
  const errors = [];
  window.webContents.on('console-message', details => { if (details.level === 'error') errors.push(details.message); });
  await window.loadURL(`http://127.0.0.1:${server.address().port}/#empty`);
  const js = source => window.webContents.executeJavaScript(source);
  const waitFor = async (check, name, ms = 20000) => { const until = Date.now() + ms; while (Date.now() < until) { if (await check()) return; await delay(50); } throw new Error('Timed out waiting for ' + name); };
  const shot = async name => { await delay(300); await fs.writeFile(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG()); };
  const clickText = async (selector, text) => { await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.textContent.includes(${JSON.stringify(text)})).click()`); await delay(80); };

  await waitFor(() => js(`document.querySelector('.mw-browse-empty h2')?.textContent==='Open a folder to begin'`), 'first-run surface');
  await js(`document.querySelector('.mw-open-folder').click()`);
  await waitFor(() => js(`document.querySelectorAll('.mw-tile').length>=4`), 'first tiles from the real engine');
  const early = await js(`document.querySelector('.mw-collection-footer').innerText`);
  const stillRunning = await js(`!!document.querySelector('.mw-banner') && /so far/.test(document.querySelector('.mw-banner').innerText)`);
  await waitFor(() => js(`(() => {
    const previews = [...document.querySelectorAll('.mw-tile img')];
    return previews.length >= 2 && previews.every(image => image.naturalWidth > 0);
  })()`), 'real JPEG previews decoded and visible');
  await js(`document.querySelector('.mw-tile').click()`);
  await waitFor(() => js(`document.querySelector('.mw-inspector-preview img')?.naturalWidth>0`), 'real inspector preview');
  assert.equal(await js(`document.querySelector('.mw-browse-inspector h3').textContent`).then(t => /^(photo-\d+\.png|handout\.pdf|notes\.txt)$/.test(t)), true);
  await shot('real-engine-first-pages');
  passed.push(`real engine: tiles with decoded JPEG previews appeared while the footer read "${early.split('\n')[0]}"${stillRunning ? ' (discovery banner still showing)' : ' (discovery had already finished)'}`);
  await waitFor(() => js(`/4002 items/.test(document.querySelector('.mw-collection-footer').innerText)`), 'complete inventory of 4,002');
  const widest = await js(`new Promise(async resolve=>{let w=0;const s=document.querySelector('.mw-gallery-scroll');for(let i=0;i<30;i++){s.scrollTop=i*s.scrollHeight/30;await new Promise(r=>setTimeout(r,40));w=Math.max(w,document.querySelectorAll('.mw-tile').length)}resolve(w)})`);
  assert.ok(widest <= 200 && widest > 0, `mounted ${widest}`);
  await js(`document.querySelector('.mw-gallery-scroll').scrollTop = 0`);
  // Filename filter over the real inventory, then document tile truthfulness.
  await js(`(()=>{const e=document.querySelector('[aria-label="Find filenames in this collection"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'handout');e.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await waitFor(() => js(`document.querySelectorAll('.mw-tile').length===1`), 'one filename match');
  const documentTile = await js(`document.querySelector('.mw-tile').innerText`);
  assert.match(documentTile, /handout\.pdf/);
  assert.match(documentTile, /Opens in the document reader/);
  await shot('real-engine-document-tile');
  assert.equal(proxied.preview > 0, true);
  const library = await (await runtime.request('/api/recordings')).json();
  assert.deepEqual(library, [], 'opening and browsing added no catalogue row');
  passed.push(`real engine: ${total} synthetic files browsed, mounted cards ≤ ${widest}, ${proxied.preview} preview requests, document tile truthful, catalogue still empty`);
  assert.deepEqual(await js('window.mediaWellBrowseFixture.checkPreviewIdentity()'), [], 'inspector preview identity at commit');
  assert.deepEqual(errors.filter(e => !/Failed to load resource/.test(e)), [], 'no console errors');
  console.log('MEDIAWELL_BROWSE_TEST ' + JSON.stringify({ passed, proxied }));
  await cleanup(0);
}).catch(async error => { console.error(error.stack); try { await fs.writeFile(path.join(shots, 'real-failure.png'), (await window.webContents.capturePage()).toPNG()); } catch {} await cleanup(1); });
async function cleanup(code) { try { server?.close(); await runtime?.close(); } catch {} app.exit(code); }
