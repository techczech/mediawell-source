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
if (!scratch || !scratch.startsWith(path.join(root, '.build/ticket03/')) || !shots) throw new Error('Isolated project scratch required.');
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

  if (p === '/api/browse/associations') {
    let body='';req.on('data',chunk=>body+=chunk);req.on('end',()=>{const pair=JSON.parse(body);assert.equal(pair.confirmed,true);assert(pair.target.itemId&&pair.text.revision); const text=sim.locations.get(pair.text.locationId).items.find(i=>i.itemId===pair.text.itemId);sim.link={target:pair.target,text:{...pair.text,name:text.name,folder:text.folder,locationName:'Synthetic progressive'},origin:'associated-source-text',confirmedBy:'person',remembered:false,linkedAt:'2026-10-29T00:00:00Z',availability:'available'};send(200,sim.link)});return;
  }
  if (p.endsWith('/association')) return send(200, {association: sim.link??null});
  if (p.endsWith('/associated-text')) return send(200, {association:sim.link,mime:'text/plain',text:'Synthetic note <img src="https://example.invalid/trap"> <script>window.executed=true</script>'});
  const file = p.slice(1) || 'index.html';
  if (!['index.html', 'fixture.js', 'fixture.css'].includes(file)) return send(404, { detail: 'not found' });
  fs.readFile(path.join(scratch, file)).then(data => { res.writeHead(200, { 'Content-Type': file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' }); res.end(data); });
}


let window, server;
app.whenReady().then(async () => {
  app.dock?.hide();
  server = http.createServer(route);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  window = new BrowserWindow({ width: 1440, height: 900, show: false, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } });
  await window.loadURL(`http://127.0.0.1:${server.address().port}`);
  const js = source => window.webContents.executeJavaScript(source);
  const wait = async (source, label) => { const end=Date.now()+10000; while(Date.now()<end) { if(await js(source)) return; await delay(40); } throw Error('Timed out: '+label); };
  const nativeClick = async (selector, modifiers=[]) => {
    const point=await js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing selector');e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
    window.webContents.sendInputEvent({type:'mouseDown',...point,button:'left',clickCount:1,modifiers});
    window.webContents.sendInputEvent({type:'mouseUp',...point,button:'left',clickCount:1,modifiers});
    await delay(100);
  };
  const key = async (keyCode, modifiers=[]) => { window.webContents.sendInputEvent({type:'keyDown',keyCode,modifiers}); window.webContents.sendInputEvent({type:'keyUp',keyCode,modifiers}); await delay(100); };
  const selected = () => js(`document.querySelectorAll('.mw-tile[aria-pressed="true"]').length`);
  const shot = async name => fs.writeFile(path.join(shots,name+'.png'),(await window.webContents.capturePage()).toPNG());
  await wait(`document.querySelectorAll('.mw-tile').length===3`, 'catalogue');
  assert.equal(window.isVisible(),false);
  assert.equal(await js(`!!document.querySelector('.mw-browse-inspector')`),false);
  await nativeClick('.mw-tile[data-id="image"]');
  await wait(`!!document.querySelector('.mw-browse-inspector')`,'single inspector');
  assert.equal(await selected(),1);
  await nativeClick('.mw-tile[data-id="pending"]',['meta']);
  assert.equal(await selected(),2);
  assert.equal(await js(`document.querySelector('.mw-browse-inspector h2').textContent`),'Selected sources');
  await nativeClick('[aria-label="Clear selection"]');
  assert.equal(await selected(),0);
  assert.equal(await js(`!!document.querySelector('.mw-browse-inspector')`),false);
  await nativeClick('.mw-tile[data-id="image"]');
  await nativeClick('.mw-tile[data-id="audio"]',['shift']);
  assert.equal(await selected(),3);
  await nativeClick('.mw-tile[data-id="image"]');
  await key('Enter');
  await wait(`!!document.querySelector('.mw-picture-view')`,'native Enter opens picture');
  await key('Right');
  assert.match(await js(`document.querySelector('.mw-picture-file').textContent`),/pending/);
  await key('Escape');
  await wait(`!!document.querySelector('.mw-grid-scroll') || !!document.querySelector('.mw-tile')`,'native Escape returns gallery');
  // Repeated layout changes preserve the source and inspector state.
  for(let i=0;i<3;i++) { await nativeClick('.mw-tile[data-id="image"]'); await key('Enter'); await key('Escape'); }
  await shot('gallery-1440');
  window.setSize(1000,900); await delay(250); await shot('gallery-1000');
  await nativeClick('.mw-tile[data-id="image"]'); await key('Enter'); await shot('picture-1000');
  await key('Escape');
  // Filter entry uses native text input. A no-match query retains the selected source.
  await nativeClick('[aria-label="Find filenames in this collection"]');
  window.webContents.insertText('no-synthetic-match'); await delay(150);
  assert.match(await js(`document.querySelector('.mw-collection-footer').textContent`),/1 selected.*outside filter/);
  assert.match(await js(`document.querySelector('.mw-browse-empty').textContent`),/No matching filenames/);
  assert.equal(await js(`document.querySelector('.mw-browse-inspector h3').textContent`),'Synthetic artwork photograph');
  await key('Left',['meta','shift']);
  assert.equal(await js(`!!document.querySelector('.mw-browse-empty')`),true,'text chord did not navigate media');

  await nativeClick('[aria-label="Clear filename filter"]');
  sim.scenario='progressive';
  await nativeClick('.mw-open-folder');
  await wait(`document.querySelectorAll('.mw-tile').length>10`,'folder rows');
  await wait(`document.querySelector('.mw-collection-footer').textContent.includes('3000 items')`,'complete synthetic folder');
  // Scroll restoration is checked with the actual browser geometry and a fractional row offset.
  await nativeClick('[aria-label="Find filenames in this collection"]');
  window.webContents.insertText('synthetic'); await delay(150);
  await js(`(()=>{const s=document.querySelector('[aria-label="Sort items"]');s.value='name';s.dispatchEvent(new Event('change',{bubbles:true}))})()`); await delay(150);
  const gridSelector = '.mw-gallery';
  const scroller = await js(`(()=>{const tile=document.querySelector('.mw-tile');let e=tile.parentElement;while(e && e.scrollHeight<=e.clientHeight)e=e.parentElement; e.dataset.testScroll='yes';e.scrollTop=1250;return e.className})()`);
  await delay(150);
  await nativeClick('.mw-tile');
  const beforeTop=await js(`document.querySelector('[data-test-scroll]').scrollTop`);
  await key('Enter'); await key('Escape');
  const afterTop=await js(`(()=>{let e=document.querySelector('.mw-tile').parentElement;while(e&&e.scrollHeight<=e.clientHeight)e=e.parentElement;return e.scrollTop})()`);
  assert(Math.abs(beforeTop-afterTop)<2,`gallery scroll restored: ${beforeTop} vs ${afterTop}`);
  // Keep the original geometry-change sequence above free of another scroll event.
  // A separate round trip covers nonzero offsets after the anchor has settled.
  await js(`document.querySelector('.mw-gallery-scroll').scrollTop += 37`); await delay(150);
  const offsetBefore = await js(`document.querySelector('.mw-gallery-scroll').scrollTop`);
  await key('Enter'); await key('Escape');
  const offsetAfter = await js(`document.querySelector('.mw-gallery-scroll').scrollTop`);
  assert(Math.abs(offsetBefore-offsetAfter)<2,`gallery offset restored: ${offsetBefore} vs ${offsetAfter}`);
  // A real 3,000-item virtual grid retains nonzero context while the adjacent task comes and goes.
  const context = () => js(`({top:document.querySelector('.mw-gallery-scroll').scrollTop,query:document.querySelector('[aria-label="Find filenames in this collection"]').value,sort:document.querySelector('[aria-label="Sort items"]').value,selected:[...document.querySelectorAll('.mw-tile[aria-pressed="true"]')].map(e=>e.dataset.id),inspector:!!document.querySelector('.mw-browse-inspector')})`);
  let saved = await context();
  assert.equal(saved.query, 'synthetic'); assert.equal(saved.sort, 'name');
  assert(saved.top % 220 > 0, 'nonzero row offset');
  assert(saved.top > 0);
  assert(await js(`document.querySelectorAll('.mw-tile').length <= 200`));
  for (const [index, label] of ['Process selected sources…', 'Show captured task', 'Show captured task'].entries()) {
    if (index === 2) {
      await js(`[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='Inspector').click()`); await delay(150);
      saved = await context(); assert.equal(saved.inspector, false);
    }
    await js(`[...document.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(label)}).click()`); await delay(200);
    assert(await js(`!!document.querySelector('.mw-selected-task')`));
    await shot(label === 'Show captured task' ? 'task-reopened-nonzero' : 'task-open-nonzero');
    await js(`[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='Close task').click()`); await delay(200);
    assert.deepEqual(await context(), saved, 'task close restores gallery context');
  }
  await js(`[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='Inspector').click()`); await delay(150);
  window.setSize(1440,900); await delay(200); await shot('folder-gallery-1440');
  window.setSize(1000,900); await delay(200); await shot('folder-gallery-1000');

  // Link dialog uses DOM clicks; native selection/mode input above is separate evidence.
  const textClick=async text=>{await js(`(()=>{const e=[...document.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(text)});if(!e)throw Error('Missing '+${JSON.stringify(text)});e.click()})()`);await delay(100)};
  await textClick('Link accompanying text…');
  await wait(`!!document.querySelector('.mw-link-list button')`,'text candidate');
  await js(`document.querySelector('.mw-link-list button').click()`); await delay(100);
  assert.equal(sim.link,undefined,'choosing text alone must not link');
  await textClick('Link text');
  await wait(`!document.querySelector('.mw-link-dialog')`,'confirmation completed');
  await textClick('Text');
  await wait(`document.querySelector('.mw-browse-inspector').textContent.includes('Synthetic note')`,'linked plain text');
  assert.equal(await js(`!!document.querySelector('.mw-browse-inspector img[src*="example.invalid"]')`),false);
  assert.equal(await js(`window.executed===true`),false);
  assert.match(await js(`document.querySelector('.mw-browse-inspector').textContent`),/Not remembered/);
  console.log('MEDIAWELL_INSPECTOR_TEST '+JSON.stringify({nativeInput:true,hidden:!window.isVisible(),checks:['single select','Command toggle','Shift range','clear','Enter picture','arrow navigation','Escape gallery','repeated mode','filter outside selection','text chord'],screens:shots}));
}).catch(error=>{console.error(error.stack);process.exitCode=1}).finally(async()=>{
  for(const location of sim.locations.values()) clearInterval(location.timer);
  window?.destroy();
  if(server) await new Promise(resolve=>server.close(resolve));
  app.exit(process.exitCode||0);
});
