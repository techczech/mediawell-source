'use strict';
const electron = require('electron');
const { app, BrowserWindow, session, Menu } = electron;
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { promisify } = require('node:util');
const { validateSender, requestHeaders, bootstrapURL } = require('../archive-security.cjs');
const { ArchiveMediaWindows } = require('../archive-media.cjs');
const root = path.resolve(__dirname, '../..');
const state = process.env.MEDIAWELL_SHELL_TEST_ROOT;
if (!state || !state.startsWith(path.join(root, '.build/'))) throw new Error('An isolated project test root is required.');
app.setPath('userData', path.join(state, 'browser'));
app.setPath('sessionData', path.join(state, 'browser'));
app.enableSandbox();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function checkResearch({js,waitFor,passed,requests,readExport,cancelSave}) {
  const assert=require('node:assert/strict');
  await waitFor(()=>js(`!!document.querySelector('[aria-label="Summarise whole source"]')`));
  await js(`document.querySelector('[aria-label="Summarise whole source"]').click()`);
  await waitFor(()=>js(`document.querySelector('.research-card')?.textContent.includes('Synthetic grounded interpretation')`));
  assert.equal(requests.at(-1).operation,'summarise-source');
  assert.deepEqual(requests.at(-1).source_ids,['synthetic-still']);
  assert.equal(await js(`document.querySelector('.research-card').textContent.includes('1 of 1')`),true);
  await js(`document.querySelector('.research-card .citation').click()`);
  await waitFor(()=>js('document.querySelector(".source-panel img")?.naturalWidth === 1'));
  assert.equal(await js('!!document.querySelector(".source-panel video")'),false);
  await js(`document.querySelector('[aria-label="Select Synthetic still for summary"]').click()`);
  await js(`document.querySelector('[aria-label="Summarise selected sources"]').click()`);
  await waitFor(()=>requests.length===2);
  await waitFor(()=>js(`document.querySelector('.research-card')?.textContent.includes('Synthetic grounded interpretation') && !document.querySelector('[aria-label="Summarise selected sources"]').disabled`));
  assert.equal(requests.at(-1).operation,'summarise-selected');
  await js(`(()=>{const i=document.querySelector('[aria-label="Search question"]');const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;setter.call(i,'What is shown?');i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await waitFor(()=>js(`!document.querySelector('.answer-button').disabled`));
  await js(`document.querySelector('.answer-button').click()`);
  await waitFor(()=>requests.length===3);
  await waitFor(()=>js(`document.querySelector('.research-card')?.textContent.includes('Synthetic grounded interpretation') && !document.querySelector('.answer-button').disabled`));
  assert.equal(requests.at(-1).operation,'ask');
  assert.equal(requests.at(-1).question,'What is shown?');
  await js(`Array.from(document.querySelectorAll('.research-card button')).find(b=>b.textContent==='Save research as Markdown').click()`);
  await waitFor(()=>js(`document.querySelector('.research-card').textContent.includes('Research saved as Markdown.')`));
  assert.equal(await readExport(),'# Synthetic research export\n');
  cancelSave();
  await js(`Array.from(document.querySelectorAll('.research-card button')).find(b=>b.textContent==='Save research as Markdown').click()`);
  await waitFor(()=>js(`document.querySelector('.research-card').textContent.includes('Save cancelled.')`));
  await js(`document.querySelector('.query-box button[type="submit"]').click()`);
  await waitFor(()=>requests.length===4);
  assert.equal(requests.at(-1).operation,'search');
  assert.equal(requests.at(-1).agent,'human');
  const rejected=await js(`window.archiveDesktop.saveResearch('../keys').then(()=>false,()=>true)`);
  assert.equal(rejected,true);
  passed.push('visible whole-source, selected-source and ranked-answer actions use typed research, coverage and image citations; native Markdown save and cancellation use real IPC and reject forged identifiers');
}

async function waitFor(check) {
  for (let i = 0; i < 100; i++) { if (await check()) return; await delay(50); }
  throw new Error('The hidden shell did not reach the expected state.');
}
let window, server, shared, media, demoWindow;
let failure;
const passed = [];
// The fixture owns shutdown and publishes its verdict after releasing its resources.
app.on('window-all-closed', () => {});
const runCli = promisify(execFile);
const cliSettings = (args, agent = 'hidden-test') => runCli(process.execPath,
  [path.join(root, 'desktop/mediawell-cli.mjs'), 'settings', ...args, '--json', '--agent', agent],
  { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', MEDIAWELL_SUPPORT: path.join(state, 's') }, timeout: 15_000 });
app.whenReady().then(async () => {
  app.dock?.hide();
  let statusReads = 0;
  let mixedLibrary = false;
  let saveDialogs = 0, openDialogs = 0;
  let cancelResearchSave=false;
  const still = {id:"synthetic-still",recording_id:"synthetic-still",title:"Synthetic still",media_kind:"image",duration:null,start:null,end:null,width:1,height:1,mime_type:"image/png",has_audio:false,has_video:false,source_available:true,status:"pending",passages:0,text:"",transcript_source:null,media_url:"/api/media/synthetic-still",image_url:"/api/images/synthetic-still",frame_url:"/api/images/synthetic-still"};
  const researchRequests=[]; let researchResult=null;
  const fixture = { version: app.getVersion(), models: ['embedding', 'transcription', 'generation'].map(id => ({ id, name: id, purpose: id, status: 'ready', size_bytes: 1 })), settings: { inference_mode: 'local', remote_url: '', remote_token_set: false, remote_consent: false }, job: { state: 'idle', completed: 0, queued: 0 }, history: [] };
  server = http.createServer(async (req, res) => {
    try {
      if (req.url.startsWith('/api/')) {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/research/search') {
          let raw='';for await(const chunk of req)raw+=chunk;
          researchRequests.push({operation:'search',...JSON.parse(raw)});
          return res.end(JSON.stringify({hits:[],seconds:.01,coverage:{searchable:1,omitted:0,pending:0,failed:0,ineligible:0}}));
        }
        if (req.url === '/api/research/results') return res.end(JSON.stringify([]));
        if (req.url === '/api/research/operations') {
          let raw='';for await(const chunk of req)raw+=chunk;
          const input=JSON.parse(raw);researchRequests.push(input);
          researchResult={id:'research-synthetic',state:'complete',request:input,created:1,updated:1,message:'All declared eligible evidence was judged.',
            claims:[{text:'Synthetic grounded interpretation',evidence_ids:['ev-synthetic'],confidence:'medium',uncertainty:'Fixture only.'}],
            evidence:[{id:'ev-synthetic',source_id:still.id,passage_id:still.id,title:still.title,media_kind:'image',start:null,end:null}],judgements:[],
            coverage:{eligible_chunks:1,judged_chunks:1,indexed:1,pending:0,failed:0,missing:0,unsupported:0,omissions:[],limitation:'Declared synthetic coverage.'},
            provenance:{prompt_version:'synthetic/1',inference:{provider:'local',model:{repo:'synthetic-model',revision:'fixture-revision'}}}};
          res.statusCode=202;return res.end(JSON.stringify({...researchResult,state:'running',claims:[],evidence:[]}));
        }
        if (req.url === '/api/research/results/research-synthetic/progress') return res.end(JSON.stringify({id:researchResult.id,state:'complete',coverage:researchResult.coverage,message:researchResult.message,updated:1}));
        if (req.url === '/api/research/results/research-synthetic') return res.end(JSON.stringify(researchResult));
        if (req.url === '/api/research/results/research-synthetic/evidence/ev-synthetic') return res.end(JSON.stringify({current:true,passage:still,evidence:researchResult.evidence[0]}));
        if (req.url === '/api/desktop/state') return res.end(JSON.stringify(fixture));
        if (req.url === '/api/status') { statusReads++; return res.end(JSON.stringify({ recordings: 0, indexed: 0, progress: { state: 'idle' } })); }
        if (req.url === '/api/recordings') return res.end(JSON.stringify(mixedLibrary ? [still] : []));
        if (req.url === '/api/recordings/synthetic-still/passages') return res.end('[]');
        if (req.url === '/api/recordings/synthetic-still/source') {
          assert.equal(req.headers.authorization,'Bearer synthetic-engine-token');
          return res.end(JSON.stringify(still));
        }
        if (req.url === '/api/images/synthetic-still') {
          assert.equal(req.headers.authorization,'Bearer synthetic-engine-token');
          res.setHeader('Content-Type','image/png');
          return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64'));
        }
        res.statusCode = 404; return res.end('{}');
      }
      if (req.url.startsWith('/browser-fixture')) {
        const filename = req.url.split('?')[0].slice(1);
        if (!['browser-fixture.html', 'browser-fixture.css', 'browser-fixture.js'].includes(filename)) throw new Error();
        res.setHeader('Content-Type', filename.endsWith('.js') ? 'text/javascript' : filename.endsWith('.css') ? 'text/css' : 'text/html');
        return res.end(await fs.readFile(path.join(state, filename)));
      }
      const pathname = req.url.split('?')[0];
      const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
      const filename = path.resolve(root, 'web/dist', relative);
      if (!filename.startsWith(path.join(root, 'web/dist/'))) throw new Error();
      res.setHeader('Content-Type', filename.endsWith('.js') ? 'text/javascript' : filename.endsWith('.css') ? 'text/css' : 'text/html');
      res.end(await fs.readFile(filename));
    } catch { res.statusCode = 404; res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browserSession = session.fromPartition('mediawell-hidden-shell');
  const trusted = new Set();
  browserSession.webRequest.onBeforeSendHeaders((details, cb) => cb({ requestHeaders: requestHeaders(details, origin, 'synthetic-engine-token', trusted) }));
  window = new BrowserWindow({ show: false, width: 1440, height: 960, webPreferences: { preload: path.join(root, 'desktop/archive-preload.cjs'), session: browserSession, additionalArguments: ['--mediawell-app-version=0.2.0'], sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } });
  trusted.add(window.webContents.id);
  const runtime = Object.assign(new EventEmitter(), { state: { status: 'ready' }, origin, request: async (route, options) => route.endsWith('/markdown') ? new Response(JSON.stringify({markdown:'# Synthetic research export\n'})) : ({ ok: true, json: async () => options?.body?.generation_route === 'ollama' ? ({ ok: true, detail: 'Generation: Ollama synthetic:latest (text only)', roles: { generation: { ok: true, provider: 'ollama', model: 'synthetic:latest', digest: 'a'.repeat(64), capabilities: ['generation'] } } }) : ({ ok: true, detail: 'Synthetic compatible worker.' }) }) });
  const { installMediaWellShell } = await import('../mediawell-shell.mjs');
  // A content folder other users could traverse makes the optional CLI endpoint refuse;
  // the app itself must still start, with that unavailability reported in shell state.
  await fs.mkdir(path.join(state, 's', 'cli'), { recursive: true, mode: 0o700 }); await fs.chmod(path.join(state, 's', 'cli'), 0o755);
  const cipher = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text).map(b => b ^ 91), decryptString: bytes => Buffer.from(bytes).map(b => b ^ 91).toString() };
  shared = await installMediaWellShell({ electron: { ...electron, safeStorage: cipher, dialog: { showSaveDialog: async (...args) => { if(args.at(-1).filters?.[0]?.extensions.includes('md'))return {canceled:cancelResearchSave,filePath:path.join(state,'research-capture.md')}; saveDialogs++; return { canceled: false, filePath: path.join(state, 'settings-export.json') }; }, showOpenDialog: async () => { openDialogs++; return { canceled: false, filePaths: [path.join(state, 'settings-import.json')] }; } } }, mainWindow: window, runtime, support: path.join(state, 's'), hidden: true, validateMain: event => validateSender(event, window.webContents, bootstrapURL(path.join(root, 'desktop/archive-bootstrap.html')), origin) });
  assert.equal(shared.contentAccess().available, false);
  assert.match(shared.snapshot().contentAccess.detail, /^Headless content access is unavailable: MultiWell content access folder is not owner-only/);
  assert.deepEqual(await fs.readdir(path.join(state, 's', 'cli')), []);
  passed.push('unsafe optional content endpoint is refused without aborting the shell; shell state reports it unavailable');
  await window.loadURL(origin);
  const js = source => window.webContents.executeJavaScript(source).catch(error => { throw new Error(error.message + ' Source: ' + source); });
  const key = async (code, key, modifiers = {}) => {
    await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ code, key, bubbles: true, ...modifiers })}))`);
    await delay(150);
  };
  // Browse is now the opening view; these retained journeys start from the Library view.
  // The Folder screen opens first; the earlier Browse page is reached by its command, then Library from its rail.
  const toLibrary = async () => { await waitFor(() => { window.webContents.send('mediawell:command', 'view-browse'); return js(`!!document.querySelector('nav[aria-label="Workspace views"] button:nth-child(2)')`); }); await js(`document.querySelector('nav[aria-label="Workspace views"] button:nth-child(2)').click()`); };
  await toLibrary();
  await waitFor(() => js(`!!document.querySelector('[aria-label="Search question"]')`));
  await js(`document.querySelector('[aria-label="Search question"]').focus()`);
  await key('Slash', '/', { metaKey: true });
  await waitFor(() => js(`document.querySelector('[role="dialog"]')?.textContent.includes("Keyboard shortcuts")`));
  assert.equal(await js('typeof require'), 'undefined');
  assert.equal(window.isVisible(), false);
  passed.push('cheat sheet opens from a focused text field');
  await key('Escape', 'Escape');
  await key('KeyP', 'P', { metaKey: true, shiftKey: true });
  await waitFor(() => js(`!!document.querySelector('[aria-label="Find a command"]')`));
  await js(`(() => { const input=document.querySelector('[aria-label="Find a command"]'); const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;set.call(input,'Refresh archive coverage');input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await delay(100);
  await key('Comma', '<', { metaKey: true, shiftKey: true });
  await waitFor(() => js(`!!document.querySelector('[aria-label="New shortcut for Refresh archive coverage"]')`));
  await key('KeyR', 'r', { metaKey: true, altKey: true });
  await waitFor(() => shared.store.view().keys.refresh === '⌘⌥R');
  await key('Escape', 'Escape');
  await js(`document.querySelector('[aria-label="Search question"]').focus()`);
  const before = statusReads;
  await key('KeyR', 'r', { metaKey: true, altKey: true });
  await waitFor(() => statusReads > before);
  const allItems = Menu.getApplicationMenu().items.flatMap(menu => menu.submenu?.items || []);
  assert.equal(allItems.find(item => item.label === 'Refresh archive coverage').accelerator, 'Cmd+Alt+R');
  passed.push('palette rebinding changes actual keyboard dispatch and native menu');
  await key('Comma', ',', { metaKey: true });
  await waitFor(() => shared.host.settingsWindow());
  let settings = shared.host.settingsWindow();
  await waitFor(() => settings.webContents.executeJavaScript('!!window.bridleSettings && !!document.querySelector(".bsw-root")'));
  assert.equal(settings.isVisible(), false);
  assert.equal(settings.webContents.getBackgroundThrottling(), false);
  assert.deepEqual(await settings.webContents.executeJavaScript('Object.keys(window.archiveDesktop)'), ['modelShelf']);
  assert.deepEqual(await settings.webContents.executeJavaScript('Object.keys(window.archiveDesktop.modelShelf).sort()'),
    ['addKey', 'list', 'removeKey']);
  const result = await settings.webContents.executeJavaScript('window.bridleSettings.set("dark",true)');
  assert.equal(result.ok, true);
  await waitFor(() => js('document.documentElement.dataset.theme === "dark"'));
  shared.host.openSettingsWindow('appearance');
  assert.equal(shared.host.settingsWindow(), settings);
  await settings.webContents.executeJavaScript(`window.bridleSettings.onChanged(view => {
    if (view.state.settings.dimensions === 512) window.receivedCliDimensions = true;
  }); true`);
  const cli = await cliSettings(['set', 'dimensions', '512']);
  assert.equal(JSON.parse(cli.stdout).changed, true, 'The CLI saved a new value.');
  await waitFor(() => settings.webContents.executeJavaScript('window.receivedCliDimensions === true'));
  await waitFor(() => js('window.archiveDesktop.shellState().then(v=>v.settings.dimensions===512)'));
  passed.push('own-window Settings stays singleton and receives the live CLI change through its subscription');
  assert.equal((await settings.webContents.executeJavaScript('window.bridleSettings.view()')).appInfo.version, app.getVersion());
  assert.equal((await settings.webContents.executeJavaScript('window.bridleSettings.set("remote_url","https://synthetic.example")')).ok, true);
  assert.equal((await settings.webContents.executeJavaScript('window.bridleSettings.setSecret("remote_token","synthetic-ui-secret")')).ok, true);
  const publicView = JSON.stringify(await settings.webContents.executeJavaScript('window.bridleSettings.view()'));
  assert(!publicView.includes('synthetic-ui-secret'));
  assert(!JSON.stringify(await js('window.archiveDesktop.shellState()')).includes('synthetic-ui-secret'));
  assert.equal((await js('window.archiveDesktop.shellState()')).contentAccess.available, false);
  assert.equal((await settings.webContents.executeJavaScript('window.bridleSettings.exportSettings()')).ok, true);
  const exported = await fs.readFile(path.join(state, 'settings-export.json'), 'utf8');
  assert(!exported.includes('synthetic-ui-secret'));
  const imported = JSON.parse(exported); imported.settings.dimensions = 256;
  await fs.writeFile(path.join(state, 'settings-import.json'), JSON.stringify(imported));
  const pick = await settings.webContents.executeJavaScript('window.bridleSettings.importPick()');
  assert(pick.preview.changes.some(change => change.key === 'dimensions'));
  const applied = await settings.webContents.executeJavaScript(`window.bridleSettings.importApply(${JSON.stringify(pick.preview)},${JSON.stringify(pick.fileName)})`);
  assert.equal(applied.ok, true);
  assert.equal(shared.store.view().settings.dimensions, 256);
  assert.equal((await settings.webContents.executeJavaScript(`window.bridleSettings.undoBatch(${JSON.stringify(applied.batch)})`)).ok, true);
  assert.equal(shared.store.view().settings.dimensions, 512);
  passed.push('Settings import previews, applies and undoes through IPC; secret projections and export stay redacted');
  // Real native Settings and CLI share role values; probe metadata pins identity
  // without processing content or exposing encrypted credentials to any window.
  shared.host.openSettingsWindow('inference');
  await waitFor(() => settings.webContents.executeJavaScript('document.body.textContent.includes("Search embeddings destination")'));
  for (const [key,value] of Object.entries({ transcription_route:'local',embedding_route:'worker',generation_route:'ollama',ollama_url:'http://127.0.0.1:11434',ollama_model:'synthetic:latest' })) {
    assert.equal((await settings.webContents.executeJavaScript(`window.bridleSettings.set(${JSON.stringify(key)},${JSON.stringify(value)})`)).ok,true,key);
  }
  assert.equal((await settings.webContents.executeJavaScript('window.bridleSettings.setSecret("ollama_token","synthetic-ollama-ui-secret")')).ok,true);
  const probe = await settings.webContents.executeJavaScript('window.mediawellConnection.test()');
  assert.equal(probe.ok,true);
  assert.equal(shared.store.view().settings.ollama_digest,'a'.repeat(64));
  const brokerRead = async () => (await fetch(shared.broker.origin+'/settings',{headers:{Authorization:'Bearer '+shared.broker.token}})).json();
  assert.equal((await brokerRead()).ollama_token,'synthetic-ollama-ui-secret');
  assert.equal((await settings.webContents.executeJavaScript('window.bridleSettings.set("generation_consent",true)')).ok,true);
  assert.equal((await settings.webContents.executeJavaScript('window.bridleSettings.set("ollama_model","other:latest")')).ok,false);
  await cliSettings(['set', 'embedding_route', 'local'], 'hidden-role-test');
  await waitFor(()=>settings.webContents.executeJavaScript('window.bridleSettings.view().then(v=>v.state.settings.embedding_route==="local")'));
  assert(!JSON.stringify(await settings.webContents.executeJavaScript('window.bridleSettings.view()')).includes('synthetic-ollama-ui-secret'));
  assert(!JSON.stringify(await js('window.archiveDesktop.shellState()')).includes('synthetic-ollama-ui-secret'));
  await settings.webContents.executeJavaScript('window.bridleSettings.exportSettings()');
  assert(!(await fs.readFile(path.join(state,'settings-export.json'),'utf8')).includes('synthetic-ollama-ui-secret'));
  const forged=JSON.parse(await fs.readFile(path.join(state,'settings-export.json'),'utf8'));
  Object.assign(forged.settings,{generation_route:'worker',ollama_url:'https://other.example',generation_consent:true,ollama_token:'injected-secret'});
  const rolePreview=shared.store.previewImport(forged);
  assert(!rolePreview.changes.some(row=>['generation_route','ollama_url','generation_consent','ollama_token'].includes(row.key)));
  assert.equal((await settings.webContents.executeJavaScript('window.bridleSettings.set("generation_consent",false)')).ok,true);
  assert.equal((await settings.webContents.executeJavaScript('window.bridleSettings.set("ollama_model","other:latest")')).ok,true);
  assert.equal((await brokerRead()).ollama_token,'');
  await shared.store.resetSection('inference');
  passed.push('native role Settings, CLI and metadata pinning share one store; consent, imports and secret projections preserve destination authority');


  const sj = source => settings.webContents.executeJavaScript(source).catch(error => { throw new Error(error.message + ' Source: ' + source); });
  assert.deepEqual(Menu.getApplicationMenu().items.map(item=>item.label), ['MultiWell','Edit','View','Search','Sources','Models','Window','Help']);
  // The optional shared update entry point is not connected in a developer preview.
  shared.host.openSettingsWindow('about');
  await waitFor(()=>sj('document.querySelector(".bsw-pane")?.textContent.includes("Copy version")'));
  assert.equal(await sj('document.body.textContent.includes("Check for updates")'), false);
  assert.equal((await sj('window.bridleSettings.view()')).appInfo.canCheckForUpdates, false);
  passed.push('native menu order is correct and developer Settings offers no update check');
  shared.host.openSettingsWindow('shortcuts');
  await waitFor(()=>sj(`!!document.querySelector('[data-command="settings"] .bsw-kbd')`));
  const nativeSettingsKey = async (code, modifiers = {}) => {
    const flags = { metaKey: true, ...modifiers };
    const keyCode = { Comma: ',', Slash: '/', ArrowUp: 'Up', Escape: 'Escape', Backspace: 'Backspace' }[code] || code.replace(/^Key/, '').toLowerCase();
    const nativeModifiers = Object.entries({ metaKey: 'meta', ctrlKey: 'control', altKey: 'alt', shiftKey: 'shift' }).filter(([key]) => flags[key]).map(([, value]) => value);
    settings.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers: nativeModifiers });
    settings.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers: nativeModifiers });
    await delay(80);
  };
  const startRecording = async id => {
    await sj(`document.querySelector('[data-command="${id}"] .bsw-kbd').click()`);
    await waitFor(()=>sj(`document.activeElement?.matches('[data-command="${id}"] .bsw-rec')`));
  };
  const record = async (id, code, modifiers = {}) => {
    await startRecording(id);
    await nativeSettingsKey(code, modifiers);
  };
  const conflictButton = (id, name) => `Array.from(document.querySelectorAll('[data-command="${id}"] button')).find(b=>b.textContent.trim()===${JSON.stringify(name)})`;
  for (const id of ['settings','cheat']) {
    const beforeConflict = JSON.stringify(shared.store.view());
    await record(id, 'KeyR', {altKey:true});
    assert.equal(await sj(`${conflictButton(id,'Swap')}.disabled`), true);
    assert.equal(await sj(`${conflictButton(id,'Replace')}.disabled`), false);
    assert.equal(await sj(`document.querySelector('[data-command="${id}"] [role="alert"]').textContent.includes('Swap unavailable')`), true);
    await sj(`${conflictButton(id,'Swap')}.click()`);
    assert.equal(JSON.stringify(shared.store.view()), beforeConflict, 'Disabled Swap has no persisted effect');
    await sj(`${conflictButton(id,'Replace')}.click()`);
    await waitFor(()=>shared.store.view().keys[id]==='⌘⌥R' && !shared.store.view().keys.refresh);
    await shared.store.rebind(id, id==='settings'?'⌘,':'⌘/');
    await shared.store.rebind('refresh','⌘⌥R');
    await waitFor(()=>sj(`document.querySelector('[data-command="${id}"] .bsw-kbd')?.textContent.includes(${JSON.stringify(id==='settings'?',':'/')})`));
  }
  passed.push('real Settings recorder disables reserved Swap and persists valid Replace for Settings and cheat sheet');
  await record('settings','KeyG',{altKey:true});
  await waitFor(()=>shared.store.view().keys.settings==='⌘⌥G');
  await record('settings','KeyR',{altKey:true});
  assert.equal(await sj(`${conflictButton('settings','Swap')}.disabled`), false);
  await sj(`${conflictButton('settings','Swap')}.click()`);
  await waitFor(()=>shared.store.view().keys.settings==='⌘⌥R' && shared.store.view().keys.refresh==='⌘⌥G');
  const swapChanges=shared.store.view().changes.slice(0,2);
  assert(swapChanges[0].batch && swapChanges[0].batch===swapChanges[1].batch);
  await shared.store.rebind('refresh','⌘⌥G');
  for (const [id, chord] of [['settings','⌘⌥S'],['cheat','⌘⌥H'],['palette','⌘⌥P']]) {
    await cliSettings(['rebind', id, chord]);
    await waitFor(()=>shared.store.view().keys[id]===chord);
    await waitFor(()=>sj(`window.bridleSettings.view().then(v=>v.state.keys[${JSON.stringify(id)}]===${JSON.stringify(chord)})`));
  }
  const assertPersistedKeys = async () => {
    const { openMediaWellSettings } = await import('../mediawell-settings.mjs');
    const reader = await openMediaWellSettings({ support: path.join(state, 's'), version: 'test', watch: false });
    try { assert.deepEqual(reader.view().keys, shared.store.view().keys); } finally { await reader.close(); }
  };
  let settingsOpens = 0;
  const openSettings = shared.host.openSettingsWindow;
  shared.host.openSettingsWindow = (...args) => { settingsOpens++; return openSettings(...args); };
  const assertSettingsDispatch = async (code, expected) => {
    const before = settingsOpens;
    await nativeSettingsKey(code, { altKey: code !== 'Comma' });
    assert.equal(settingsOpens - before, expected, 'Native Settings dispatch for ' + code);
    assert.equal(shared.host.settingsWindow(), settings);
  };
  await assertSettingsDispatch('KeyS', 1);
  await assertSettingsDispatch('Comma', 0);
  // The native positive control must persist before trying the occupied Settings chord.
  await record('refresh', 'KeyJ', { altKey: true });
  await waitFor(() => shared.store.view().keys.refresh === '⌘⌥J');
  await assertPersistedKeys();
  passed.push('native recorder positive control persists Command-Option-J');
  const opensBeforeConflict = settingsOpens;
  await record('refresh', 'KeyS', { altKey: true });
  assert.equal(settingsOpens, opensBeforeConflict, 'Recording must not dispatch Settings');
  assert.equal(await sj(`!!${conflictButton('refresh', 'Swap')}`), true, 'Native occupied Settings shortcut must reach recorder conflict controls');
  assert.equal(await sj(`${conflictButton('refresh', 'Swap')}.disabled`), false);
  await sj(`${conflictButton('refresh', 'Swap')}.click()`);
  await waitFor(() => shared.store.view().keys.refresh === '⌘⌥S' && shared.store.view().keys.settings === '⌘⌥J');
  await assertPersistedKeys();
  await record('refresh', 'KeyJ', { altKey: true });
  assert.equal(await sj(`${conflictButton('refresh', 'Replace')}.disabled`), false);
  await sj(`${conflictButton('refresh', 'Replace')}.click()`);
  await waitFor(() => shared.store.view().keys.refresh === '⌘⌥J' && shared.store.view().keys.settings === '');
  await assertPersistedKeys();
  await assertSettingsDispatch('KeyJ', 0);
  await assertSettingsDispatch('Comma', 0);
  passed.push('native occupied Settings shortcut reaches real Swap and Replace and persists both operations');
  await shared.store.rebind('settings', '⌘⌥S');
  await startRecording('refresh');
  await nativeSettingsKey('Escape', { metaKey: false });
  await waitFor(() => sj('!document.querySelector(".bsw-rec")'));
  await assertSettingsDispatch('KeyS', 1);
  await record('refresh', 'KeyJ', { altKey: true }); // Same chord ends recording without writing.
  await waitFor(() => sj('!document.querySelector(".bsw-rec")'));
  await assertSettingsDispatch('KeyS', 1);
  await startRecording('refresh');
  await sj(`${conflictButton('refresh', 'Cancel')}.click()`);
  await waitFor(() => sj('!document.querySelector(".bsw-rec")'));
  await assertSettingsDispatch('KeyS', 1);
  await shared.store.rebind('settings', '⌘,');
  await assertSettingsDispatch('KeyS', 0);
  await assertSettingsDispatch('Comma', 1);
  await shared.store.rebind('settings', '⌘⌥S');
  await startRecording('refresh');
  await shared.store.rebind('settings', '⌘⌥T');
  await waitFor(() => sj(`document.querySelector('[data-command="settings"] .bsw-kbd')?.textContent.includes('T')`));
  await nativeSettingsKey('KeyT', { altKey: true });
  assert.equal(await sj(`!!${conflictButton('refresh', 'Swap')}`), true, 'Changed binding is captured during recording');
  await sj(`${conflictButton('refresh', 'Cancel')}.click()`);
  await assertSettingsDispatch('KeyS', 0);
  await assertSettingsDispatch('KeyT', 1);
  await shared.store.rebind('settings', '⌘⌥S');
  passed.push('native Settings dispatch resumes after Escape, completion and Cancel; defaults and live binding changes stay effective');
  await js('window.recordedShellCommands=[]; void window.archiveDesktop.onCommand(id=>window.recordedShellCommands.push(id))');
  await shared.store.rebind('export-settings', '⌘⌥E');
  await shared.store.rebind('import-settings', '⌘⌥I');
  const dialogsBeforeRecording = [saveDialogs, openDialogs];
  for (const code of ['KeyH', 'KeyP', 'KeyE', 'KeyI']) {
    await record('refresh', code, { altKey: true });
    assert.equal(await sj(`!!${conflictButton('refresh', 'Replace')}`), true, 'Occupied native chord reaches recorder: ' + code);
    await sj(`${conflictButton('refresh', 'Cancel')}.click()`);
  }
  assert.deepEqual([saveDialogs, openDialogs], dialogsBeforeRecording);
  assert.deepEqual(await js('window.recordedShellCommands'), []);
  await nativeSettingsKey('KeyH', { altKey: true });
  await nativeSettingsKey('KeyP', { altKey: true });
  assert.deepEqual(await js('window.recordedShellCommands'), ['cheat', 'palette']);
  await nativeSettingsKey('KeyE', { altKey: true });
  await waitFor(() => saveDialogs === dialogsBeforeRecording[0] + 1);
  await nativeSettingsKey('KeyI', { altKey: true });
  await waitFor(() => openDialogs === dialogsBeforeRecording[1] + 1);
  await shared.store.rebind('export-settings', '');
  await shared.store.rebind('import-settings', '');
  shared.host.openSettingsWindow('shortcuts');
  await waitFor(() => sj('!!document.querySelector("[data-command=refresh] .bsw-kbd")'));
  passed.push('native cheat, palette and import/export chords are consumed by recording and dispatch normally afterwards');
  // The new channel retains the shared host's window, top-frame and URL checks.
  const settingsKeyListener = electron.ipcMain.listeners('mediawell:settings-key')[0];
  const opensBeforeRejected = settingsOpens;
  for (const [sender, senderFrame, args] of [
    [window.webContents, window.webContents.mainFrame, ['⌘⌥S']],
    [settings.webContents, { parent: settings.webContents.mainFrame, url: settings.webContents.getURL() }, ['⌘⌥S']],
    [settings.webContents, { parent: null, url: settings.webContents.getURL() }, ['⌘⌥S']],
    [settings.webContents, settings.webContents.mainFrame, ['⌘⌥S', 'extra']],
    [settings.webContents, settings.webContents.mainFrame, [null]],
    [settings.webContents, settings.webContents.mainFrame, ['x'.repeat(21)]],
  ]) {
    const event = { sender, senderFrame };
    settingsKeyListener(event, ...args);
    assert.equal(event.returnValue, false);
  }
  assert.equal(settingsOpens, opensBeforeRejected);
  passed.push('Settings keyboard channel rejects other senders, subframes, forged frames and malformed payloads');
  await waitFor(()=>js('window.archiveDesktop.shellState().then(v=>v.keys.palette==="⌘⌥P")'));
  for (const chord of ['⌘,','⌘/','⌘⇧P','⌃⌥⇧⌘R','⌃↑']) {
    const result=cliSettings('rebind','refresh',chord);
    assert.notEqual(result.status,0,'CLI must refuse '+chord);
  }
  const savedKeys=JSON.stringify(shared.store.view().keys);
  for (const [code,modifiers] of [['KeyR',{ctrlKey:true,altKey:true,shiftKey:true}],['ArrowUp',{metaKey:false,ctrlKey:true}],['Comma',{}]]) {
    await record('refresh',code,modifiers);
    assert.equal(await sj(`!!document.querySelector('[data-command="refresh"] [role="alert"]')`),true);
    assert.equal(JSON.stringify(shared.store.view().keys),savedKeys);
    await sj(`${conflictButton('refresh','Cancel')}.click()`);
  }
  const effectiveItems=()=>Menu.getApplicationMenu().items.flatMap(m=>m.submenu?.items||[]);
  await waitFor(()=>effectiveItems().find(m=>m.label==='Settings…')?.accelerator==='Cmd+Alt+S');
  assert.equal(effectiveItems().find(m=>m.label==='Keyboard cheat sheet').accelerator,'Cmd+Alt+H');
  assert.equal(effectiveItems().find(m=>m.label==='Open command palette').accelerator,'Cmd+Alt+P');
  await js(`document.querySelector('[aria-label="Search question"]').focus()`);
  await key('KeyP','p',{metaKey:true,altKey:true});
  await waitFor(()=>js(`!!document.querySelector('[aria-label="Find a command"]')`));
  assert.equal(await js(`document.querySelector('[aria-label="Rebind Settings…"]').textContent`),'⌘⌥S');
  await key('Escape','Escape');
  await key('KeyH','h',{metaKey:true,altKey:true});
  await waitFor(()=>js(`document.querySelector('[role="dialog"]')?.textContent.includes("Keyboard shortcuts")`));
  assert.equal(await js(`document.querySelector('[aria-label="Rebind Open command palette"]').textContent`),'⌘⌥P');
  await key('Escape','Escape');
  await startRecording('refresh');
  settings.destroy();
  assert.equal(shared.host.settingsWindow(),null);
  await key('KeyS','s',{metaKey:true,altKey:true});
  await waitFor(()=>shared.host.settingsWindow());
  settings=shared.host.settingsWindow();
  await waitFor(()=>sj('!!document.querySelector(".bsw-root")'));
  assert.equal(settings.isVisible(),false);
  assert.equal(settings.webContents.getBackgroundThrottling(),false);
  await assertSettingsDispatch('KeyS', 1);
  passed.push('closing an active native recorder and reopening Settings leaves no stale recording state');
  // Reload from disk through a fresh Settings reader; preserve moved estate overrides.
  const {openMediaWellSettings}=await import('../mediawell-settings.mjs');
  const reader=await openMediaWellSettings({support:path.join(state,'s'),version:'test',watch:false});
  try { assert.deepEqual(reader.view().keys,shared.store.view().keys); } finally { await reader.close(); }
  await shared.store.rebind('refresh','⌘⌥R');
  passed.push('unreserved Swap and CLI moves persist across menu, palette, sheet, recorder, actual keys and fresh reader; reserved/platform chords are refused');
  await settings.webContents.executeJavaScript('location.hash="untrusted-route"');
  const beforeUntrustedKey = settingsOpens;
  await nativeSettingsKey('KeyS', { altKey: true });
  assert.equal(settingsOpens, beforeUntrustedKey, 'Changed document cannot dispatch native Settings keys');
  const rejected = await settings.webContents.executeJavaScript('window.bridleSettings.view().then(()=>false,()=>true)');
  assert.equal(rejected, true);
  passed.push('Settings privilege rejects a changed document URL');
  media = new ArchiveMediaWindows({ BrowserWindow, session: browserSession, runtime, parent: window, hidden: true, trustedContents: trusted });
  const player = await media.open('synthetic-recording', 12.5);
  assert.equal(await player.webContents.executeJavaScript('typeof window.bridleSettings+":"+typeof window.archiveDesktop'), 'undefined:undefined');
  assert.equal(player.isVisible(), false);
  passed.push('source player has neither Settings nor main-window preload');
  const imagePlayer = await media.open('synthetic-still');
  await waitFor(()=>imagePlayer.webContents.executeJavaScript('!document.querySelector("img").hidden && document.querySelector("img").naturalWidth === 1'));
  assert.equal(await imagePlayer.webContents.executeJavaScript('document.querySelector("video").hidden'),true);
  assert.equal(await imagePlayer.webContents.executeJavaScript('document.title'),'MultiWell — Original image');
  assert.equal(await imagePlayer.webContents.executeJavaScript('typeof window.bridleSettings+":"+typeof window.archiveDesktop'),'undefined:undefined');
  assert.equal(imagePlayer.isVisible(),false);
  assert.equal(imagePlayer.webContents.getBackgroundThrottling(),false);
  mixedLibrary = true;
  await js('location.reload()');
  await toLibrary();
  await waitFor(()=>js(`!!document.querySelector('.recording-row[title="Synthetic still"]')`));
  await js(`document.querySelector('.recording-row[title="Synthetic still"]').click()`);
  await waitFor(()=>js('document.querySelector(".source-panel img")?.naturalWidth === 1'));
  assert.equal(await js('!!document.querySelector(".source-panel video")'),false);
  assert.equal(await js('document.querySelector(".source-panel").textContent.includes("00:00")'),false);
  await waitFor(()=>!Menu.getApplicationMenu().items.flatMap(menu=>menu.submenu?.items||[]).find(item=>item.label==='Play selected passage').enabled);
  await checkResearch({js,waitFor,passed,requests:researchRequests,readExport:()=>fs.readFile(path.join(state,'research-capture.md'),'utf8'),cancelSave:()=>{cancelResearchSave=true;}});
  mixedLibrary = false;
  passed.push('authenticated pending-image inspection works in the main window and a hidden unprivileged source window without playback time');
  // Restore the Settings route for a renderer crash/recovery assertion.
  await settings.loadURL(settings.webContents.getURL().split('#')[0]);
  await js('location.reload()');
  await toLibrary();
  await waitFor(() => js(`!!document.querySelector('[aria-label="Search question"]') && document.documentElement.dataset.theme === "dark"`));
  assert.equal((await js('window.archiveDesktop.shellState()')).keys.refresh, '⌘⌥R');
  passed.push('renderer reload retains shared appearance and effective shortcuts');
  settings.destroy();
  electron.ipcMain.handle('archive:runtime-status', () => ({ status: 'needs-install', version: app.getVersion(), message: 'Synthetic runtime waiting for explicit action.' }));
  await window.loadFile(path.join(root, 'desktop/archive-bootstrap.html'));
  window.webContents.sendInputEvent({ type:'keyDown', keyCode:',', modifiers:['meta'] });
  window.webContents.sendInputEvent({ type:'keyUp', keyCode:',', modifiers:['meta'] });
  await delay(150);
  assert.equal(shared.host.settingsWindow(),null,'The old default no longer opens Settings');
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 's', modifiers: ['meta','alt'] });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 's', modifiers: ['meta','alt'] });
  await waitFor(() => shared.host.settingsWindow());
  assert.equal(shared.host.settingsWindow().isVisible(), false);
  shared.host.settingsWindow().destroy();
  assert.equal((await shared.store.rebind('settings','')).ok,true);
  for (const [keyCode,modifiers] of [['s',['meta','alt']],[',',['meta']]]) {
    window.webContents.sendInputEvent({type:'keyDown',keyCode,modifiers});
    window.webContents.sendInputEvent({type:'keyUp',keyCode,modifiers});
  }
  await delay(150);
  assert.equal(shared.host.settingsWindow(),null,'Unbound Settings has no bootstrap shortcut');
  assert.equal((await shared.store.rebind('settings','⌘⌥S')).ok,true);
  passed.push('moved native Settings shortcut works on the runtime bootstrap screen');
  for (const query of ['?demo=1', '']) {
    demoWindow = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, partition: `mediawell-demo-test-${query ? 'web' : 'legacy'}` } });
    const fixtureErrors = [];
    demoWindow.webContents.on('console-message', details => { if (details.level === 'error') fixtureErrors.push(details.message); });
    await demoWindow.loadURL(origin + '/browser-fixture.html' + query);
    await waitFor(() => demoWindow.webContents.executeJavaScript('!!window.archiveUITest')).catch(() => { throw new Error('Browser fixture failed: ' + fixtureErrors.join(' | ')); });
    const checks = await demoWindow.webContents.executeJavaScript('window.archiveUITest.run()').catch(async error => { const focus = await demoWindow.webContents.executeJavaScript(`({dialog:document.querySelector('[role=dialog]')?.textContent.slice(0,60),focus:document.activeElement?.outerHTML.slice(0,180)})`); throw new Error(error.message + ' ' + JSON.stringify(focus)); });
    assert(checks.length > 0);
    assert.equal(demoWindow.isVisible(), false);
    demoWindow.destroy(); demoWindow = null;
    passed.push(query ? 'unbridged demo compatibility (2 existing browser checks)' : 'legacy desktop browser fixture compatibility');
  }
}).catch(error => {
  failure = error;
}).finally(async () => {
  try {
    demoWindow?.destroy();
    media?.close();
    await shared?.close();
    window?.destroy();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  } catch (error) {
    failure ??= error;
  }
  const result = failure ? { ok: false, error: failure.message, stack: failure.stack?.split('\n').slice(0, 4), passed }
    : { ok: true, electron: process.versions.electron, hidden: true, passed };
  process.stdout.write('MEDIAWELL_SHELL_TEST ' + JSON.stringify(result) + '\n', () => app.exit(failure ? 1 : 0));
});
