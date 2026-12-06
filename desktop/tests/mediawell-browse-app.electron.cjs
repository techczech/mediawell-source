'use strict';
// Repair checks for the folder gallery at the real renderer: the actual app, its real command
// registry and keyboard dispatcher, a simulated engine with the same routes as rag_worker/browse_api.py,
// a bridge that rejects like the real IPC call, and the real main-process authority (runtime and dialog
// stubbed) bound to the real window. Hidden window; never shown. Every section prints its own line and
// a failed assertion exits non-zero after all sections ran, so one run lists every defect.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const { ENGINE_CSP } = require('../archive-security.cjs');
const scratch = process.env.MEDIAWELL_BROWSE_TEST_ROOT;
const shots = process.env.MEDIAWELL_BROWSE_SCREENS;
if (!scratch || !scratch.startsWith(path.join(root, '.build/repairs/')) || !shots) throw new Error('Isolated project scratch required.');
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'profile'));
app.enableSandbox();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const hex = (n, width) => n.toString(16).padStart(width, '0');
const svg = label => `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="440"><rect width="640" height="440" fill="#cfdfdf"/><circle cx="320" cy="190" r="110" fill="#286758"/><text x="320" y="400" font-size="30" text-anchor="middle" fill="#2c3d3a">${label}</text></svg>`;

// ---- Simulated engine ----
const sim = { locations: new Map(), next: 1, scenario: 'small', listLog: [], closed: [], revoked: [], ignoreRendererClose: false, availCalls: 0, saved: [], vaults: [], remembered: 0 };
// A `mix` folder (the Folder screen's checks) also holds recordings and text files; the others keep pictures and documents only.
const MIX = { 9: ['document', 'pdf'], 5: ['video', 'mp4'], 7: ['audio', 'm4a'], 3: ['text', 'txt'] };
const item = (location, n) => {
  const [kind, extension] = (location.mix && MIX[n % 10]) || (n % 10 === 9 ? ['document', 'pdf'] : ['image', 'png']);
  const duration = kind === 'video' ? 1112 : kind === 'audio' ? 729 : null;
  return { locationId: location.id, itemId: hex(location.serial * 1e6 + n, 32), revision: hex(n + 1, 64), name: `synthetic-${String(n).padStart(5, '0')}.${extension}`, folder: '', kind,
    availability: 'available', sizeBytes: 2000 + n, width: kind === 'image' ? 640 : null, height: kind === 'image' ? 440 : null, duration, catalogueId: null, previewState: kind === 'image' ? 'not-prepared' : 'unsupported' };
};
function make({ target = 12, interval = 20, name = 'Synthetic folder', previewRefuse = null, mix = false, skipped = 0 } = {}) {
  const serial = sim.next++;
  const location = { id: hex(serial, 32), serial, epoch: 'epoch-1', name, items: [], discovery: 'running', down: false, rootGone: false, previewRefuse, mix, skipped, timer: null };
  location.timer = setInterval(() => {
    for (let i = 0; i < 25 && location.items.length < target; i++) location.items.push(item(location, location.items.length));
    if (location.items.length >= target) { clearInterval(location.timer); location.discovery = 'complete'; }
  }, interval);
  sim.locations.set(location.id, location);
  return location;
}
function makePartialFolder(withDocument) {
  const serial = sim.next++;
  const location = { id: hex(serial, 32), serial, epoch: 'epoch-1', name: 'Partial discovery', discovery: 'running', heldPage: true };
  location.items = Array.from({ length: 9 }, (_, index) => item(location, index));
  location.laterItem = withDocument ? item(location, 9) : null;
  sim.locations.set(location.id, location);
  return location;
}
const stateOf = location => ({ locationId: location.id, engineEpoch: location.epoch, name: location.name, displayPath: '/synthetic/' + location.name, discovery: location.discovery,
  inventoryComplete: location.discovery === 'complete', foundCount: location.items.length, foundBytes: location.items.reduce((sum, row) => sum + row.sizeBytes, 0), skipped: location.skipped || 0, limitReached: false });
const cursorFor = (start, location) => hex(start, 8) + hex(location.serial, 32);
let authority = null; // the real main-process authority, for the owner-binding section
// A synthetic 200-second 8-bit mono WAV, and the transcript a person links to a recording.
const WAV = (() => { const rate = 4000, bytes = rate * 200, head = Buffer.alloc(44); head.write('RIFF', 0); head.writeUInt32LE(36 + bytes, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate, 28); head.writeUInt16LE(1, 32); head.writeUInt16LE(8, 34); head.write('data', 36); head.writeUInt32LE(bytes, 40); return Buffer.concat([head, Buffer.alloc(bytes, 128)]); })();
const TRANSCRIPT = ['WEBVTT', '', '00:00:05.000 --> 00:00:09.000', 'Interviewer: Let us start with the room itself.', '', '00:01:38.000 --> 00:01:45.000', 'Curator: The three canvases on the north wall.', '', '00:02:14.000 --> 00:02:30.000', 'Curator: The circles of colour slow people down.', ''].join('\n');
sim.linked = new Set(); sim.contentRanges = []; sim.contentMoved = false;

async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  const send = (status, value, type = 'application/json') => { res.writeHead(status, { 'Content-Type': type, 'Content-Security-Policy': ENGINE_CSP }); res.end(type === 'application/json' ? JSON.stringify(value) : value); };
  const p = url.pathname;
  if (p === '/__fixture/open') {
    if (sim.scenario === 'cancel') return send(200, { opened: false });
    if (sim.scenario === 'refuse') return send(409, { detail: 'Close a browsed folder before opening another.' });
    if (sim.scenario === 'native') {
      try { return send(200, await authority.openFolder()); } catch (error) { return send(409, { detail: error.message }); }
    }
    if (sim.scenario === 'partial-folder' || sim.scenario === 'pictures-only') {
      return send(200, { opened: true, location: stateOf(makePartialFolder(sim.scenario === 'partial-folder')) });
    }
    const mixed = { 'mixed-slow': { target: 30, interval: 700, mix: true, name: 'Exhibition research' }, 'mixed-big': { target: 600, interval: 10, mix: true, name: 'Exhibition research' }, 'empty-skipped': { target: 0, interval: 20, mix: true, skipped: 14, name: 'Nothing usable' } }[sim.scenario];
    if (mixed) return send(200, { opened: true, location: stateOf(make(mixed)) });
    const options = sim.scenario === 'refused-previews' ? { target: 12, previewRefuse: 'The source changed since it was listed. Open the folder again to refresh it.', name: 'Changed sources' } : { target: 12, name: 'Synthetic small' };
    return send(200, { opened: true, location: stateOf(make(options)) });
  }
  if (p === '/__fixture/vaults') return send(200, { vaults: sim.vaults });
  if (p === '/__fixture/close') {
    const id = url.searchParams.get('id');
    if (sim.ignoreRendererClose) return send(200, { locationId: id, revoked: false }); // unload: the asynchronous cleanup never completed
    sim.closed.push(id);
    if (authority) { try { return send(200, await authority.close(id)); } catch (error) { return send(409, { detail: error.message }); } }
    sim.locations.delete(id);
    return send(200, { locationId: id, revoked: true });
  }
  if (p === '/api/browse/associations' && req.method === 'POST') {
    let body = ''; for await (const chunk of req) body += chunk;
    const target = JSON.parse(body).target; sim.linked.add(target.itemId);
    return send(200, { target, text: { locationId: target.locationId, itemId: target.itemId, revision: target.revision, name: 'interview.vtt', folder: '', locationName: 'Exhibition research' }, origin: 'associated-source-text', confirmedBy: 'person', remembered: false, linkedAt: 'now', availability: 'available' });
  }
  if (p === '/api/browse/workspaces') return send(200, { workspaces: sim.saved, nextOffset: null });
  if (p === '/api/browse/remember') { sim.remembered++; return send(200, { workspaceId: hex(900 + sim.remembered, 32), inventoryNextOffset: null }); }
  if (/^\/api\/browse\/workspaces\/[0-9a-f]{32}\/view$/.test(p)) return send(200, {});
  let m;
  if (p === '/api/images/broken') return send(200, 'this is not a picture', 'image/png');
  if (p.startsWith('/api/images/')) return send(200, svg(p.split('/').pop()), 'image/svg+xml');
  if ((m = p.match(/^\/api\/browse\/locations\/([0-9a-f]{32})(?:\/(items|stop|resume|availability))?$/))) {
    const location = sim.locations.get(m[1]);
    if (!location || location.down) return send(404, { detail: 'This folder or item is not open in MediaWell. Open the folder again.' });
    if (!m[2]) return send(200, stateOf(location));
    if (m[2] === 'availability') { sim.availCalls++; return send(200, { locationId: location.id, engineEpoch: location.epoch, root: location.rootGone ? 'unavailable' : 'available' }); }
    if (location.heldPage && m[2] === 'stop') {
      location.discovery = 'stopped';
      location.releasePage?.();
      return send(200, stateOf(location));
    }
    if (location.heldPage && m[2] === 'resume') {
      if (location.laterItem) location.items.push(location.laterItem);
      location.heldPage = false;
      location.discovery = 'complete';
      return send(200, stateOf(location));
    }
    if (m[2] === 'stop' || m[2] === 'resume') return send(200, stateOf(location));
    const limit = Number(url.searchParams.get('limit') || 100);
    const cursor = url.searchParams.get('cursor');
    const from = cursor ? parseInt(cursor.slice(0, 8), 16) : 0;
    if (location.heldPage && from > 0 && location.discovery === 'running') {
      await new Promise(resolve => { location.releasePage = resolve; });
      location.releasePage = null;
    }
    const items = location.items.slice(from, from + limit);
    const end = from + items.length, complete = location.discovery === 'complete';
    sim.listLog.push({ id: location.id, complete, t: Date.now() });
    return send(200, { locationId: location.id, engineEpoch: location.epoch, items, cursor: complete && end >= location.items.length ? null : cursorFor(end, location),
      foundCount: location.items.length, discovery: location.discovery, inventoryComplete: complete });
  }
  if ((m = p.match(/^\/api\/browse\/items\/([0-9a-f]{32})\/([0-9a-f]{32})\/preview$/))) {
    const location = sim.locations.get(m[1]);
    if (!location || location.down) return send(404, { detail: 'This folder or item is not open in MediaWell. Open the folder again.' });
    if (location.rootGone) return send(409, { detail: 'The folder is unavailable or was replaced. Open it again.' });
    if (location.previewRefuse) return send(409, { detail: location.previewRefuse });
    return send(200, svg(m[2].slice(-6)), 'image/svg+xml');
  }
  if ((m = p.match(/^\/api\/browse\/items\/([0-9a-f]{32})\/([0-9a-f]{32})\/(content|association|associated-text)$/))) {
    const location = sim.locations.get(m[1]);
    if (!location || location.down) return send(404, { detail: 'This folder or item is not open in MediaWell. Open the folder again.' });
    const target = { locationId: m[1], itemId: m[2], revision: url.searchParams.get('revision') };
    const link = { target, text: { ...target, name: 'interview.vtt', folder: '', locationName: location.name }, origin: 'associated-source-text', confirmedBy: 'person', remembered: false, linkedAt: 'now', availability: 'available' };
    if (m[3] === 'association') return send(200, { target, association: sim.linked.has(m[2]) ? link : null });
    if (m[3] === 'associated-text') return sim.linked.has(m[2]) ? send(200, { association: link, mime: 'text/plain', text: TRANSCRIPT }) : send(404, { detail: 'No accompanying text is linked.' });
    // content: single byte ranges of at most 1 MiB, like the engine's checked route.
    if (location.rootGone || sim.contentMoved) return send(409, { detail: 'The folder is unavailable or was replaced. Open it again.' });
    if (!req.headers.range) return send(400, { detail: 'Ask for a byte range.' }); // like the engine: a media element always sends Range
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (!range) return send(416, { detail: 'Ask for one byte range.' });
    sim.contentRanges.push(req.headers.range || '');
    const start = range[1] === '' ? Math.max(WAV.length - Number(range[2]), 0) : Number(range[1]);
    const end = range[1] === '' || range[2] === '' ? WAV.length - 1 : Math.min(Number(range[2]), WAV.length - 1);
    if (start >= WAV.length || end < start) return send(416, { detail: 'That part of the recording does not exist.' });
    const last = Math.min(end, start + 1048575), chunk = WAV.subarray(start, last + 1);
    res.writeHead(206, { 'Content-Type': 'audio/wav', 'Content-Range': `bytes ${start}-${last}/${WAV.length}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Content-Length': chunk.length });
    return res.end(chunk);
  }
  const file = p.slice(1) || 'index.html';
  if (!['index.html', 'fixture.js', 'fixture.css'].includes(file)) return send(404, { detail: 'not found' });
  fs.readFile(path.join(scratch, file)).then(data => { res.writeHead(200, { 'Content-Type': file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html', 'Content-Security-Policy': ENGINE_CSP }); res.end(data); });
}

const results = [];
let window, server, base;
app.whenReady().then(async () => {
  app.dock?.hide();
  server = http.createServer((req, res) => { route(req, res).catch(error => { res.writeHead(500); res.end(String(error)); }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/`;
  window = new BrowserWindow({ width: 1440, height: 900, show: false, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } });
  window.webContents.on('console-message', details => { if (details.level === 'error') console.error('renderer:', details.message); });
  const js = source => window.webContents.executeJavaScript(source);
  const q = (selector, expr = 'textContent') => js(`document.querySelector(${JSON.stringify(selector)})?.${expr}`);
  const waitFor = async (check, name, ms = 9000) => { const until = Date.now() + ms; while (Date.now() < until) { if (await check()) return; await delay(40); } throw new Error('Timed out waiting for ' + name); };
  const click = async selector => { assert(await js(`!!document.querySelector(${JSON.stringify(selector)})`), 'missing ' + selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(70); };
  const clickText = async (selector, text) => { assert(await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(e=>e.textContent.includes(${JSON.stringify(text)}))`), `missing ${selector} "${text}"`);
    await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.textContent.includes(${JSON.stringify(text)})).click()`); await delay(70); };
  const shot = async name => { await delay(250); await fs.writeFile(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG()); };
  const text = () => js(`document.querySelector('.mw-browser')?.innerText ?? ''`);
  const tiles = () => js(`document.querySelectorAll('.mw-tile').length`);
  const fresh = async (size = [1440, 900]) => { window.setContentSize(...size); sim.scenario = 'small'; sim.ignoreRendererClose = false; await window.loadURL(base); await waitFor(() => js(`document.querySelectorAll('.mw-tile').length===3 && !!document.querySelector('.mw-browser')`), 'imported library tiles on the earlier Browse page'); };
  // #folder asks the fixture to stay on the opening window; the reload makes a same-address load a fresh page.
  const folderWindow = async scenario => { window.setContentSize(1440, 900); sim.scenario = scenario; await window.loadURL(base + '#folder'); await js('location.reload()'); await waitFor(() => js(`!!document.querySelector('.fo')`), 'Folder screen'); };
  const openSmall = async scenario => { sim.scenario = scenario || 'small'; await click('.mw-open-folder'); await waitFor(() => js(`document.querySelectorAll('.mw-location').length===2`), 'folder location'); await waitFor(() => text().then(t => /\b12 items\b/.test(t)), '12 items'); };
  const contextKey = () => js(`(()=>{const t=document.querySelector('.mw-tile[aria-pressed="true"]')||document.querySelector('.mw-tile');t.focus();t.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyK',key:'k',metaKey:true,bubbles:true,cancelable:true}));})()`);
  const dialogTitle = () => q('.modal .modal-heading', 'textContent');
  const dialogRows = () => js(`[...document.querySelectorAll('.modal .command-row')].map(r => ({ label: r.querySelector('button').textContent, disabled: r.querySelector('button').disabled }))`);
  const closeDialog = async () => { await js(`document.querySelector('.modal [aria-label="Close dialog"]')?.click()`); await waitFor(() => js(`!document.querySelector('.modal')`), 'dialog closed'); };
  const testMatch = process.env.MEDIAWELL_BROWSE_TEST_MATCH;
  const section = async (name, body) => {
    if (testMatch && !name.includes(testMatch)) return;
    try { await body(); results.push({ name, ok: true }); console.log('PASS', name); }
    catch (error) { results.push({ name, ok: false }); console.log('FAIL', name, '::', String(error.message).split('\n').slice(0, 3).join(' | ')); }
  };
  const nav = label => clickText('nav[aria-label="Workspace views"] button', label);
  const calls = () => js(`window.mediaWellRepairFixture.calls.slice()`);

  assert.equal(window.isVisible(), false);
  if (testMatch) {
    await window.loadURL(base + '#folder');
  } else {
    await fresh();
  }
  assert.equal(await js('typeof require'), 'undefined');

  await section('SPEC-1 (renderer, simulated engine) a completed folder sends no list request after it completes', async () => {
    await fresh();
    await openSmall();
    await delay(300);
    const settled = sim.listLog.length;
    await delay(900);
    assert.equal(sim.listLog.length, settled, `${sim.listLog.length - settled} list requests after complete`);
  });

  await section('SPEC-6 one Locations rail, no empty inspector, routes reachable, at 1440 and 1000', async () => {
    for (const [width, height] of [[1440, 900], [1000, 760]]) {
      await fresh([width, height]);
      const probe = () => js(`({ rails: document.querySelectorAll('.mw-rail').length, locations: document.querySelectorAll('.mw-locations').length,
        leftRails: document.querySelectorAll('aside.mw-rail, aside.mw-locations').length, inspector: !!document.querySelector('.mw-browse-inspector'),
        emptyColumn: document.querySelector('.mw-browse-inspector')?.getBoundingClientRect().width ?? 0, overflow: document.documentElement.scrollWidth > window.innerWidth,
        views: [...document.querySelectorAll('nav[aria-label="Workspace views"] button')].map(b => b.textContent.trim()) })`);
      let p = await probe();
      assert.equal(p.leftRails, 1, `${width}: left rails ${p.leftRails}`);
      assert.equal(p.rails, 0, `${width}: outer workspace rail present in Browse`);
      assert.equal(p.locations, 1);
      assert.equal(p.inspector, false, `${width}: inspector column with no selection`);
      assert.equal(p.overflow, false);
      assert.deepEqual(p.views, ['Browse', 'Library', 'Research Desk', 'Media'], 'workspace routes stay reachable');
      await shot(`initial-${width}`);
      await click('.mw-tile[data-id="image"]');
      p = await probe();
      assert.equal(p.inspector, true, `${width}: inspector appears with a selection`);
      assert.ok(p.emptyColumn >= 200, 'inspector has its width: ' + p.emptyColumn);
      assert.equal(p.overflow, false);
      await shot(`selected-${width}`);
      await js(`document.querySelector('.mw-tile[data-id="image"]').focus();document.querySelector('.mw-tile[data-id="image"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))`);
      await delay(100);
      p = await probe();
      assert.equal(p.inspector, false, `${width}: cleared selection leaves an empty inspector`);
      await nav('Library');
      await waitFor(() => js(`document.querySelectorAll('.recording-row').length===3`), 'Library route');
      assert.equal(await js(`document.querySelectorAll('.mw-rail').length`), 1, 'the workspace rail returns outside Browse');
      await nav('Browse');
      await waitFor(() => js(`!!document.querySelector('.mw-browser')`), 'Browse route');
    }
  });

  await section('SPEC-7 a native refusal over a populated gallery shows the fixed text and keeps the collection; a cancel is silent', async () => {
    await fresh();
    await openSmall();
    const before = await tiles();
    sim.scenario = 'refuse';
    await click('.mw-open-folder');
    await waitFor(() => js(`[...document.querySelectorAll('[role=alert]')].some(e => e.textContent.includes('Close a browsed folder before opening another.'))`), 'refusal alert');
    const alert = await js(`[...document.querySelectorAll('[role=alert]')].map(e => e.textContent)`);
    assert.ok(alert.every(t => !/Error invoking|BrowseRefused/.test(t)), 'sanitised: ' + alert);
    assert.equal(await tiles(), before, 'prior collection retained');
    await shot('refusal-over-gallery');
    sim.scenario = 'cancel';
    await click('.mw-open-folder');
    await delay(250);
    assert.equal(await js(`document.querySelectorAll('[role=alert]').length`), 0, 'a new attempt clears the old refusal and a cancel adds none');
    assert.equal(await tiles(), before);
  });

  await section('SPEC-4 a moved folder is reported unavailable (rail, banner, inspector), never "connected"', async () => {
    await fresh();
    await openSmall();
    await waitFor(() => text().then(t => /Folder connected/.test(t)), 'connected before the move');
    const location = [...sim.locations.values()].find(l => l.name === 'Synthetic small');
    location.rootGone = true; // discovery state still says complete; the checked answer says the folder is gone
    await clickText('.mw-location > button:first-child', 'Imported library');
    await delay(60);
    await clickText('.mw-location > button:first-child', 'Synthetic small');
    await waitFor(() => text().then(t => /Folder unavailable/.test(t)), 'unavailable status');
    const t = await text();
    assert.ok(!/Folder connected/.test(t), 'still claims connected');
    assert.match(await q('.mw-banner.warning'), /moved, renamed or replaced/);
    await click('.mw-tile');
    assert.match(await q('.mw-browse-inspector'), /Original unavailable/);
    await shot('moved-folder-unavailable');
  });

  await section('SPEC-4 a refused preview shows the engine\'s recovery text and asks for a fresh folder check', async () => {
    await fresh();
    sim.scenario = 'refused-previews';
    await click('.mw-open-folder');
    await waitFor(() => js(`document.querySelectorAll('.mw-location').length===2`), 'folder');
    await waitFor(() => text().then(t => /The source changed since it was listed/.test(t)), 'refusal text on the tiles');
    const before = sim.availCalls;
    await click('.mw-tile');
    await waitFor(() => js(`/Open the folder again to refresh it/.test(document.querySelector('.mw-browse-inspector')?.innerText || '')`), 'refusal text in the inspector');
    await waitFor(() => sim.availCalls > before, 'availability recheck after a refused preview', 3000);
  });

  await section('STANDARDS-1 A: no earlier selection; a gallery selection governs the real Command-K registry path', async () => {
    await fresh();
    await openSmall();
    await click('.mw-tile[data-id]:not([data-id="image"]):not([data-id="pending"]):not([data-id="audio"])');
    await contextKey();
    await waitFor(async () => (await dialogTitle()) === 'Source actions', 'source actions panel', 2500);
    const rows = await dialogRows();
    const labels = rows.map(r => r.label);
    assert.ok(labels.includes('Inspect selected source') && !rows.find(r => r.label === 'Inspect selected source').disabled, 'inspect available: ' + labels);
    assert.ok(!labels.includes('Copy source reference') && !labels.includes('Select current source for summary'), 'folder items have no library reference: ' + labels);
    await shot('context-actions-folder');
    await clickText('.modal .command-row button', 'Inspect selected source');
    await waitFor(() => js(`!document.querySelector('.modal')`), 'panel closes');
    await delay(200);
    assert.match(await q('.mw-browse-inspector h3'), /^synthetic-/);
    assert.ok(await js(`!!document.querySelector('.mw-browser')`), 'stays in Browse');
  });

  await section('STANDARDS-1 B: a stale Library selection never receives the gallery selection\'s commands', async () => {
    await fresh();
    await openSmall();
    await nav('Library');
    await waitFor(() => js(`document.querySelectorAll('.recording-row').length===3`), 'Library rows');
    await js(`document.querySelector('.recording-row[title="Synthetic artwork photograph"]').click()`);
    await waitFor(async () => (await calls()).includes('recordings/image/passages'), 'library source selected');
    const callsBefore = (await calls()).filter(c => /passages|source/.test(c)).length;
    await nav('Browse');
    await waitFor(() => js(`!!document.querySelector('.mw-browser')`), 'Browse');
    await clickText('.mw-location > button:first-child', 'Synthetic small');
    await waitFor(() => js(`document.querySelectorAll('.mw-tile').length>=12`), 'folder tiles');
    const target = await js(`[...document.querySelectorAll('.mw-tile')].find(t => t.dataset.id !== 'image').dataset.id`);
    await click(`.mw-tile[data-id="${target}"]`);
    await contextKey();
    await waitFor(async () => (await dialogTitle()) === 'Source actions', 'source actions panel', 2500);
    await clickText('.modal .command-row button', 'Inspect selected source');
    await delay(300);
    const name = await js(`document.querySelector('.mw-tile[data-id="${target}"] strong').textContent`);
    assert.equal(await q('.mw-browse-inspector h3'), name, 'inspector shows the gallery selection');
    assert.equal(await js(`!!document.querySelector('.mw-browser')`), true, 'did not jump to the Media view');
    assert.equal((await calls()).filter(c => /passages|source/.test(c)).length, callsBefore, 'no legacy-source request');
  });

  await section('STANDARDS-1 C: an imported-library item in the gallery uses its own canonical id', async () => {
    await fresh();
    await openSmall();
    await nav('Library');
    await js(`document.querySelector('.recording-row[title="Synthetic radio discussion"]').click()`);
    await waitFor(async () => (await calls()).includes('recordings/audio/passages'), 'older Library selection');
    await nav('Browse');
    await clickText('.mw-location > button:first-child', 'Imported library');
    await click('.mw-tile[data-id="image"]');
    await contextKey();
    await waitFor(async () => (await dialogTitle()) === 'Source actions', 'source actions panel', 2500);
    const labels = (await dialogRows()).map(r => r.label);
    assert.ok(labels.includes('Inspect selected source') && labels.includes('Copy source reference') && labels.includes('Select current source for summary'), labels.join(', '));
    await clickText('.modal .command-row button', 'Select current source for summary');
    await delay(250);
    assert.match(await js(`document.querySelector('.mw-footer').innerText`), /1 sources selected for summary/);
    await nav('Library');
    assert.equal(await js(`document.querySelector('input[aria-label="Select Synthetic artwork photograph for summary"]').checked`), true, 'summary selection is the canonical id image');
    assert.equal(await js(`document.querySelector('input[aria-label="Select Synthetic radio discussion for summary"]').checked`), false, 'not the stale Library source');
    await nav('Browse');
    await clickText('.mw-location > button:first-child', 'Imported library');
    await click('.mw-tile[data-id="image"]');
    await contextKey();
    await waitFor(async () => (await dialogTitle()) === 'Source actions', 'panel again', 2500);
    await clickText('.modal .command-row button', 'Inspect selected source');
    await waitFor(async () => (await calls()).includes('recordings/image/passages'), 'inspect reads the canonical id', 3000);
    assert.equal(await js(`document.querySelector('nav[aria-label="Workspace views"] button[aria-current="page"]').textContent.trim()`), 'Media');
  });

  await section('STANDARDS-1 D: Library keeps its own source commands outside Browse', async () => {
    await fresh();
    await nav('Library');
    await js(`document.querySelector('.recording-row[title="Synthetic artwork photograph"]').click()`);
    await waitFor(() => js(`window.mediaWellRepairFixture.sourceActionsReady`), 'Library source actions enabled');
    await js(`document.querySelector('.recording-row[title="Synthetic artwork photograph"]').focus();document.querySelector('.recording-row[title="Synthetic artwork photograph"]').dispatchEvent(new KeyboardEvent('keydown',{code:'KeyK',key:'k',metaKey:true,bubbles:true,cancelable:true}))`);
    await waitFor(async () => (await dialogTitle()) === 'Source actions', 'panel in Library', 2500);
    const labels = (await dialogRows()).map(r => r.label);
    assert.ok(labels.includes('Inspect selected source'), labels.join(', '));
    await closeDialog();
  });

  // ---- Native owner binding: the real authority and the real window events (runtime and dialog stubbed) ----
  await section('SPEC-5 a reloaded page releases the unsaved grants it opened and never a grant the CLI owns', async () => {
    const moduleUrl = pathToFileURL(process.env.MEDIAWELL_BROWSE_MODULE || path.join(root, 'desktop/mediawell-browse.mjs')).href;
    const mod = await import(moduleUrl);
    assert.equal(typeof mod.bindBrowseOwner, 'function', 'bindBrowseOwner is exported');
    const folder = await fs.mkdtemp(path.join(scratch, 'granted-'));
    const runtime = { state: { status: 'ready' }, engineRunning: () => true, browseControl: async (operation, body) => {
      if (operation === 'grant') return new Response(JSON.stringify(stateOf(make({ target: 12, name: path.basename(body.path) }))), { status: 200 });
      sim.revoked.push(body.locationId); sim.locations.delete(body.locationId);
      return new Response(JSON.stringify({ locationId: body.locationId, revoked: true }), { status: 200 });
    } };
    authority = mod.createBrowseAuthority({ runtime, dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [folder] }) }, window: null });
    mod.bindBrowseOwner({ contents: window.webContents, authority });
    try {
      await fresh();
      sim.scenario = 'native';
      sim.ignoreRendererClose = true; // the page's own asynchronous close does not complete at unload
      await click('.mw-open-folder');
      await waitFor(() => js(`document.querySelectorAll('.mw-location').length===2`), 'native folder');
      const owned = [...sim.locations.keys()].at(-1);
      const cli = (await authority.dispatch({ action: 'browse-open', input: { path: folder } })).locationId;
      await js(`location.hash = '#same-document'`);
      await delay(250);
      assert.deepEqual(sim.revoked, [], 'a same-document navigation releases nothing');
      // Removing the hash with loadURL can itself be a same-document navigation.
      const reloaded = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
      window.webContents.reload();
      await reloaded;
      await waitFor(() => sim.revoked.includes(owned), 'owned grant revoked by main when the page was reloaded', 3000);
      assert.ok(!sim.revoked.includes(cli), 'the CLI grant is not the page\'s to release');
      assert.ok(sim.locations.has(cli));
      // A grant that arrives from a dialog opened by the page that has since gone is closed at once.
      let release;
      const slow = mod.createBrowseAuthority({ runtime, dialog: { showOpenDialog: () => new Promise(resolve => { release = () => resolve({ canceled: false, filePaths: [folder] }); }) }, window: null });
      const opening = slow.openFolder();
      await delay(30);
      await slow.releaseOwned();
      release();
      const late = await opening;
      assert.deepEqual(late, { opened: false });
      assert.ok(sim.revoked.length >= 2, 'the late grant was revoked');
    } finally { authority = null; await fs.rm(folder, { recursive: true, force: true }); }
  });

  // ---- The Folder screen: the opening window, driven by the same browse controller ----
  const filteredFolder = () => js(`({
    empty: document.querySelector('.fo-empty b')?.textContent ?? null,
    detail: document.querySelector('.fo-empty .fo-mut')?.textContent ?? null,
    filter: document.querySelector('.fo-seg [aria-pressed="true"] span')?.textContent ?? null,
    count: document.querySelector('.fo-seg [aria-pressed="true"] small')?.textContent ?? null,
    query: document.querySelector('.aw-find input')?.value ?? null,
    heading: document.querySelector('.aw-loc')?.textContent ?? null,
    loading: !!document.querySelector('[aria-label="Still looking"]'),
    rows: [...document.querySelectorAll('.mw-tile')].map(tile => tile.title),
  })`);
  const openPartialDocuments = async scenario => {
    await folderWindow(scenario);
    await js(`window.mediaWellRepairFixture.command('browse-open')`);
    await waitFor(async () => [...sim.locations.values()].some(location => location.releasePage) && await tiles() === 9, 'first nine pictures and a held later page');
    await clickText('.fo-seg button', 'Documents');
    await waitFor(() => filteredFolder().then(state => state.filter === 'Documents' && !!state.empty), 'empty Documents while looking');
  };
  const stopPartialFolder = async () => {
    await clickText('.aw-bar button', 'Stop looking');
    await waitFor(() => filteredFolder().then(state => state.heading?.includes('stopped looking')), 'stopped folder');
  };
  await section('FOLDER partial inventory qualifies empty Documents while looking and after stopping', async () => {
    await openPartialDocuments('partial-folder');
    const looking = await filteredFolder();
    await stopPartialFolder();
    const stopped = await filteredFolder();
    console.log('Partial Folder states:', JSON.stringify({ looking, stopped }));
    assert.equal(looking.heading, 'Partial discovery, 9 items so far, still looking');
    assert.equal(stopped.heading, 'Partial discovery, 9 items so far, stopped looking');
    assert.deepEqual([looking.loading, stopped.loading], [true, false]);
    for (const state of [looking, stopped]) {
      assert.equal(state.filter, 'Documents');
      assert.equal(state.count, '0');
      assert.deepEqual(state.rows, []);
    }
    assert.deepEqual([looking.empty, stopped.empty], ['No matches so far.', 'No matches so far.'], 'both incomplete inventories qualify the empty result');
    assert.ok([looking, stopped].every(state => !state.detail?.includes('This folder has none of these.')));
  });

  const setFolderNameFilter = value => js(`(() => {
    const input = document.querySelector('.aw-find input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);

  await section('FOLDER partial inventory resumes to the held document with both filters intact', async () => {
    await openPartialDocuments('partial-folder');
    await setFolderNameFilter('00009');
    const looking = await filteredFolder();
    assert.equal(looking.query, '00009');
    assert.equal(looking.empty, 'No matches so far.');
    await stopPartialFolder();
    const stopped = await filteredFolder();
    assert.equal(stopped.query, '00009');
    assert.equal(stopped.filter, 'Documents');
    assert.equal(stopped.empty, 'No matches so far.');

    await clickText('.mw-banner button', 'Resume looking');
    await waitFor(() => filteredFolder().then(state => state.rows.includes('synthetic-00009.pdf')), 'held document after resume');
    const resumed = await filteredFolder();
    assert.deepEqual(resumed.rows, ['synthetic-00009.pdf']);
    assert.equal(resumed.query, '00009');
    assert.equal(resumed.filter, 'Documents');
    assert.equal(resumed.count, '1');
    assert.equal(resumed.empty, null);
    assert.equal(resumed.heading, 'Partial discovery, 10 items');
  });

  await section('FOLDER partial inventory can finish with an empty Documents filter', async () => {
    await openPartialDocuments('pictures-only');
    await stopPartialFolder();
    await clickText('.mw-banner button', 'Resume looking');
    await waitFor(() => q('.fo-found').then(message => message === 'Everything found.'), 'completed pictures-only inventory');
    const complete = await filteredFolder();
    assert.equal(complete.heading, 'Partial discovery, 9 items');
    assert.equal(complete.filter, 'Documents');
    assert.equal(complete.count, '0');
    assert.deepEqual(complete.rows, []);
    assert.equal(complete.empty, 'Nothing here matches.');
    assert.equal(complete.detail, 'This folder has none of these.');
    assert.equal(complete.loading, false);

    await setFolderNameFilter('missing-name');
    await waitFor(() => filteredFolder().then(state => state.detail === 'No file name matches what you typed in this group.'), 'empty name filter');
    await clickText('.fo-empty button', 'Show everything');
    await waitFor(() => tiles().then(total => total === 9), 'all nine pictures after clearing both filters');
    const cleared = await filteredFolder();
    assert.equal(cleared.query, '');
    assert.equal(cleared.filter, 'All');
    assert.equal(cleared.empty, null);
  });

  await section('FOLDER looking and done states, filter counts that match the found items, a picture opening while looking, and no old page names', async () => {
    const command = id => js(`window.mediaWellRepairFixture.command(${JSON.stringify(id)})`);
    // One read of everything the screen says about counts, so the checks cannot straddle an update.
    const read = () => js(`(() => { const num = t => Number(String(t).replace(/,/g, '')); const title = document.querySelector('.aw-loc')?.textContent ?? '';
      const filters = [...document.querySelectorAll('.fo-seg button')].map(b => ({ label: b.querySelector('span')?.textContent, count: b.querySelector('small') ? num(b.querySelector('small').textContent) : null, pressed: b.getAttribute('aria-pressed') }));
      const total = (title.match(/, ([\\d,]+) items?/) || [])[1];
      return { title, filters, total: total === undefined ? null : num(total), looking: /still looking/.test(title), found: !!document.querySelector('.fo-found'), stop: [...document.querySelectorAll('.aw-bar button')].some(b => b.textContent === 'Stop looking'), tiles: document.querySelectorAll('.mw-tile').length }; })()`);
    const sum = r => r.filters.filter(f => f.count !== null).reduce((n, f) => n + f.count, 0);
    // The open folder menu and the Start screen's "Earlier pages (temporary)" line are outside this rule for the preview: they name the old pages on purpose.
    const visibleText = () => js(`(() => { const root = document.querySelector('.mw-app'); const hidden = [...root.querySelectorAll('.fo-pop, .vs-earlier')]; const before = hidden.map(e => e.style.display); hidden.forEach(e => { e.style.display = 'none'; }); const text = root.innerText; hidden.forEach((e, i) => { e.style.display = before[i]; }); return text; })()`);
    // Nothing opened yet: the media already added show as one collection, and no old page is named.
    await folderWindow('mixed-slow');
    await waitFor(() => read().then(r => r.total === 3), 'kept media');
    const opening = await visibleText();
    assert.doesNotMatch(opening, /\b(Browse|Library|Research Desk|Media)\b/, 'no old page name on the opening window: ' + opening.slice(0, 300));
    assert.equal(await q('.aw-back'), 'Your vaults', 'Back on the Folder root leads to Start');
    assert.equal(await js(`!!document.querySelector('.aw-find input[aria-label="Find in this folder"]') && !!document.querySelector('[aria-label="Command palette"]') && !!document.querySelector('[aria-label="Settings"]') && !!document.querySelector('.aw-cheat')`), true, 'Find, palette hint, Settings gear and shortcuts hint');
    assert.equal(await js(`document.querySelector('.aw-cheat').textContent.includes('Keyboard shortcuts')`), true);
    // Still looking: counts so far agree with each other at every poll, recordings show their length, only file names can be searched.
    await command('browse-open');
    await waitFor(() => read().then(r => r.looking && r.total > 0), 'looking state');
    // A picture opens while the folder is still being read, and Back returns to the folder.
    assert.equal((await read()).looking, true);
    await waitFor(() => js(`[...document.querySelectorAll('.mw-tile')].some(e => e.querySelector(':scope > small').textContent.startsWith('Image'))`), 'a picture tile');
    await js(`[...document.querySelectorAll('.mw-tile')].find(e => e.querySelector(':scope > small').textContent.startsWith('Image')).click()`);
    await waitFor(() => js(`!!document.querySelector('.aw-back')`), 'picture opened while looking');
    assert.equal(await js(`document.querySelector('.aw-back').textContent`), 'Back to Exhibition research');
    await click('.aw-back');
    await waitFor(() => js(`!!document.querySelector('.fo-seg')`), 'folder again');
    let polls = 0, sawLooking = 0;
    for (;;) {
      const r = await read();
      assert.equal(sum(r), r.total, `filter counts add up to the title count while looking: ${JSON.stringify(r)}`);
      polls++;
      if (r.looking) { sawLooking++; assert.equal(r.stop, true, 'Stop looking is offered while looking'); assert.equal(r.found, false); }
      else break;
      await delay(60);
    }
    assert.ok(sawLooking >= 1 && polls >= 2, 'the folder was seen while still being read');
    assert.equal(await js(`document.querySelector('.fo-name').textContent`), 'Exhibition research');
    const done = await read();
    assert.equal(done.found, true, 'Everything found. appears when done');
    assert.equal(done.stop, false);
    assert.match(done.title, /Exhibition research, 30 items$/, 'the total includes all three readable text files');
    assert.deepEqual(done.filters.map(f => f.label), ['All', 'Pictures', 'Recordings', 'Documents']);
    assert.equal(done.filters[0].count, null, 'All carries no count');
    assert.match(await js(`document.querySelector('.aw-status-l').textContent`), /Only file names can be searched so far\./);
    assert.equal(await js(`[...document.querySelectorAll('.mw-tile-length')].some(e => e.textContent === '18:32')`), true, 'a recording shows its length');
    // The folder menu holds Settings today; Keep a copy arrives with its own screen.
    await click('[aria-label="Folder menu"]');
    assert.deepEqual(await js(`[...document.querySelectorAll('.fo-pop [role=menuitem]')].map(e => e.textContent)`), ['Settings', 'Search and ask', 'Library', 'Media', 'Processing', 'Browse', 'Get started']);
    await click('[aria-label="Folder menu"]');
    // Every filter shows exactly the items it counts, including plain text under Documents.
    for (const [label, kinds] of [['Pictures', ['Image']], ['Recordings', ['Audio', 'Video']], ['Documents', ['Document', 'Text file']]]) {
      await clickText('.fo-seg button', label);
      const r = await read();
      const expected = r.filters.find(f => f.label === label).count;
      assert.equal(r.tiles, expected, `${label} shows ${expected} tiles`);
      assert.equal(await js(`[...document.querySelectorAll('.mw-tile > small')].every(s => ${JSON.stringify(kinds)}.some(k => s.textContent.startsWith(k)))`), true, `${label} shows only its kinds`);
    }
    await clickText('.fo-seg button', 'All');
    const all = await read();
    assert.equal(all.tiles, all.total);
    assert.equal(await js(`[...document.querySelectorAll('.mw-tile > small')].filter(s => s.textContent.startsWith('Text file')).length`), 3, 'All includes the three text files');
    await shot('folder-done');
    assert.doesNotMatch(await visibleText(), /\b(Browse|Library|Research Desk|Media)\b/, 'no old page name once a folder is open');
  });

  await section('FOLDER nothing usable: the empty state names the skipped files and offers another folder', async () => {
    await folderWindow('empty-skipped');
    await js(`window.mediaWellRepairFixture.command('browse-open')`);
    await waitFor(() => js(`!!document.querySelector('.fo-empty')`), 'empty state');
    const empty = await js(`document.querySelector('.fo-empty').innerText`);
    assert.match(empty, /No pictures, recordings or documents here\./);
    assert.match(empty, /14 other files were skipped\./);
    assert.equal(await js(`document.querySelector('.fo-empty button')?.textContent`), 'Choose another folder');
    assert.match(await js(`document.querySelector('.aw-loc').textContent`), /Nothing usable, 0 items/);
    assert.equal(await js(`document.querySelector('.aw-find input').disabled`), true);
    await shot('folder-empty');
  });

  // The page policy is the one the main process sets (ENGINE_CSP), so a picture the browser may not show fails here as it does in the app.
  const pictures = () => js(`[...document.querySelectorAll('.mw-tile-art')].map(a => { const i = a.querySelector('img'); return { img: !!i, loaded: !!i && i.complete && i.naturalWidth > 0, note: a.querySelector('.mw-tile-placeholder small')?.textContent ?? null }; })`);
  await section('FOLDER pictures of kept media show as real pictures on a clean launch', async () => {
    await folderWindow('small');
    await waitFor(() => js(`document.querySelectorAll('.mw-tile-art img').length >= 2`), 'picture tiles', 6000);
    await delay(300);
    const art = await pictures();
    assert.ok(art.filter(a => a.img).length >= 2 && art.filter(a => a.img).every(a => a.loaded), 'every picture tile decodes: ' + JSON.stringify(art));
  });
  await section('FOLDER a picture that cannot be shown falls back to its placeholder, not a broken-image icon', async () => {
    window.setContentSize(1440, 900); sim.scenario = 'small';
    await window.loadURL(base + '#folder-broken'); await js('location.reload()');
    await waitFor(() => js(`!!document.querySelector('.fo') && document.querySelectorAll('.mw-tile').length >= 3`), 'kept media with a broken picture', 6000);
    await waitFor(() => js(`[...document.querySelectorAll('.mw-tile')].every(t => !t.textContent.includes('Preparing'))`), 'previews settled', 6000);
    await delay(300);
    const art = await pictures();
    assert.ok(art.every(a => !a.img || a.loaded), 'no tile keeps an image that failed: ' + JSON.stringify(art));
    assert.ok(art.some(a => a.note === 'Preview could not be made'), 'the undecodable picture shows its placeholder text: ' + JSON.stringify(art));
  });
  await section('GET STARTED a removal that committed but lost its answer shows no error; a real failure still does', async () => {
    window.setContentSize(1440, 900); sim.scenario = 'small';
    const remove = async mode => {
      await window.loadURL(base + '#folder-teaching'); await js('location.reload()');
      await waitFor(() => js(`!!document.querySelector('.fo')`), 'Folder screen');
      await js(`window.mediaWellRepairFixture.teachingMode.mode = ${JSON.stringify(mode)}`);
      await click('[aria-label="Folder menu"]');
      await clickText('.fo-pop [role=menuitem]', 'Get started');
      await waitFor(() => js(`!!document.querySelector('.mw-example')`), 'Get started page');
      await waitFor(() => js(`[...document.querySelectorAll('.mw-example button')].some(b => b.textContent === 'Remove example' && !b.disabled)`), 'Remove example offered');
      await clickText('.mw-example button', 'Remove example');
      await waitFor(() => js(`window.mediaWellRepairFixture.calls.includes('teaching.remove')`), 'removal asked');
      await delay(1500); // the settled-state check reads again before it decides
    };
    await remove('lose');
    assert.equal(await js(`document.querySelector('[role=alert]')?.textContent ?? null`), null, 'a committed removal shows no error');
    assert.equal(await js(`document.querySelector('.mw-example button').textContent`), 'Open example', 'the page shows the removed state');
    await remove('fail');
    assert.match(await js(`document.querySelector('[role=alert]')?.textContent ?? ''`), /The example action did not complete/, 'a real failure still shows the error');
  });

  await section('FOLDER Back returns to the same scroll position', async () => {
    await folderWindow('mixed-big');
    await js(`window.mediaWellRepairFixture.command('browse-open')`);
    await waitFor(() => js(`document.querySelector('.fo-found') !== null`), 'everything found', 15000);
    await js(`document.querySelector('.mw-gallery-scroll').scrollTop = 1800`);
    await delay(300);
    const before = await js(`document.querySelector('.mw-gallery-scroll').scrollTop`);
    assert.ok(before > 1000, 'the grid scrolled: ' + before);
    const first = await js(`(() => { const t = [...document.querySelectorAll('.mw-tile')].find(e => e.querySelector(':scope > small').textContent.startsWith('Image') && e.getBoundingClientRect().top > 200); t.click(); return t.title; })()`);
    await waitFor(() => js(`!!document.querySelector('.aw-back')`), 'picture view');
    assert.match(await js(`document.querySelector('.aw-back').textContent`), /^Back to Exhibition research$/);
    assert.equal(await js(`document.querySelector('.mw-gallery-scroll')`), null, 'the grid is replaced by the picture');
    await click('.aw-back');
    await waitFor(() => js(`!!document.querySelector('.mw-gallery-scroll')`), 'grid again');
    await delay(300);
    const after = await js(`document.querySelector('.mw-gallery-scroll').scrollTop`);
    assert.ok(Math.abs(after - before) <= 2, `Back restores the scroll position: ${before} -> ${after} (opened ${first})`);
  });

  // Your vaults is where the app opens. The fixture's vault bridge lists sim.vaults; opening one opens a synthetic folder.
  const startWindow = async vaults => { window.setContentSize(1440, 900); sim.scenario = 'small'; sim.vaults = vaults; sim.saved = []; sim.remembered = 0; await window.loadURL(base + '#start'); await js('location.reload()'); await waitFor(() => js(`document.querySelector(".vs-name")?.textContent === "Your vaults"`), 'Your vaults'); };
  const place = (name, state = { state: 'available' }) => ({ name, displayPath: '/synthetic/' + name, disk: state.disk ?? null, ...state });
  const vault = (id, name, folders, lastOpenedAt, record = place(name + ' record')) => ({ vaultId: hex(id, 32), name, createdAt: '2026-10-01T09:00:00.000Z', lastOpenedAt, localOnly: true, folders: folders.map((f, i) => ({ folderId: hex(id * 1000 + i, 32), ...f })), record });

  await section('START with no vaults shows Make your first vault, New vault…, the example link and the earlier pages', async () => {
    await startWindow([]);
    await waitFor(() => js(`!!document.querySelector(".vs-first")`), 'first-vault card');
    assert.equal(await q('.vs-first h2'), 'Make your first vault');
    assert.equal(await q('.vs-first .vs-line'), 'A vault is a project: some folders, plus what MultiWell finds in them. Your files stay where they are.');
    assert.equal(await q('.vs-first .vs-btn'), 'New vault…');
    assert.equal(await q('.vs-link'), 'Try it with an example vault');
    assert.deepEqual(await js(`[...document.querySelectorAll('.vs-earlier button')].map(e => e.textContent)`), ['Search and ask', 'Library', 'Media', 'Processing', 'Browse', 'Get started'], 'the temporary line of earlier pages');
    assert.equal(await js(`document.querySelector(".vs-cards")`), null, 'no cards without vaults');
    assert.equal(await js(`document.querySelector(".aw-back")`), null, 'nothing to go back to');
    assert.equal(await js(`document.querySelector(".aw-find")`), null);
    await shot('start-first');
  });

  await section('START vaults show as cards, most recent first, with folders and use, no invented counts; a vault with a disk away says so', async () => {
    const today = new Date().toISOString();
    await startWindow([
      vault(1, 'Exhibition research', [place('Photos'), place('Notes')], today),
      vault(2, 'Radio archive', [place('Tapes', { state: 'away', reason: 'not-connected', disk: 'Archive Disk' })], null),
    ]);
    await waitFor(() => js(`document.querySelectorAll(".vs-card").length === 2`), 'vault cards');
    const cards = await js(`[...document.querySelectorAll(".vs-card")].map(e => e.innerText.replace(/\\s+/g, " ").trim())`);
    assert.deepEqual(cards, ['Exhibition research 2 folders Used today', 'Radio archive 1 folder Disk not connected: Archive Disk. Connect it or choose where it moved. Not opened yet']);
    assert.doesNotMatch(cards.join(), /%|searchable|items/);
    assert.equal(await js(`document.querySelectorAll(".vs-ico.warn").length`), 1, 'only the vault with a disk away');
    assert.equal(await js(`document.querySelector(".vs-first")`), null, 'no first-vault card once there are vaults');
    assert.equal(await q('.vs-top .vs-btn'), 'New vault…');
    await shot('start-remembered');
  });

  await section('START opening a vault shows its folder, and Back on the vault returns to Your vaults', async () => {
    await startWindow([vault(1, 'Exhibition research', [place('Photos')], null)]);
    await waitFor(() => js(`document.querySelectorAll(".vs-card").length === 1`), 'vault card');
    await click('.vs-card');
    await waitFor(() => js(`!!document.querySelector(".fo") && !document.querySelector(".vs-name")`), 'vault screen');
    assert.equal(await q('.aw-back'), 'Your vaults');
    await click('.aw-back');
    await waitFor(() => js(`document.querySelector(".vs-name")?.textContent === "Your vaults" && !document.querySelector(".fo")`), 'Your vaults again');
  });

  await section('PHOTO a picture opens large with a strip, facts, Details and a disabled Add to a selection; arrows step; Back keeps the place; opening a folder shows no workspace message', async () => {
    sim.remembered = 0;
    await folderWindow('mixed-big');
    await js(`window.mediaWellRepairFixture.command('browse-open')`);
    await waitFor(() => js(`document.querySelector('.fo-found') !== null`), 'everything found', 15000);
    await waitFor(() => sim.remembered === 1, 'the folder was remembered', 5000);
    await delay(400);
    assert.equal(await js(`/Workspace (operation|remembered)/.test(document.querySelector('.mw-app').innerText)`), false, 'no workspace message over the folder after opening it');
    await js(`document.querySelector('.mw-gallery-scroll').scrollTop = 1800`);
    await delay(300);
    const before = await js(`document.querySelector('.mw-gallery-scroll').scrollTop`);
    await js(`(() => { const t = [...document.querySelectorAll('.mw-tile')].find(e => e.querySelector(':scope > small').textContent.startsWith('Image') && e.getBoundingClientRect().top > 200); t.click(); })()`);
    await waitFor(() => js(`!!document.querySelector('.ph')`), 'Photo screen');
    const read = () => js(`(() => ({ loc: document.querySelector('.aw-loc').textContent, facts: document.querySelector('[data-part=facts]').textContent, back: document.querySelector('.aw-back').textContent,
      add: (() => { const b = [...document.querySelectorAll('[data-part=actions] button')].find(e => e.textContent === 'Add to a selection'); return !!b && b.disabled; })(),
      thumbs: document.querySelectorAll('.ph-strip .mw-strip-thumb').length, active: document.querySelector('.ph-strip .mw-strip-thumb.active')?.title ?? '',
      stage: document.querySelector('.ph-stage').getBoundingClientRect().height, win: document.querySelector('.aw-main').getBoundingClientRect().height }))()`);
    const one = await read();
    assert.match(one.loc, /^Picture [\d,]+ of [\d,]+$/);
    assert.equal(one.back, 'Back to Exhibition research');
    assert.equal(one.add, true, 'Add to a selection is drawn disabled');
    assert.ok(one.thumbs > 1, 'a strip of neighbours');
    assert.ok(one.facts.startsWith(one.active.split(' · ')[0]), `facts line names the file: ${one.facts} / ${one.active}`);
    assert.ok(one.stage > one.win * 0.5, `the picture takes most of the window: ${one.stage} of ${one.win}`);
    assert.equal(await js(`document.querySelector('.ph-read')`), null, 'no text line for a picture the app has not read');
    await click('.ph-acts button:not(.pri)');
    assert.match(await js(`document.querySelector('.ph-det').innerText`), /Location[\s\S]*Original/);
    await click('.ph-acts button:not(.pri)');
    assert.equal(await js(`document.querySelector('.ph-det')`), null, 'Details closes again');
    const n = Number(one.loc.match(/Picture ([\d,]+)/)[1].replace(/,/g, ''));
    await js(`document.querySelector('.ph').focus()`);
    await js(`document.querySelector('.ph').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
    await waitFor(() => read().then(r => Number(r.loc.match(/Picture ([\d,]+)/)[1].replace(/,/g, '')) === n + 1), 'the next picture one key press away');
    await js(`document.querySelector('.ph').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))`);
    await waitFor(() => read().then(r => r.loc === one.loc && r.facts === one.facts), 'back to the first picture');
    await shot('photo');
    await click('.aw-back');
    await waitFor(() => js(`!!document.querySelector('.mw-gallery-scroll')`), 'grid again');
    await delay(300);
    const after = await js(`document.querySelector('.mw-gallery-scroll').scrollTop`);
    assert.ok(Math.abs(after - before) <= 2, `Back restores the place in the folder: ${before} -> ${after}`);
  });

  await section('RECORDING a recording opens from the folder and plays at one click through ranges, follows its transcript, seeks from a line, keeps playing behind the folder, and shows each state', async () => {
    sim.linked.clear(); sim.contentRanges.length = 0; sim.contentMoved = false;
    await folderWindow('mixed-slow');
    await js(`window.mediaWellRepairFixture.command('browse-open')`);
    await waitFor(() => js(`document.querySelector('.fo-found') !== null`), 'everything found', 40000);
    const tileFor = word => `[...document.querySelectorAll('.mw-tile')].find(e => e.querySelector(':scope > small').textContent.startsWith(${JSON.stringify(word)}))`;
    // Audio, never registered: opens on the Recording screen with no transcript, no set-up, and the contract's state.
    await js(`${tileFor('Audio')}.click()`);
    await waitFor(() => js(`!!document.querySelector('.rc')`), 'Recording screen');
    const screen = () => js(`(() => ({ back: document.querySelector('.aw-back').textContent, loc: document.querySelector('.aw-loc').textContent, title: document.querySelector('.rc-title').textContent,
      time: document.querySelector('[data-part=time]').textContent, playing: !!document.querySelector('[aria-label="Pause"].rc-pp'), moved: !!document.querySelector('.rc-moved'),
      acts: [...document.querySelectorAll('[data-part=actions] button')].map(b => [b.textContent, b.disabled]),
      lines: [...document.querySelectorAll('.rc-ln')].map(b => b.textContent), now: document.querySelector('.rc-ln.now')?.textContent ?? null,
      notr: document.querySelector('.rc-notr')?.innerText ?? null, note: document.querySelector('.rc-note')?.textContent ?? null,
      el: (v => v && { paused: v.paused, t: v.currentTime, d: v.duration, attached: document.contains(v) })(window.mediaWellRepairFixture.playback.element) }))()`);
    await waitFor(() => js(`!!document.querySelector('.rc-notr[data-state=without]')`), 'the no-transcript state');
    const first = await screen();
    assert.equal(first.back, 'Back to Exhibition research');
    assert.match(first.loc, /^Recording [\d,]+ of [\d,]+$/);
    assert.deepEqual(first.acts, [['Add this moment to a selection', true], ['Summarise this recording', true]], 'both actions are drawn; neither has a screen yet');
    assert.match(first.notr, /No transcript yet\.[\s\S]*Add one you already have, or let MultiWell make one\.[\s\S]*Add one you already have…[\s\S]*Make this folder searchable…/);
    assert.equal(first.note, null, 'the model-made note belongs to a transcript');
    await waitFor(() => js(`window.mediaWellRepairFixture.playback.element.readyState >= 1`), 'recording metadata through the range route');
    assert.ok(sim.contentRanges.length >= 1 && sim.contentRanges.every(h => /^bytes=\d*-\d*$/.test(h)), 'bytes come only from range requests: ' + sim.contentRanges);
    await click('.rc-bigplay');
    await waitFor(() => screen().then(s => s.playing && s.el.t > 0.3), 'playback running after one click');
    assert.equal(await js(`window.mediaWellRepairFixture.calls.some(c => /^POST /.test(c))`), false, 'nothing was registered or processed to play');
    // Attach a transcript you already have: the line list appears and follows the sound.
    await click('.rc-notr button:not(.pri)');
    await waitFor(() => js(`!!document.querySelector('.mw-link-list button')`), 'text files to choose from');
    await click('.mw-link-list button');
    await clickText('.mw-link-actions button', 'Link text');
    await waitFor(() => js(`document.querySelectorAll('.rc-ln').length === 3`), 'transcript lines');
    const lined = await screen();
    assert.match(lined.lines[2], /^02:14Curator\s*The circles of colour slow people down\.$/);
    assert.match(lined.note, /Transcripts are made by a model and can contain mistakes\./);
    // Clicking a line seeks there and the line becomes the current one.
    await click('.rc-ln:nth-child(2)');
    await waitFor(() => screen().then(s => s.el.t >= 98 && s.el.t < 104 && /^01:38/.test(s.now ?? '')), 'seek to 01:38 from the transcript');
    await shot('recording');
    // Opening at a moment (the seam search results use): a fresh load starts at 02:14, paused until Play.
    const held = await js(`({ key: window.mediaWellRepairFixture.playback.getState().key, src: window.mediaWellRepairFixture.playback.element.src })`);
    await js(`(p => { p.stop(); p.load(${JSON.stringify(held.key)}, ${JSON.stringify(held.src)}, 134); })(window.mediaWellRepairFixture.playback)`);
    await waitFor(() => screen().then(s => Math.abs(s.el.t - 134) < 1 && s.el.d > 190 && s.el.paused), 'start at 02:14');
    assert.match((await screen()).time, /^02:14 \/ 03:20$/);
    // Playback survives going back to the folder: the same element keeps playing with the screen gone.
    await js(`window.mediaWellRepairFixture.playback.toggle()`);
    await waitFor(() => js(`!window.mediaWellRepairFixture.playback.element.paused`), 'playing again');
    const before = await js(`window.mediaWellRepairFixture.playback.element.currentTime`);
    await click('.aw-back');
    await waitFor(() => js(`!!document.querySelector('.mw-gallery-scroll') && !document.querySelector('.rc')`), 'folder again');
    await delay(1200);
    const behind = await js(`(v => ({ paused: v.paused, t: v.currentTime }))(window.mediaWellRepairFixture.playback.element)`);
    assert.equal(behind.paused, false, 'still playing behind the folder');
    assert.ok(behind.t > before + 0.8, `time moved on while the folder showed: ${before} -> ${behind.t}`);
    await js(`window.mediaWellRepairFixture.playback.element.pause()`);
    // The same file says what it is again: reopening a different recording replaces playback; a refused file reads as moved.
    await js(`${tileFor('Video')}.click()`);
    await waitFor(() => js(`!!document.querySelector('.rc')`), 'a video opens');
    assert.ok(await js(`!!document.querySelector('.rc-frame video')`), 'a video is shown in the stage');
    sim.contentMoved = true;
    await js(`window.mediaWellRepairFixture.playback.stop()`);
    await js(`document.querySelector('.aw-back').click()`);
    await waitFor(() => js(`!!document.querySelector('.mw-gallery-scroll')`), 'folder');
    // A recording not played before (the browser keeps the bytes of one it has) whose file the engine now refuses.
    await js(`[...document.querySelectorAll('.mw-tile')].filter(e => e.querySelector(':scope > small').textContent.startsWith('Audio'))[1].click()`);
    await waitFor(() => js(`!!document.querySelector('.rc-moved')`), 'moved state', 12000);
    const moved = await screen();
    assert.match(await js(`document.querySelector('.rc-moved').innerText`), /This recording has moved\.[\s\S]*Find the file…/);
    await shot('recording-moved');
    sim.contentMoved = false;
  });

  const failed = results.filter(r => !r.ok);
  if (!results.length) throw new Error(`No sections matched ${testMatch}`);
  console.log(`MEDIAWELL_REPAIRS ${results.length - failed.length}/${results.length} passed`);
  server.close(); window.destroy();
  app.exit(failed.length ? 1 : 0);
}).catch(error => { console.error(error.stack); app.exit(1); });
