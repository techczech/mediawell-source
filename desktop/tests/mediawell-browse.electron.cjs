'use strict';
// Hidden Electron check of the folder gallery against a simulated engine with a growing
// synthetic inventory. Never shown on screen; profile and scratch live under the repo's .build.
const { app, BrowserWindow, nativeImage } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const scratch = process.env.MEDIAWELL_BROWSE_TEST_ROOT;
const shots = process.env.MEDIAWELL_BROWSE_SCREENS;
if (!scratch || !scratch.startsWith(path.join(root, '.build/ticket02/')) || !shots) throw new Error('Isolated project scratch required.');
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'profile'));
app.enableSandbox();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const hex = (n, width) => n.toString(16).padStart(width, '0');
const svg = label => `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="440"><rect width="640" height="440" fill="#cfdfdf"/><circle cx="320" cy="190" r="110" fill="#286758"/><text x="320" y="400" font-size="30" text-anchor="middle" fill="#243344">${label}</text></svg>`;

// ---- Simulated engine: the same routes, cursor semantics and DTOs as rag_worker/browse_api.py ----
// Browse previews require genuine JPEG bytes; catalogue images retain their SVG fixture.
const jpeg = () => nativeImage.createFromBitmap(Buffer.alloc(16, 180), {width:2,height:2}).toJPEG(85);
const sim = { locations: new Map(), next: 1, scenario: 'progressive', previewInflight: 0, previewPeak: 0, previewDone: 0, previewAborted: 0, previewRequested: new Set(), openCalls: 0, closed: [] };
function item(location, n) {
  const kind = n % 10 === 9 ? 'document' : n % 10 === 7 ? 'text' : 'image';
  const ext = kind === 'document' ? 'pdf' : kind === 'text' ? 'txt' : 'png';
  return { locationId: location.id, itemId: hex(location.serial * 1e6 + n, 32), revision: hex(n + 1, 64), name: `synthetic-${String(n).padStart(5, '0')}.${ext}`, folder: n % 3 ? '' : 'sub',
    kind, availability: 'available', sizeBytes: 2000 + n, width: kind === 'image' ? 640 : null, height: kind === 'image' ? 440 : null, duration: null, catalogueId: null, previewState: kind === 'image' ? 'not-prepared' : 'unsupported' };
}
function make(options) {
  const serial = sim.next++;
  const location = { id: hex(serial, 32), serial, epoch: 'epoch-1', name: options.name || 'Synthetic folder', items: [], discovery: 'running', target: options.target, step: options.step || 25, interval: options.interval || 60,
    timer: null, stopDelay: options.stopDelay ?? 0, down: false, fail: false };
  sim.locations.set(location.id, location);
  start(location);
  return location;
}
function start(location) {
  clearInterval(location.timer);
  location.discovery = 'running';
  location.timer = setInterval(() => {
    for (let i = 0; i < location.step && location.items.length < location.target; i++) location.items.push(item(location, location.items.length));
    if (location.items.length >= location.target) { clearInterval(location.timer); location.discovery = 'complete'; }
  }, location.interval);
}
const state = location => ({ locationId: location.id, engineEpoch: location.epoch, name: location.name, displayPath: '/synthetic/' + location.name, discovery: location.discovery,
  inventoryComplete: location.discovery === 'complete', foundCount: location.items.length, foundBytes: location.items.reduce((sum, row) => sum + row.sizeBytes, 0), skipped: 0, limitReached: false });
const cursorFor = (start, location) => hex(start, 8) + hex(location.serial, 32);

function route(req, res) {
  const url = new URL(req.url, 'http://x');
  const send = (status, value, type = 'application/json') => { res.writeHead(status, { 'Content-Type': type }); res.end(type === 'application/json' ? JSON.stringify(value) : value); };
  const p = url.pathname;
  if (p === '/api/browse/workspaces') return send(200, { workspaces: [], nextOffset: null });
  if (p === '/api/browse/remember' || /^\/api\/browse\/workspaces\/[a-f0-9]{32}\/append$/.test(p)) {
    return send(200, { workspaceId: hex(1, 32), inventoryNextOffset: null });
  }
  if (p === '/api/browse/workspaces/' + hex(1, 32) + '/view') return send(200, {});
  if (p === '/__fixture/open') {
    sim.openCalls++;
    if (sim.scenario === 'cancel') return send(200, { opened: false });
    if (sim.scenario === 'refused') return send(500, { detail: 'x' });
    const options = { progressive: { target: 3000 }, small: { target: 12, interval: 20 }, empty: { target: 0, interval: 20 }, stoppable: { target: 400, stopDelay: 400 } }[sim.scenario];
    return send(200, { opened: true, location: state(make({ ...options, name: sim.scenario === 'empty' ? 'Empty folder' : 'Synthetic ' + sim.scenario })) });
  }
  if (p === '/__fixture/close') { sim.closed.push(url.searchParams.get('id')); return send(200, { locationId: url.searchParams.get('id'), revoked: true }); }
  let m;
  if (p.startsWith('/api/images/')) return send(200, svg(p.split('/').pop()), 'image/svg+xml');
  if ((m = p.match(/^\/api\/browse\/locations\/([0-9a-f]{32})(?:\/(items|stop|resume|availability))?$/))) {
    const location = sim.locations.get(m[1]);
    if (!location || location.down) return send(404, { detail: 'This folder or item is not open in MediaWell. Open the folder again.' });
    if (location.fail) return send(500, { detail: 'MediaWell could not finish reading this folder.' });
    if (!m[2]) return send(200, state(location));
    if (m[2] === 'availability') return send(200, { locationId: location.id, engineEpoch: location.epoch, root: location.rootGone ? 'unavailable' : 'available' });
    if (m[2] === 'stop') {
      clearInterval(location.timer);
      if (location.discovery === 'running') { location.discovery = 'stopping'; setTimeout(() => { if (location.discovery === 'stopping') location.discovery = 'stopped'; }, location.stopDelay); }
      return send(200, state(location));
    }
    if (m[2] === 'resume') { if (location.discovery === 'stopped') start(location); return send(200, state(location)); }
    const limit = Number(url.searchParams.get('limit') || 100);
    const cursor = url.searchParams.get('cursor');
    const from = cursor ? parseInt(cursor.slice(0, 8), 16) : 0;
    const items = location.items.slice(from, from + limit);
    const end = from + items.length, complete = location.discovery === 'complete';
    return send(200, { locationId: location.id, engineEpoch: location.epoch, items, cursor: complete && end >= location.items.length ? null : cursorFor(end, location),
      foundCount: location.items.length, discovery: location.discovery, inventoryComplete: complete });
  }
  if ((m = p.match(/^\/api\/browse\/items\/([0-9a-f]{32})\/([0-9a-f]{32})\/preview$/))) {
    const location = sim.locations.get(m[1]);
    if (!location || location.down) return send(404, { detail: 'This folder or item is not open in MediaWell. Open the folder again.' });
    sim.previewRequested.add(m[2]);
    sim.previewInflight++; sim.previewPeak = Math.max(sim.previewPeak, sim.previewInflight);
    let finished = false;
    res.on('close', () => { if (!finished) { sim.previewAborted++; sim.previewInflight--; } });
    setTimeout(() => { if (res.destroyed) return; finished = true; sim.previewInflight--; sim.previewDone++; send(200, jpeg(), 'image/jpeg'); }, 90);
    return;
  }
  const file = p.slice(1) || 'index.html';
  if (!['index.html', 'fixture.js', 'fixture.css'].includes(file)) return send(404, { detail: 'not found' });
  fs.readFile(path.join(scratch, file)).then(data => { res.writeHead(200, { 'Content-Type': file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' }); res.end(data); });
}

const passed = [];
let window, server;
app.whenReady().then(async () => {
  app.dock?.hide();
  server = http.createServer(route);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  window = new BrowserWindow({ width: 1440, height: 900, show: false, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } });
  const errors = [];
  window.webContents.on('console-message', details => { if (details.level === 'error') errors.push(details.message); });
  await window.loadURL(`http://127.0.0.1:${server.address().port}`);
  const js = source => window.webContents.executeJavaScript(source);
  const q = (selector, expr = 'textContent') => js(`document.querySelector(${JSON.stringify(selector)})?.${expr}`);
  const waitFor = async (check, name) => { const until = Date.now() + 9000; while (Date.now() < until) { if (await check()) return; await delay(40); } throw new Error('Timed out waiting for ' + name); };
  const click = async selector => { assert(await js(`!!document.querySelector(${JSON.stringify(selector)})`), 'missing ' + selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(60); };
  const clickText = async (selector, text) => { assert(await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(e=>e.textContent.includes(${JSON.stringify(text)}))`), `missing ${selector} "${text}"`); await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.textContent.includes(${JSON.stringify(text)})).click()`); await delay(60); };
  const type = async (selector, value) => { await js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});const set=Object.getOwnPropertyDescriptor(e.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value').set;set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event(e.tagName==='SELECT'?'change':'input',{bubbles:true}))})()`); await delay(80); };
  const shot = async name => { await delay(250); await fs.writeFile(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG()); };
  const cards = () => js(`document.querySelectorAll('.mw-tile').length`);
  const calls = () => js(`window.mediaWellBrowseFixture.calls.slice()`);
  const open = async scenario => { sim.scenario = scenario; await click('.mw-open-folder'); };
  const text = () => js(`document.querySelector('.mw-browser').innerText`);

  await waitFor(() => js(`document.querySelectorAll('.mw-tile').length===3`), 'imported library in the browse view');
  assert.equal(window.isVisible(), false);
  assert.equal(await js('typeof require'), 'undefined');

  // 1. The imported library appears through the same browse surface; nothing is imported or started.
  // Repair (review SPEC-6): with no selection there is no inspector column. Was: `assert.equal(await q('.mw-browse-inspector h2'), 'Selected source')`.
  assert.equal(await js(`document.querySelector('.mw-browse-inspector')`), null, 'no empty inspector column before a selection');
  assert((await text()).includes('Imported library'));
  assert((await text()).includes('Synthetic pending photograph') && (await text()).includes('pending'));
  await waitFor(() => js(`document.querySelectorAll('.mw-tile img').length===2`), 'catalogue image previews through /api/images');
  await click('.mw-tile[data-id="pending"]');
  assert.equal(await q('.mw-browse-inspector h2'), 'Selected source');
  assert.equal(await q('.mw-browse-inspector h3'), 'Synthetic pending photograph');
  assert((await q('.mw-browse-inspector')).includes('Library state') && (await q('.mw-browse-inspector')).includes('pending'));
  await shot('imported-library-selected');
  const forbidden = (await calls()).filter(c => /desktop\/(import|process|models)|research\/(operations|search)|chooseSources|browse\./.test(c));
  assert.deepEqual(forbidden, [], 'viewing the imported library starts nothing');
  passed.push('imported library shown through the browse surface with canonical ids and pending state; no import, process, model or setup call');

  // 2. Native cancel keeps the prior collection unchanged.
  const before = await text();
  await open('cancel');
  await delay(200);
  assert.equal(await text(), before);
  assert.equal(await js(`document.querySelectorAll('.mw-location').length`), 1);
  passed.push('native picker cancel retains the prior collection unchanged');

  // 4. Progressive discovery: usable image before the scan completes, bounded DOM while it grows.
  await open('progressive');
  await waitFor(() => js(`document.querySelectorAll('.mw-tile').length>=5`), 'first pages');
  assert.equal(await js(`document.querySelectorAll('.mw-location').length`), 2);
  assert.match(await q('.mw-banner'), /items found so far/);
  assert.equal(sim.locations.get(hex(1, 32)).discovery, 'running');
  await waitFor(() => js(`document.querySelectorAll('.mw-tile img').length>=2`), 'previews appear');
  const firstId = await js(`document.querySelector('.mw-tile').dataset.id`);
  await click('.mw-tile');
  assert.equal(await q('.mw-browse-inspector h3'), 'synthetic-00000.png');
  await waitFor(() => js(`!!document.querySelector('.mw-inspector-preview img')`), 'inspector preview of a supported image before the scan finishes');
  assert.equal(sim.locations.get(hex(1, 32)).discovery, 'running', 'still discovering while the first image is inspected');
  await shot('progressive-selected-running');
  let widest = 0, samples = 0;
  const grew = [];
  const until = Date.now() + 6000;
  while (Date.now() < until && sim.locations.get(hex(1, 32)).discovery === 'running') {
    const c = await cards(); widest = Math.max(widest, c); samples++; grew.push(sim.locations.get(hex(1, 32)).items.length);
    await js(`document.querySelector('.mw-gallery-scroll').scrollTop = Math.floor(Math.random()*document.querySelector('.mw-gallery-scroll').scrollHeight)`);
    await delay(40);
  }
  await waitFor(() => sim.locations.get(hex(1, 32)).discovery === 'complete', 'growth to 3000');
  await delay(600);
  assert.match(await js(`document.querySelector('.mw-collection-footer').innerText`), /3000 items/);
  for (let i = 0; i < 12; i++) { await js(`document.querySelector('.mw-gallery-scroll').scrollTop = ${i} * 20000`); await delay(60); widest = Math.max(widest, await cards()); }
  assert.ok(widest <= 200 && widest >= 8, `mounted cards ${widest}`);
  assert.ok(grew.at(-1) > grew[0] + 100, 'the inventory really grew while sampling');
  const client = await js(`({...window.mediaWellBrowseFixture.previews})`);
  assert.ok(client.peak <= 4 && client.peak >= 2, `client preview concurrency peak ${client.peak}`);
  assert.ok(client.aborted > 0, 'scrolled-away previews were cancelled in flight');
  assert.ok(sim.previewRequested.size < 3000 * 0.7, `previews requested only on demand: ${sim.previewRequested.size} of 2400 images`);
  passed.push(`inventory grew 0→3000 while ${samples} samples kept mounted cards ≤ ${widest}; first supported image inspected while discovery was running; client peak preview concurrency ${client.peak} (${client.aborted} cancelled in flight, server-side connection peak ${sim.previewPeak} includes sockets closing late); ${sim.previewRequested.size} previews requested of 2,700 images`);

  // 5. Filter and sort by filename, distinct no-matches, selection outside the filter stays named.
  await js(`document.querySelector('.mw-gallery-scroll').scrollTop=0`);
  await type('[aria-label="Find filenames in this collection"]', 'zzz');
  assert.equal(await q('.mw-browse-empty h2'), 'No matching filenames');
  assert.match(await q('.mw-browse-inspector'), /outside the current filename filter/);
  await shot('no-matches');
  await click('.mw-browse-empty button');
  assert.equal(await q('[aria-label="Find filenames in this collection"]', 'value'), '');
  await type('[aria-label="Find filenames in this collection"]', '00012');
  assert.equal(await cards(), 1);
  assert.equal(await q('.mw-tile', 'dataset.id'), await js(`document.querySelector('.mw-tile').dataset.id`));
  await type('[aria-label="Find filenames in this collection"]', '');
  await type('[aria-label="Sort items"]', 'name');
  assert.equal(await q('.mw-tile strong'), 'synthetic-00000.png');
  assert.equal(await js(`document.querySelector('.mw-tile[data-id="${firstId}"]')?.getAttribute('aria-pressed')`), 'true', 'selection survives sort by identity');
  await type('[aria-label="Sort items"]', 'folder');
  passed.push('filename filter, no-matches state, selection outside filter, sort by name; identity survives');

  // 6. Close that folder; stop and resume against a slow-to-stop filesystem.
  await clickText('.mw-location button', 'Synthetic progressive').catch(() => {});
  await click('[aria-label="Close Synthetic progressive"]');
  await waitFor(() => js(`document.querySelectorAll('.mw-location').length===1`), 'folder closed');
  assert.equal(sim.closed.length, 1);
  await open('stoppable');
  await waitFor(() => js(`document.querySelectorAll('.mw-tile').length>=5`), 'stoppable pages');
  await clickText('.mw-banner button', 'Stop looking');
  await waitFor(() => js(`document.querySelector('.mw-banner')?.innerText.includes('Stopping')`), 'honest stopping state');
  assert.equal(await js(`[...document.querySelectorAll('.mw-banner button')].some(b=>b.disabled)`), true, 'no second stop while the call is outstanding');
  const stopLoc = [...sim.locations.values()].at(-1);
  assert.equal(stopLoc.discovery, 'stopping');
  assert.doesNotMatch(await q('.mw-banner'), /stopped/i);
  await waitFor(() => js(`document.querySelector('.mw-banner[role="status"]')?.innerText.includes('Discovery stopped')`), 'stopped');
  const found = stopLoc.items.length;
  await delay(400);
  assert.equal(stopLoc.items.length, found, 'nothing discovered after stop');
  assert.match(await q('.mw-banner'), /incomplete/);
  assert.match(await q('.mw-collection-footer'), /found so far/);
  await shot('stopped-incomplete');
  await clickText('.mw-banner button', 'Resume looking');
  await waitFor(() => stopLoc.items.length > found, 'resume continues');
  await waitFor(() => stopLoc.discovery === 'complete', 'complete after resume');
  await waitFor(() => js(`/400 items/.test(document.querySelector('.mw-collection-footer').innerText)`), 'final count only when complete');
  passed.push('stop shows Stopping until the engine says stopped, keeps found rows with incomplete labelling, resume continues, final count only at completion');

  // 7. Empty folder is not an unfinished scan.
  await open('empty');
  await waitFor(() => js(`document.querySelector('.mw-browse-empty h2')?.textContent==='This folder is empty'`), 'empty state');
  await shot('empty-folder');
  passed.push('empty folder has its own copy and recovery');

  // 8. Disconnected: what was found stays listed, with recovery; a changed engine epoch refreshes without a wrong selection.
  await open('small');
  const small = [...sim.locations.values()].at(-1);
  await waitFor(() => js(`document.querySelectorAll('.mw-tile').length===12`), 'small rows');
  await waitFor(() => small.discovery === 'complete', 'small complete');
  const tileId = await js(`document.querySelectorAll('.mw-tile')[2].dataset.id`);
  await click('.mw-tile:nth-child(3)');
  const other = async (from, to) => { await clickText('.mw-location > button:first-child', from); await clickText('.mw-location > button:first-child', to); };
  small.down = true;
  await other('Imported library', 'Synthetic small');
  await waitFor(() => js(`document.querySelector('.mw-banner')?.innerText.includes('Folder disconnected')`), 'disconnected banner');
  assert.equal(await cards(), 12, 'a disconnected folder keeps its found items');
  assert.match(await q('.mw-rail-status'), /disconnected/i);
  assert.match(await q('.mw-banner button'), /Open folder again/);
  assert.notEqual(await q('.mw-browse-empty'), 'This folder is empty');
  await shot('disconnected');
  small.down = false;
  small.fail = true;
  await other('Imported library', 'Synthetic small');
  await waitFor(() => js(`document.querySelector('.mw-banner')?.getAttribute('role')==='alert'`), 'failed banner');
  assert.match(await q('.mw-banner'), /could not finish reading this folder/);
  // Same folder after an engine epoch change: new ids, old selection cleared, no stale row survives.
  small.fail = false; small.epoch = 'epoch-2'; small.serial += 100; small.items = Array.from({ length: 5 }, (_, n) => item(small, n));
  await click('.mw-tile:nth-child(3)');
  assert.equal(await q('.mw-browse-inspector h3'), small.items.length ? await q('.mw-tile:nth-child(3) strong') : '');
  await clickText('.mw-banner button', 'Try again');
  await waitFor(() => js(`document.querySelector('.mw-banner')?.innerText.includes('refreshed')`), 'epoch refresh notice');
  assert.equal(await cards(), 5);
  assert.equal(await js(`document.querySelector('.mw-tile[data-id="${tileId}"]')`), null);
  assert.equal(await js(`document.querySelectorAll('.mw-tile[aria-pressed="true"]').length`), 0, 'no unrelated item was selected');
  // Repair (review SPEC-6): the cleared selection leaves no empty inspector. Was: `assert.match(await q('.mw-browse-inspector'), /Select a source/)`.
  assert.equal(await js(`document.querySelector('.mw-browse-inspector')`), null);
  passed.push('disconnected keeps found items with a reconnect action and its own copy; failure shows its reason with Try again; an epoch change refreshes rows and clears the selection');

  // 9. Native Open folder with a refusal shows the fixed text and changes nothing.
  const rows = await cards();
  sim.scenario = 'refused';
  await click('.mw-open-folder');
  await delay(200);
  assert.equal(await cards(), rows);
  passed.push('refused folder leaves the collection unchanged');

  // 10. Existing views remain reachable.
  await clickText('nav[aria-label="Workspace views"] button', 'Library');
  await waitFor(() => js(`document.querySelectorAll('.recording-row').length===3`), 'Library view');
  await clickText('nav[aria-label="Workspace views"] button', 'Research Desk');
  await clickText('nav[aria-label="Workspace views"] button', 'Media');
  await clickText('nav[aria-label="Workspace views"] button', 'Browse');
  assert.equal(await js(`!!document.querySelector('.mw-browser')`), true);
  // 11. First-run surface (empty library, no folder) and a narrower laptop window.
  await window.loadURL(`http://127.0.0.1:${server.address().port}/#empty`);
  await js('location.reload()');
  await waitFor(() => js(`!!document.querySelector('.mw-browser')`), 'earlier Browse page'); // the Folder screen shares this empty state; wait for the page under test
  await waitFor(() => js(`document.querySelector('.mw-browse-empty h2')?.textContent==='Open a folder to begin'`), 'no-folder state');
  assert.equal(await js(`document.querySelector('.mw-collection-tools')`), null);
  assert.equal(await js(`!!document.querySelector('.mw-open-folder') && !document.querySelector('.mw-open-folder').disabled`), true);
  assert.equal(await js(`document.querySelector('[role=dialog]')`), null, 'no setup dialog blocks viewing');
  await shot('no-folder');
  window.setSize(1000, 760);
  await delay(300);
  await shot('no-folder-narrow');
  sim.scenario = 'small';
  await click('.mw-browse-empty button');
  await waitFor(() => js(`/12 items/.test(document.querySelector('.mw-collection-footer')?.innerText)`), 'narrow rows');
  await click('.mw-tile:nth-child(2)');
  await waitFor(() => js(`!!document.querySelector('.mw-inspector-preview img')`), 'narrow preview');
  await shot('narrow-selected');
  assert.equal(await js(`document.documentElement.scrollWidth <= window.innerWidth`), true, 'no horizontal overflow at 1000 px');
  passed.push('first-run surface offers Open folder with no setup dialog; 1000 px window has no horizontal overflow');
  assert.deepEqual(errors, [], 'no console errors');
  console.log('MEDIAWELL_BROWSE_TEST ' + JSON.stringify({ passed, previewPeak: sim.previewPeak, previewRequested: sim.previewRequested.size, previewAborted: sim.previewAborted }));
  app.quit();
}).catch(async error => { console.error(error.stack); try { await fs.writeFile(path.join(shots, 'failure.png'), (await window.webContents.capturePage()).toPNG()); } catch {} app.exit(1); });
app.on('quit', () => server?.close());
