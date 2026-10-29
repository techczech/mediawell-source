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
const root = path.resolve(__dirname, '../..');
const scratch = process.env.MEDIAWELL_BROWSE_TEST_ROOT;
const shots = process.env.MEDIAWELL_BROWSE_SCREENS;
if (!scratch || !scratch.startsWith(path.join(root, '.build/registration-interface-repairs/')) || !shots) throw new Error('Isolated project scratch required.');
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'profile'));
app.enableSandbox();
const { ArchiveRuntime } = require('../archive-runtime.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// Valid 8×6 synthetic PNG generated with the bundled Pillow; no external image fixture.
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000008000000060802000000716748ac0000001249444154789c63fccf801d30e110a78b04009885010b6c30829b0000000049454e44ae426082', 'hex');
let runtime, server, window, broker, brokerSupport;
const reviews = [];
const passed = [];

app.whenReady().then(async () => {
  app.dock?.hide();
  const BUNDLED = path.join(root, 'desktop/resources/runtime');
  const resources = path.join(scratch, 'r');
  await fs.mkdir(path.join(resources, 'engine/web/dist'), { recursive: true });
  await fs.symlink(BUNDLED, path.join(resources, 'runtime'));
  await fs.cp(path.join(root, 'rag_worker'), path.join(resources, 'engine/rag_worker'), { recursive: true, filter: name => !name.includes('__pycache__') && !name.endsWith('.pyc') });
  await fs.writeFile(path.join(resources, 'engine/web/dist/index.html'), '<!doctype html><title>MediaWell</title>');
  await fs.copyFile(path.join(root, 'desktop/resources/engine/requirements-desktop.txt'), path.join(resources, 'engine/requirements-desktop.txt'));
  const tree = path.join(scratch, 'tree');
  await fs.mkdir(tree, { recursive: true });
  await fs.writeFile(path.join(tree, 'first.png'), PNG);
  await fs.writeFile(path.join(tree, 'duplicate.png'), PNG);
  const original = await fs.stat(path.join(tree, 'first.png'));
  runtime = new ArchiveRuntime({ resources, support: path.join(scratch, 'support'), version: 'browse-real',
    spawnProcess: (executable, args, options) => { const child = require('node:child_process').spawn(executable, /python/.test(executable) ? ['-B', ...args] : args, { ...options, env: { ...options.env, HOME: scratch, TMPDIR: scratch, PYTHONPYCACHEPREFIX: path.join(scratch, 'pycache'), PYTHONDONTWRITEBYTECODE: '1' } }); return child; } });
  await runtime.initialise();
  await runtime.start();
  assert.equal(runtime.state.status, 'ready', JSON.stringify(runtime.state));
  const { createBrowseAuthority, installBrowseIpc } = await import('../mediawell-browse.mjs');
  const authority = createBrowseAuthority({ runtime, dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [tree] }) }, window: null });

  installBrowseIpc({ ipcMain: require('electron').ipcMain, authority, validateMain: event => { assert.equal(event.sender, window.webContents); assert.equal(event.senderFrame, window.webContents.mainFrame); } });
  brokerSupport = await fs.mkdtemp(path.join(root, '.build/r5-'));
  await fs.chmod(brokerSupport, 0o700);
  broker = await (await import('../mediawell-content.mjs')).startContentBroker({ support: brokerSupport, runtime, browse: authority });
  const cli = args => new Promise((resolve, reject) => { const child = require('node:child_process').spawn('node', [path.join(root,'desktop/mediawell-cli.mjs'), 'content', 'browse', ...args], { cwd: root, env: { ...process.env, MEDIAWELL_SUPPORT: brokerSupport, HOME: scratch, TMPDIR: scratch }, stdio: ['ignore','pipe','pipe'] }); let output='', errors=''; child.stdout.on('data', b=>output+=b); child.stderr.on('data', b=>errors+=b); child.on('error',reject); child.on('exit', code=>code===0 ? resolve(JSON.parse(output)) : reject(new Error(errors))); });
  let loseReply = false;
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
        if (url.pathname === '/api/browse/registration/review' && upstream.ok) reviews.push(await upstream.clone().json());
        if (loseReply && url.pathname === '/api/browse/registration/confirm') { loseReply = false; req.socket.destroy(); return; }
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
  window = new BrowserWindow({ width: 1440, height: 900, show: false, webPreferences: { preload: path.join(root, 'desktop/archive-preload.cjs'), sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } });
  const errors = [];
  window.webContents.on('console-message', details => { if (details.level === 'error') errors.push(details.message); });
  await window.loadURL(`http://127.0.0.1:${server.address().port}/#empty`);
  const js = source => window.webContents.executeJavaScript(source);
  const waitFor = async (check, name, ms = 20000) => { const until = Date.now() + ms; while (Date.now() < until) { if (await check()) return; await delay(50); } throw new Error('Timed out waiting for ' + name); };
  const shot = async name => { await delay(300); await fs.writeFile(path.join(shots, name + '.png'), (await window.webContents.capturePage()).toPNG()); };
  const clickText = async (selector, text) => { await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.textContent.includes(${JSON.stringify(text)})).click()`); await delay(80); };

  await waitFor(() => js(`!!document.querySelector('.mw-open-folder')`), 'open control');
  await js(`document.querySelector('.mw-open-folder').click()`);
  await waitFor(() => js(`document.querySelectorAll('.mw-tile').length===2`), 'native preload grant');
  const click = text => clickText('button', text);
  await js(`document.querySelector('.mw-tile').click()`);
  await click('Add selected to library');
  await waitFor(() => js(`document.querySelector('.mw-registration')?.textContent.includes('1 captured')`), 'pinned review');
  assert.deepEqual(await (await runtime.request('/api/recordings')).json(), []);
  await click('Cancel registration');
  await waitFor(() => js(`document.querySelector('.mw-registration').textContent.includes('Registration cancelled')`), 'cancel');
  assert.deepEqual(await (await runtime.request('/api/recordings')).json(), []);
  await click('Close review');
  await click('Add selected to library');
  await waitFor(() => js(`!![...document.querySelectorAll('button')].find(e=>e.textContent==='Confirm add to library')`), 'second review');
  const operation = await js(`document.querySelector('.mw-registration code').textContent`);
  await js(`document.querySelectorAll('.mw-tile')[1].click()`);
  assert.match(await js(`document.querySelector('.mw-registration').textContent`), /1 captured/);
  loseReply = true;
  await click('Confirm add to library');
  await waitFor(() => js(`document.querySelector('.mw-registration')?.textContent.includes('Registration committed')`), 'lost reply receipt');
  const receipt = await (await runtime.request('/api/browse/registration/'+operation)).json();
  assert.deepEqual(await cli(['registration-outcome', operation, '--json']), receipt);
  assert.deepEqual(await cli(['registration-confirm', operation, '--confirmation', reviews[1].confirmation, '--json']), receipt);
  assert.equal(receipt.mapping.length, 1);
  assert.equal(receipt.counts.added, 1);
  assert.equal((await (await runtime.request('/api/recordings')).json()).length, 1);
  await click('Close review');
  await click('Add selected to library');
  await waitFor(() => js(`!![...document.querySelectorAll('button')].find(e=>e.textContent==='Confirm add to library')`), 'duplicate review');
  await click('Confirm add to library');
  await waitFor(() => js(`document.querySelector('.mw-registration')?.textContent.includes('1 duplicate matches')`), 'canonical duplicate');
  assert.deepEqual(await fs.readFile(path.join(tree, 'first.png')), PNG);
  assert.equal((await fs.stat(path.join(tree, 'first.png'))).ino, original.ino);
  assert.deepEqual(await (await runtime.request('/api/browse/registration/'+operation)).json(), receipt);
  // Restart retains the durable receipt and invalidates the old engine's review authority.
  await runtime.stopEngine(); runtime.update('starting', 'engine', 'Restarting synthetic engine.'); await runtime.start();
  assert.equal(runtime.state.status, 'ready');
  assert.deepEqual(await cli(['registration-outcome', operation, '--json']), receipt);
  // Exercise the actual hook and panel through adversarial HTTP response fixtures.
  const repairs = await js(`(async()=>{
    const originalFetch=window.fetch, pause=()=>new Promise(r=>setTimeout(r,40));
    const ref={locationId:'a'.repeat(32),itemId:'b'.repeat(32),revision:'c'.repeat(64)};
    const item={id:ref.itemId,source:'folder',locationId:ref.locationId,revision:ref.revision,name:'pinned.png',availability:'available'};
    let reviewBody, lose=false, malformed=false, unknown=false, confirms=0; const selections=[];
    const result={operationId:'d'.repeat(32),state:'reviewed',jobId:null,mapping:[],counts:{added:0,duplicates:0,repaired:0},failures:[]};
    window.fetch=async(url,options)=>{
      const u=String(url);
      if(u.endsWith('/registration/review')) { selections.push(JSON.parse(options.body).selection); return new Response(JSON.stringify(malformed?{...reviewBody,confirmation:null}:reviewBody)); }
      if(u.endsWith('/registration/confirm')) { confirms++; if(lose)throw Error('lost before admission'); }
      if(unknown && u.includes('/registration/'))throw Error('outcome unavailable');
      if(u.includes('/registration/')) return new Response(JSON.stringify(result));
      return originalFetch(url,options);
    };
    const b=()=>window.registrationBrowse, button=text=>[...document.querySelectorAll('.mw-registration button')].find(e=>e.textContent===text);
    try {
      reviewBody={operationId:result.operationId,confirmation:'e'.repeat(64),expiresAt:Date.now()/1000+300,selection:[ref],ready:1,failures:[]};
      await b().registration.start([item]); await pause();
      await b().registration.run('outcome'); await pause();
      if(!button('Confirm add to library') || !button('Cancel registration'))throw Error('reviewed check stranded authority');
      lose=true; await b().registration.run('confirm'); await pause();
      if(!button('Confirm add to library') || confirms!==1)throw Error('lost-before-admission recovery');
      unknown=true; await b().registration.run('confirm'); await pause();
      if(!button('Confirm add to library').disabled || button('Review captured sources again'))throw Error('unknown operation can be replayed');
      unknown=false; await b().registration.run('outcome'); await pause();
      result.state='cancelled';
      await b().registration.run('cancel'); await pause();
      result.state='admitted'; await b().registration.run('outcome'); await pause();
      if(button('Confirm add to library'))throw Error('admitted operation can confirm again');
      result.state='reviewed'; await b().registration.run('outcome'); await pause();
      for(const view of ['closed','details','text']) {
        b().setInspector(view); await pause(); b().registration.close(); await pause();
        if(!!document.querySelector('.mw-browse-inspector') !== (view!=='closed'))throw Error('prior inspector visibility lost: '+view);
        b().registration.reopen(); await pause();
        if(b().state.inspector!==view || document.querySelector('.mw-browse-inspector'))throw Error('reopen changed inspector: '+view);
      }
      b().setInspector('text'); await pause();
      b().setQuery('png'); b().setSort('name-desc'); await pause();
      const priorScroll=JSON.stringify(b().galleryAt.current);
      const prior=JSON.stringify({selection:b().state.selectedIds,query:b().state.query,sort:b().state.sort,inspector:b().state.inspector,active:b().state.activeId});
      b().registration.close(); await pause();
      if(!document.querySelector('.mw-browse-inspector'))throw Error('inspector was not restored');
      b().registration.reopen(); await pause();
      if(document.querySelector('.mw-browse-inspector') || !document.querySelector('.mw-collection-stage > .mw-registration'))throw Error('panel is not adjacent replacement');
      if(priorScroll!==JSON.stringify(b().galleryAt.current))throw Error('gallery scroll context changed');
      if(prior!==JSON.stringify({selection:b().state.selectedIds,query:b().state.query,sort:b().state.sort,inspector:b().state.inspector,active:b().state.activeId}))throw Error('context changed on close/reopen');
      reviewBody={...reviewBody,expiresAt:Date.now()/1000-1}; await b().registration.start([item]); await pause();
      if(!button('Confirm add to library').disabled || !button('Review captured sources again'))throw Error('expired recovery missing');
      b().select('changed-gallery-selection'); await pause();
      await b().registration.rereview(); await pause();
      if(JSON.stringify(selections.at(-1))!==JSON.stringify([ref]))throw Error('rereview followed gallery');
      malformed=true; await b().registration.start([item]); await pause();
      if(b().registration.review || !document.querySelector('[role=alert]'))throw Error('malformed renderer authority adopted');
      malformed=false; await b().registration.start([item]); await pause();
      const many=Array.from({length:512},(_,i)=>({...item,id:i.toString(16).padStart(32,'0')}));
      reviewBody={...reviewBody,selection:many.map(i=>({locationId:i.locationId,itemId:i.id,revision:i.revision})),ready:512};
      await b().registration.start(many); await pause();
      const list=document.querySelector('.mw-registration ul');
      if(list.children.length!==512 || list.clientHeight>141 || list.scrollHeight<=list.clientHeight)throw Error('captured list is not bounded');
      return {confirms,selectionCount:selections.length,contextRestored:true,rendererRefused:true,boundedList:true};
    } finally {window.fetch=originalFetch;}
  })()`);
  console.log('REPAIR_REGRESSIONS '+JSON.stringify(repairs));
  for(const width of [1000,1440]) {
    window.setSize(width,900); await delay(150);
    const bounds=await js(`(()=>{const p=document.querySelector('.mw-registration'),m=document.querySelector('.mw-collection-main'); return {panel:p.getBoundingClientRect().toJSON(),main:m.getBoundingClientRect().toJSON(),overflow:document.documentElement.scrollWidth>innerWidth};})()`);
    assert.equal(bounds.overflow,false); assert.ok(bounds.panel.left>=bounds.main.right-1); console.log('REPAIR_LAYOUT '+JSON.stringify({width,...bounds})); await shot('action-panel-'+width);
  }
  // A late review reply after project invalidation must be cancelled, never adopted.
  const late = await js(`(async()=>{
    const originalFetch=window.fetch; let resolveReview; const sent=[];
    const fake={ operationId:'d'.repeat(32), confirmation:'e'.repeat(64), expiresAt:Date.now()/1000+300, selection:[{locationId:'a'.repeat(32),itemId:'b'.repeat(32),revision:'c'.repeat(64)}], ready:1, failures:[] };
    window.fetch=async(url,options)=>{
      if(String(url).endsWith('/registration/review')) return new Promise(resolve=>{resolveReview=()=>resolve(new Response(JSON.stringify(fake)))});
      if(String(url).endsWith('/registration/cancel')) { sent.push(JSON.parse(options.body)); return new Response('{}'); }
      return originalFetch(url,options);
    };
    const b=window.registrationBrowse;
    const task=b.registration.start([{id:'b'.repeat(32),source:'folder',locationId:'a'.repeat(32),revision:'c'.repeat(64),name:'late.png',availability:'available'}]);
    b.registration.invalidate();
    resolveReview(); await task; await new Promise(resolve=>setTimeout(resolve,50));
    window.fetch=originalFetch;
    return {sent, adopted:window.registrationBrowse.registration.review};
  })()`);
  assert.equal(late.adopted, null);
  assert.deepEqual(late.sent, [{operationId:'d'.repeat(32), confirmation:'e'.repeat(64)}]);
  await window.loadFile(path.join(root,'docs/design/2026-10-29-mediawell-gallery-inspector/mockup-mediawell-unified-browser.html'));
  await js("select('poster'); openTask();");
  for(const width of [1000,1440]) {window.setSize(width,900); await shot('approved-mockup-'+width);}
  console.log('MEDIAWELL_REGISTRATION_TEST ' + JSON.stringify({ passed: ['real preload/native folder grant', 'review and cancel zero rows', 'fixed scope despite gallery change', 'lost reply resolves same operation', 'canonical duplicate', 'original bytes and inode preserved', 'separate-process CLI authority and duplicate confirm', 'receipt survives engine restart', 'late project reply cancelled without adoption'] }));
  await cleanup(0);
}).catch(async error => { console.error(error.stack); try { await fs.writeFile(path.join(shots, 'real-failure.png'), (await window.webContents.capturePage()).toPNG()); } catch {} await cleanup(1); });
async function cleanup(code) { try { server?.close(); await broker?.close(); await runtime?.close(); } finally { if (brokerSupport) await fs.rm(brokerSupport, { recursive: true, force: true }); app.exit(code); } }
