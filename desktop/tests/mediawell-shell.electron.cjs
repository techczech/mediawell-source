'use strict';
const electron = require('electron');
const { app, BrowserWindow, session, Menu } = electron;
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { validateSender, requestHeaders, bootstrapURL } = require('../archive-security.cjs');
const { ArchiveMediaWindows } = require('../archive-media.cjs');
const root = path.resolve(__dirname, '../..');
const state = process.env.MEDIAWELL_SHELL_TEST_ROOT;
if (!state || !state.startsWith(path.join(root, '.build/'))) throw new Error('An isolated project test root is required.');
app.setPath('userData', path.join(state, 'browser'));
app.setPath('sessionData', path.join(state, 'browser'));
app.enableSandbox();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check) {
  for (let i = 0; i < 100; i++) { if (await check()) return; await delay(50); }
  throw new Error('The hidden shell did not reach the expected state.');
}
let window, server, shared, media, demoWindow;
const passed = [];
app.whenReady().then(async () => {
  app.dock?.hide();
  let statusReads = 0;
  let mixedLibrary = false;
  const still = {id:"synthetic-still",recording_id:"synthetic-still",title:"Synthetic still",media_kind:"image",duration:null,start:null,end:null,width:1,height:1,mime_type:"image/png",has_audio:false,has_video:false,source_available:true,status:"pending",passages:0,text:"",transcript_source:null,media_url:"/api/media/synthetic-still",image_url:"/api/images/synthetic-still",frame_url:"/api/images/synthetic-still"};
  const fixture = { version: app.getVersion(), models: ['embedding', 'transcription', 'generation'].map(id => ({ id, name: id, purpose: id, status: 'ready', size_bytes: 1 })), settings: { inference_mode: 'local', remote_url: '', remote_token_set: false, remote_consent: false }, job: { state: 'idle', completed: 0, queued: 0 }, history: [] };
  server = http.createServer(async (req, res) => {
    try {
      if (req.url.startsWith('/api/')) {
        res.setHeader('Content-Type', 'application/json');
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
  const runtime = { state: { status: 'ready' }, origin, request: async (route, options) => ({ ok: true, json: async () => ({ ok: true, detail: 'Synthetic compatible worker.' }) }) };
  const { installMediaWellShell } = await import('../mediawell-shell.mjs');
  const cipher = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text).map(b => b ^ 91), decryptString: bytes => Buffer.from(bytes).map(b => b ^ 91).toString() };
  shared = await installMediaWellShell({ electron: { ...electron, safeStorage: cipher, dialog: { showSaveDialog: async () => ({ canceled: false, filePath: path.join(state, 'settings-export.json') }), showOpenDialog: async () => ({ canceled: false, filePaths: [path.join(state, 'settings-import.json')] }) } }, mainWindow: window, runtime, support: path.join(state, 'support'), hidden: true, validateMain: event => validateSender(event, window.webContents, bootstrapURL(path.join(root, 'desktop/archive-bootstrap.html')), origin) });
  await window.loadURL(origin);
  const js = source => window.webContents.executeJavaScript(source).catch(error => { throw new Error(error.message + ' Source: ' + source); });
  const key = async (code, key, modifiers = {}) => {
    await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ code, key, bubbles: true, ...modifiers })}))`);
    await delay(150);
  };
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
  const settings = shared.host.settingsWindow();
  await waitFor(() => settings.webContents.executeJavaScript('!!window.bridleSettings && !!document.querySelector(".bsw-root")'));
  assert.equal(settings.isVisible(), false);
  assert.equal(settings.webContents.getBackgroundThrottling(), false);
  assert.equal(await settings.webContents.executeJavaScript('typeof window.archiveDesktop'), 'undefined');
  const result = await settings.webContents.executeJavaScript('window.bridleSettings.set("dark",true)');
  assert.equal(result.ok, true);
  await waitFor(() => js('document.documentElement.dataset.theme === "dark"'));
  shared.host.openSettingsWindow('appearance');
  assert.equal(shared.host.settingsWindow(), settings);
  const cli = spawnSync(process.execPath, [path.join(root, 'desktop/mediawell-cli.mjs'), 'settings', 'set', 'dimensions', '512', '--json', '--agent', 'hidden-test'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', MEDIAWELL_SUPPORT: path.join(state, 'support') }, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  await waitFor(() => settings.webContents.executeJavaScript('window.bridleSettings.view().then(v=>v.state.settings.dimensions===512)'));
  await waitFor(() => js('window.archiveDesktop.shellState().then(v=>v.settings.dimensions===512)'));
  passed.push('own-window Settings stays singleton and receives live CLI changes');
  assert.equal((await settings.webContents.executeJavaScript('window.bridleSettings.view()')).appInfo.version, app.getVersion());
  assert.equal((await settings.webContents.executeJavaScript('window.bridleSettings.set("remote_url","https://synthetic.example")')).ok, true);
  assert.equal((await settings.webContents.executeJavaScript('window.bridleSettings.setSecret("remote_token","synthetic-ui-secret")')).ok, true);
  const publicView = JSON.stringify(await settings.webContents.executeJavaScript('window.bridleSettings.view()'));
  assert(!publicView.includes('synthetic-ui-secret'));
  assert(!JSON.stringify(await js('window.archiveDesktop.shellState()')).includes('synthetic-ui-secret'));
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
  await settings.webContents.executeJavaScript('location.hash="untrusted-route"');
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
  assert.equal(await imagePlayer.webContents.executeJavaScript('document.title'),'MediaWell — Original image');
  assert.equal(await imagePlayer.webContents.executeJavaScript('typeof window.bridleSettings+":"+typeof window.archiveDesktop'),'undefined:undefined');
  assert.equal(imagePlayer.isVisible(),false);
  assert.equal(imagePlayer.webContents.getBackgroundThrottling(),false);
  mixedLibrary = true;
  await js('location.reload()');
  await waitFor(()=>js(`!!document.querySelector('.recording-row[title="Synthetic still"]')`));
  await js(`document.querySelector('.recording-row[title="Synthetic still"]').click()`);
  await waitFor(()=>js('document.querySelector(".source-panel img")?.naturalWidth === 1'));
  assert.equal(await js('!!document.querySelector(".source-panel video")'),false);
  assert.equal(await js('document.querySelector(".source-panel").textContent.includes("00:00")'),false);
  await waitFor(()=>!Menu.getApplicationMenu().items.flatMap(menu=>menu.submenu?.items||[]).find(item=>item.label==='Play selected passage').enabled);
  mixedLibrary = false;
  passed.push('authenticated pending-image inspection works in the main window and a hidden unprivileged source window without playback time');
  // Restore the Settings route for a renderer crash/recovery assertion.
  await settings.loadURL(settings.webContents.getURL().split('#')[0]);
  await js('location.reload()');
  await waitFor(() => js(`!!document.querySelector('[aria-label="Search question"]') && document.documentElement.dataset.theme === "dark"`));
  assert.equal((await js('window.archiveDesktop.shellState()')).keys.refresh, '⌘⌥R');
  passed.push('renderer reload retains shared appearance and effective shortcuts');
  settings.destroy();
  electron.ipcMain.handle('archive:runtime-status', () => ({ status: 'needs-install', version: app.getVersion(), message: 'Synthetic runtime waiting for explicit action.' }));
  await window.loadFile(path.join(root, 'desktop/archive-bootstrap.html'));
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: ',', modifiers: ['meta'] });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode: ',', modifiers: ['meta'] });
  await waitFor(() => shared.host.settingsWindow());
  assert.equal(shared.host.settingsWindow().isVisible(), false);
  passed.push('native Settings shortcut works on the runtime bootstrap screen');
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
  process.stdout.write('MEDIAWELL_SHELL_TEST ' + JSON.stringify({ ok: true, electron: process.versions.electron, hidden: true, passed }) + '\n');
}).catch(error => {
  process.exitCode = 1;
  process.stdout.write('MEDIAWELL_SHELL_TEST ' + JSON.stringify({ ok: false, error: error.message, stack: error.stack?.split('\n').slice(0, 4), passed }) + '\n');
}).finally(async () => {
  demoWindow?.destroy();
  media?.close();
  await shared?.close();
  window?.destroy();
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  app.exit(process.exitCode || 0);
});
