'use strict';
// Hidden native acceptance for the Get started lifecycle and teaching example.
// LIVE: Electron 44 main/preload/IPC, the real MediaWell shell, Settings store,
// teaching module, content socket and CLI process, ArchiveRuntime process control,
// and the real Python engine code (SQLite, import jobs, ffprobe, PIL) on separate
// data roots. TEST-ONLY SUBSTITUTE: the engine is served by a stdlib HTTP bridge
// instead of installed uvicorn, so requests can be held in flight. No models, network, Keychain
// or private library: synthetic media under .build only.
const electron = require('electron');
const { app, BrowserWindow, session, ipcMain } = electron;
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { validateSender, requestHeaders, bootstrapURL, exactOrigin } = require('../archive-security.cjs');
const { ArchiveRuntime } = require('../archive-runtime.cjs');
const root = path.resolve(__dirname, '../..');
const scratch = process.env.MEDIAWELL_TEACHING_TEST_ROOT;
const evidence = path.resolve(process.env.MEDIAWELL_TEACHING_EVIDENCE || path.join(root, '.build/mediawell-native-onboarding'));
if (!evidence.startsWith(path.join(root, '.build') + path.sep)) throw new Error('Evidence must stay inside project .build.');
if (!scratch || !scratch.startsWith(path.join(root, '.build/n-'))) throw new Error('Isolated project scratch required.');
app.setPath('userData', path.join(scratch, 'p'));
app.setPath('sessionData', path.join(scratch, 'p'));
app.enableSandbox();
const support = path.join(scratch, 's');
const bootstrapFile = path.join(root, 'desktop/archive-bootstrap.html');
const bootstrap = bootstrapURL(bootstrapFile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const passed = [];
let window, runtime, shell;
const step = name => process.stderr.write('TEACHING_STEP ' + name + '\n');
const pass = name => { passed.push(name); step('PASS ' + name); };

async function waitFor(check, name, ms = 30_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { try { if (await check()) return; } catch {} await delay(100); }
  throw new Error('Timed out waiting for ' + name);
}
const js = source => window.webContents.executeJavaScript(source);
const text = () => js('document.body.innerText');
function cli(...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.MEDIAWELL_NODE || 'node', [path.join(root, 'desktop/mediawell-cli.mjs'), ...args], { env: { PATH: process.env.PATH, HOME: process.env.HOME, MEDIAWELL_SUPPORT: support }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', c => { out += c; }); child.stderr.on('data', c => { err += c; });
    child.once('error', reject);
    // Settings verbs print history lines rather than JSON.
    child.once('exit', code => { let json = null; try { json = code === 0 ? JSON.parse(out) : null; } catch {} resolve({ code, out, err, json }); });
  });
}
const ok = async (...args) => { const result = await cli(...args); assert.equal(result.code, 0, args.join(' ') + ': ' + result.err); return result.json; };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// The app opens its existing Models setup dialog while models are absent (truthful
// pending state); close it so the evidence shows the view underneath.
async function screenshot(name) {
  for (let i = 0; i < 5 && await js(`!!document.querySelector('[aria-label="Close dialog"]')`); i++) { await js(`document.querySelector('[aria-label="Close dialog"]').click()`); await delay(300); }
  await delay(300);
  await fs.writeFile(path.join(evidence, name), (await window.webContents.capturePage()).toPNG()); }

function engineRuntime() {
  const value = new ArchiveRuntime({ resources: path.join(scratch, 'r'), support, version: '0.2.0' });
  Object.assign(value, {
    venvPython: path.join(root, '.build/engine-tests/bin/python'), environment: path.join(root, '.build/engine-tests'),
    engineRoot: path.join(scratch, 'e'), ffmpeg: '/opt/homebrew/bin/ffmpeg', ffprobe: '/opt/homebrew/bin/ffprobe',
    identity: { version: '0.2.0', engine: 'hidden-test-bridge' },
  });
  // This hidden runtime has no bundled resources: the engine lease probe uses the test
  // interpreter (standard library only, isolated) and the copied engine source.
  value.leaseTools = { python: value.venvPython, engine: value.engineRoot };
  value.update('installed', 'installed', 'Synthetic hidden test engine.');
  value.on('state', state => {
    if (value !== runtime || window.isDestroyed()) return;
    if (state.status === 'ready') void window.loadURL(value.origin).catch(() => {});
    else if (state.status === 'error' && window.webContents.getURL() !== bootstrap) void window.loadFile(bootstrapFile);
  });
  return value;
}
async function launchApp() {
  step('launch');
  runtime = engineRuntime();
  const cipher = { isEncryptionAvailable: () => true, encryptString: t => Buffer.from(t).map(b => b ^ 91), decryptString: b => Buffer.from(b).map(x => x ^ 91).toString() };
  const { installMediaWellShell } = await import('../mediawell-shell.mjs');
  shell = await installMediaWellShell({
    electron: { ...electron, safeStorage: cipher }, mainWindow: window, runtime, support, hidden: true,
    validateMain: event => validateSender(event, window.webContents, bootstrap, runtime.origin),
    teachingAssets: { teaching: path.join(root, 'desktop/teaching-example'), newspaper: path.join(root, 'desktop/newspaper-example') },
    beforeProjectSwitch: async () => { if (window.webContents.getURL() !== bootstrap) await window.loadFile(bootstrapFile).catch(() => {}); },
  });
  if (shell.teaching) runtime.useProject(shell.teaching.initialProject);
  step('shell installed; starting engine');
  await runtime.start();
  step('engine ' + runtime.state.status);
  assert.equal(runtime.state.status, 'ready');
  await waitFor(async () => window.webContents.getURL().startsWith(runtime.origin) && (await text()).includes('MultiWell'), 'managed document');
}
async function closeApp() {
  const pid = runtime.engine?.pid;
  step('closing shell'); await shell.close(); step('closing runtime'); await runtime.close(); step('closed');
  assert.ok(pid && !alive(pid), 'engine process ended');
  assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' }, 'no engine descendants remain');
  await assert.rejects(fs.lstat(path.join(support, 'cli/socket')), { code: 'ENOENT' });
  await window.loadFile(bootstrapFile);
}
// The title bar with the Get started button belongs to the earlier pages; the Folder screen opens first, so reach them by command.
const earlierPages = async () => { if (!await js(`!!document.querySelector('.mw-title-actions')`)) { window.webContents.send('mediawell:command', 'view-browse'); await waitFor(() => js(`!!document.querySelector('.mw-title-actions')`), 'earlier pages title bar'); } };
const teachingButton = `[...document.querySelectorAll('.mw-title-actions button')]
  .find(button => ['Get started', 'Remove example'].includes(button.textContent.trim()))`;
const titleButton = async () => { await earlierPages(); return js(`(${teachingButton})?.textContent.trim()`); };
const clickTitle = async () => { await earlierPages(); return js(`(${teachingButton}).click()`); };
const clickButton = label => js(`(() => { const b=[...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(${JSON.stringify(label)})); if(!b||b.disabled) throw new Error('missing ' + ${JSON.stringify(label)}); b.click(); return true; })()`);
const libraryRestored = async label => {
  await waitFor(async () => {
    if (!window.webContents.getURL().startsWith(runtime.origin)) return false;
    if (await js(`!!document.querySelector('.mw-view-library')`)) return true;
    window.webContents.send('mediawell:command', 'view-library');
    return false;
  }, 'Library view');
  await waitFor(() => js(`!!document.querySelector('.mw-view-library .recording-row[title="library-copy-of-map"]') && !document.querySelector('.mw-example-label')`), label);
};

app.whenReady().then(async () => {
  app.dock?.hide();
  await fs.mkdir(evidence, { recursive: true });
  await fs.mkdir(support, { mode: 0o700 });
  for (const sub of ['data', 'models']) await fs.mkdir(path.join(support, sub), { mode: 0o700 });
  // Packaged layout: the engine finds ffprobe/ffmpeg in the bundled runtime's bin.
  await fs.mkdir(path.join(scratch, 'r/runtime/bin'), { recursive: true });
  for (const tool of ['ffmpeg', 'ffprobe']) await fs.symlink('/opt/homebrew/bin/' + tool, path.join(scratch, 'r/runtime/bin', tool));
  await fs.mkdir(path.join(scratch, 'e/uvicorn'), { recursive: true });
  await fs.writeFile(path.join(scratch, 'e/uvicorn/__init__.py'), '');
  await fs.copyFile(path.join(__dirname, 'fixtures/uvicorn_bridge.py'), path.join(scratch, 'e/uvicorn/__main__.py'));
  await fs.symlink(path.join(root, 'rag_worker'), path.join(scratch, 'e/rag_worker'));
  // A user's own file whose bytes equal the seed image: the same catalogue ID in both projects.
  const userMedia = path.join(scratch, 'u'); await fs.mkdir(userMedia);
  const userImage = path.join(userMedia, 'library-copy-of-map.png');
  await fs.copyFile(path.join(root, 'desktop/teaching-example/synthetic-harbour-map.png'), userImage);
  const userDigest = createHash('sha256').update(await fs.readFile(userImage)).digest('hex');
  ipcMain.handle('archive:runtime-status', () => runtime?.status() ?? { status: 'checking', message: 'Checking.' });
  const browserSession = session.fromPartition('mediawell-teaching-hidden');
  const trusted = new Set();
  const shellFiles = ['archive-bootstrap.html', 'archive-bootstrap.js', 'archive-bootstrap.css'].map(file => bootstrapURL(path.join(root, 'desktop', file)));
  // The same admission as the app's main process: the runtime's engine gate.
  browserSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    if (runtime && exactOrigin(details.url, runtime.origin)) { runtime.gate.admit(details, callback); return; }
    callback({ cancel: !shellFiles.includes(details.url) && !details.url.startsWith('devtools://') });
  });
  browserSession.webRequest.onCompleted({ urls: ['<all_urls>'] }, details => runtime?.gate.finished(details));
  browserSession.webRequest.onErrorOccurred({ urls: ['<all_urls>'] }, details => runtime?.gate.finished(details));
  browserSession.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, callback) => callback({ requestHeaders: requestHeaders(details, runtime?.origin, runtime?.token, trusted) }));
  const preferences = { preload: path.join(root, 'desktop/archive-preload.cjs'), session: browserSession, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, additionalArguments: ['--mediawell-app-version=0.2.0'] };
  window = new BrowserWindow({ show: false, width: 1440, height: 960, webPreferences: preferences });
  trusted.add(window.webContents.id);
  await window.loadFile(bootstrapFile);

  await launchApp();
  assert.equal(shell.contentAccess().available, true);
  const libraryRoot = runtime.project.data;
  assert.equal(libraryRoot, path.join(support, 'data'));
  await waitFor(async () => await titleButton() === 'Get started', 'title-bar Get started');
  pass('managed window starts on the actual library with the native teaching adapter connected');

  // Library import through the typed headless operations: named path -> preview only;
  // the matching single-use confirmation adds it.
  const preview = await ok('content', 'import-preview', '--path', userImage, '--agent', 'hidden-test', '--json');
  assert.equal(preview.imported, 1);
  await ok('content', 'import-confirm', preview.confirmation_id, '--agent', 'hidden-test');
  await waitFor(async () => (await ok('content', 'library')).length === 1, 'library import');
  const [libraryRow] = await ok('content', 'library');
  assert.equal(libraryRow.title, 'library-copy-of-map');
  assert.equal(libraryRow.media_kind, 'image'); assert.equal(libraryRow.duration, null);
  const pendingReview = await ok('content', 'import-preview', '--path', userImage);
  assert.equal((await cli('content', 'import-confirm', 'f'.repeat(48))).code, 1, 'a foreign confirmation is refused');
  pass('CLI import preview/confirm uses the engine confirmation; a foreign confirmation is refused');

  // Native sender checks: another window with the same preload and origin is refused.
  const other = new BrowserWindow({ show: false, webPreferences: preferences });
  trusted.add(other.webContents.id);
  await other.loadURL(runtime.origin);
  for (const call of ['state()', `change({action:'open'})`]) {
    const refused = await other.webContents.executeJavaScript(`window.archiveDesktop.teaching.${call}.then(() => 'accepted', e => e.message)`);
    assert.match(refused, /available only in MultiWell/);
  }
  other.destroy();
  const malformed = await js(`window.archiveDesktop.teaching.change({action:'open',path:'/tmp'}).then(() => 'accepted', e => e.message)`);
  assert.match(malformed, /Invalid Get started request/);
  assert.equal(await fs.lstat(path.join(support, 'teaching/example')).catch(() => null), null);
  pass('teaching IPC rejects other windows and malformed requests without side effects');

  // A running native lease (as held by open/save dialogs and content commands) refuses a switch.
  let release; const lease = shell.leased(() => new Promise(resolve => { release = resolve; }));
  const busy = await cli('content', 'teaching', 'open');
  assert.equal(busy.code, 1); assert.match(busy.err, /Finish the open file dialog, save or content command first/);
  release(); await lease;
  assert.equal((await ok('content', 'teaching', 'state')).example, 'absent');
  pass('a switch is refused while a native dialog/content lease is held; nothing changes');

  // A renderer POST admitted before the switch check is still running: the switch is
  // refused; a request made during the check waits and then completes on the same engine.
  const enginePid = runtime.engine.pid;
  await js(`window.__slow = fetch('/api/desktop/import/cancel?bridge_delay=7', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmation_id: 'f'.repeat(48) }) }).then(r => r.status, e => 'failed: ' + e.message); true`);
  await delay(500);
  const switchAttempt = cli('content', 'teaching', 'open');
  await delay(1500);
  await js(`window.__held = fetch('/api/status').then(r => r.status, e => 'failed: ' + e.message); true`);
  const inFlight = await switchAttempt;
  assert.equal(inFlight.code, 1); assert.match(inFlight.err, /still finishing a request/);
  assert.equal(typeof await js('window.__slow'), 'number', 'the running POST completed against the same engine');
  assert.equal(await js('window.__held'), 200, 'the request held during the check continued after the refusal');
  assert.equal(runtime.engine.pid, enginePid); assert.equal(runtime.project.data, libraryRoot);
  assert.equal((await ok('content', 'teaching', 'state')).example, 'absent');
  pass('an in-flight renderer POST refuses the switch; a request made during the check is held and then completes');

  // SIMULATED marker (no models in this environment): the engine's active search/answer
  // record with a live process refuses the switch and Settings inference changes.
  const marker = path.join(libraryRoot, 'desktop-inference-active.json');
  await fs.writeFile(marker, JSON.stringify({ pid: process.pid, count: 1 }), { mode: 0o600 });
  const searching = await cli('content', 'teaching', 'open');
  assert.equal(searching.code, 1); assert.match(searching.err, /current search or answer/);
  const settingsRefused = await cli('settings', 'set', 'remote_url', 'https://worker.example.test');
  assert.notEqual(settingsRefused.code, 0); assert.match(settingsRefused.err, /current search or answer/);
  await fs.rm(marker);
  assert.equal((await ok('content', 'teaching', 'state')).example, 'absent');
  pass('an active search marker (simulated) refuses the switch and the Settings CLI inference change');

  // Open the example from the actual Get started page.
  const libraryOrigin = runtime.origin, libraryPid = runtime.engine.pid;
  await clickTitle();
  await waitFor(async () => (await text()).includes('Synthetic teaching example') && !!await js(`!![...document.querySelectorAll('button')].find(b => b.textContent.trim()==='Open example' && !b.disabled)`), 'connected Get started page');
  assert.ok(!(await text()).includes('unavailable in this preview'));
  await screenshot('get-started-connected-library.png');
  await clickButton('Open example');
  await waitFor(async () => runtime.origin && runtime.origin !== libraryOrigin && window.webContents.getURL().startsWith(runtime.origin) && (await js(`document.querySelector('.mw-example-label')?.textContent`)) === 'Synthetic teaching example', 'example project', 60_000);
  assert.ok(!alive(libraryPid), 'the library engine stopped before the example engine served');
  const exampleRoot = path.join(support, 'teaching/example');
  assert.equal(runtime.project.data, path.join(exampleRoot, 'data'));
  assert.equal(runtime.project.importRoot, path.join(exampleRoot, 'inputs'));
  await waitFor(async () => (await ok('content', 'library')).length === 3, 'seed catalogue').catch(async error => {
    const state = await cli('content', 'processing-state');
    step('DIAGNOSTIC job ' + JSON.stringify(state.json?.job) + ' report ' + JSON.stringify(state.json?.import_report) + ' library ' + (await cli('content', 'library')).out.slice(0, 400));
    throw error;
  });
  const exampleRows = await ok('content', 'library');
  assert.deepEqual(exampleRows.map(row => row.media_kind).sort(), ['audio', 'image', 'video']);
  assert.ok(exampleRows.every(row => row.status === 'pending'), 'processing waits for the learner');
  const image = exampleRows.find(row => row.media_kind === 'image');
  assert.equal(image.id, libraryRow.id, 'same-looking catalogue IDs in two project databases');
  assert.equal(image.duration, null); assert.equal(image.width, 800); assert.equal(image.height, 500);
  assert.ok(exampleRows.find(row => row.media_kind === 'video').duration > 15);
  const exampleSource = await ok('content', 'source', image.id);
  assert.equal(exampleSource.title, 'synthetic-harbour-map');
  assert.equal(exampleSource.start, null);
  assert.ok(!('media_url' in exampleSource) && !('image_url' in exampleSource), 'CLI source is metadata only');
  const opened = await ok('content', 'teaching', 'state');
  assert.deepEqual({ ...opened, revision: 0 }, { revision: 0, example: 'open', project: 'example', hidden: false, tried: [], kind: 'teaching' });
  const { teachingDataRoots } = await import('../mediawell-teaching.mjs');
  assert.deepEqual(teachingDataRoots(support), [path.join(exampleRoot, 'data')], 'Settings inference guard follows the active data root');
  await waitFor(async () => (await text()).includes('synthetic-harbour-map'), 'example library rows');
  await screenshot('example-library.png');
  pass('Open example prepares verified seed copies, switches to one isolated engine and imports through the real confirmed import');

  // The library's review cannot be confirmed here, and user files cannot enter the example.
  assert.equal((await cli('content', 'import-confirm', pendingReview.confirmation_id)).code, 1);
  const outside = await cli('content', 'import-preview', '--path', userImage);
  assert.equal(outside.code, 1);
  assert.equal((await ok('content', 'library')).length, 3);
  assert.equal(createHash('sha256').update(await fs.readFile(userImage)).digest('hex'), userDigest);
  pass('cross-project confirmation and user-file import into the example are refused');

  // Tried chapter from the connected page survives a document reload. While the example
  // is open the title-bar button means Remove, so Get started opens via the menu command.
  shell.sendCommand('get-started');
  await waitFor(async () => (await text()).includes('How this app works'), 'Get started page');
  await js(`(() => { const section=[...document.querySelectorAll('.mw-chapters section')].find(s => s.textContent.includes('Prepare models')); section.querySelector('button:not([disabled])').click(); })()`);
  await waitFor(async () => (await ok('content', 'teaching', 'state')).tried.join() === 'models', 'tried chapter');
  window.webContents.reload();
  await waitFor(async () => (await js(`document.querySelector('.mw-example-label')?.textContent`)) === 'Synthetic teaching example', 'reloaded example');
  await js(`window.archiveDesktop.teaching.state().then(s => s.tried.join())`).then(value => assert.equal(value, 'models'));
  pass('tried chapter persists idempotently across a document reload');

  // Restart: the example remains the active project; cleanup ends the engine group and socket.
  await closeApp();
  await launchApp();
  assert.equal(runtime.project.data, path.join(exampleRoot, 'data'));
  await waitFor(async () => (await js(`document.querySelector('.mw-example-label')?.textContent`)) === 'Synthetic teaching example', 'example after restart');
  assert.deepEqual((await ok('content', 'teaching', 'state')).tried, ['models']);
  pass('restart restores the example project and tried chapters; exit ends engine group and socket');

  // Unknown content makes removal refuse: the library returns and everything is kept.
  await fs.writeFile(path.join(exampleRoot, 'inputs/my-notes.txt'), 'not created by MediaWell');
  await fs.writeFile(path.join(exampleRoot, 'data/personal-notes.txt'), 'not created by MediaWell');
  const before = (await fs.readdir(path.join(exampleRoot, 'inputs'))).sort();
  const dataBefore = (await fs.readdir(path.join(exampleRoot, 'data'))).sort();
  const refused = await cli('content', 'teaching', 'remove', '--agent', 'hidden-test');
  assert.equal(refused.code, 1); assert.match(refused.err, /kept the teaching example folder/);
  assert.deepEqual((await fs.readdir(path.join(exampleRoot, 'inputs'))).sort(), before);
  assert.deepEqual((await fs.readdir(path.join(exampleRoot, 'data'))).sort(), dataBefore, 'real engine data and the unknown file are kept');
  assert.equal(await fs.readFile(path.join(exampleRoot, 'data/personal-notes.txt'), 'utf8'), 'not created by MediaWell');
  assert.equal(runtime.project.data, libraryRoot);
  await libraryRestored('library after refusal');
  const retained = await ok('content', 'teaching', 'state');
  assert.equal(retained.example, 'open'); assert.equal(retained.project, 'library'); assert.match(retained.notice, /could not be removed safely/);
  shell.sendCommand('get-started');
  await waitFor(async () => (await text()).includes('could not be removed safely'), 'retained notice on Get started');
  await screenshot('get-started-example-retained.png');
  await fs.rm(path.join(exampleRoot, 'inputs/my-notes.txt'));
  await fs.rm(path.join(exampleRoot, 'data/personal-notes.txt'));
  pass('unknown example content (seed folder and engine data folder) is preserved: removal refuses, the actual library returns, the example stays');

  // Remove from the title bar: only owned example data goes; the button hides across restart.
  await waitFor(async () => await titleButton() === 'Remove example', 'title-bar Remove example');
  await clickTitle();
  await waitFor(async () => (await ok('content', 'teaching', 'state')).example === 'removed', 'example removed', 60_000);
  await assert.rejects(fs.lstat(exampleRoot), { code: 'ENOENT' });
  // The committed removal may still be followed by its visibility bookkeeping write.
  await waitFor(async () => (await fs.readdir(path.join(support, 'teaching'))).join() === 'state.json', 'only the lifecycle record remains');
  const library = await ok('content', 'library');
  assert.deepEqual(library.map(row => [row.id, row.title]), [[libraryRow.id, 'library-copy-of-map']]);
  assert.equal(createHash('sha256').update(await fs.readFile(userImage)).digest('hex'), userDigest);
  // The library was already active (no reload): the renderer adopts the committed state in place.
  await waitFor(async () => (await js(`window.archiveDesktop.teaching.state().then(s => s.example)`)) === 'removed', 'renderer sees removal');
  shell.sendCommand('return-to-work');
  await waitFor(async () => window.webContents.getURL().startsWith(runtime.origin) && (await text()).includes('library-copy-of-map'), 'library after removal');
  await waitFor(async () => (await titleButton()) !== 'Get started' && (await titleButton()) !== 'Remove example', 'Get started hidden');
  assert.equal((await ok('settings', 'get', 'getStartedVisible')), false);
  await closeApp(); await launchApp();
  await libraryRestored('library after restart');
  assert.notEqual(await titleButton(), 'Get started');
  pass('Remove deletes only owned example data, restores the library and hides Get started across restart');

  // Show reopens the button through the same shared Settings value, attributed to the agent.
  const shown = await ok('content', 'teaching', 'show', '--agent', 'hidden-test');
  assert.equal(shown.hidden, false);
  await waitFor(async () => await titleButton() === 'Get started', 'Get started shown');
  const change = shell.store.view().changes.find(entry => entry.key === 'getStartedVisible');
  assert.deepEqual(change.who, { kind: 'agent', name: 'hidden-test' });
  await clickTitle();
  await waitFor(async () => (await text()).includes('How this app works'), 'Get started page after removal');
  await screenshot('get-started-connected-after-removal.png');
  pass('Show restores the button via shared Settings with agent attribution; the page renders the connected lifecycle');

  // The real shared Settings store cannot be written during Remove (owner-only folder
  // made read-only): the example is removed, the button stays visible with a notice,
  // and the attributed write lands once Settings is writable again.
  const reopened = await ok('content', 'teaching', 'open', '--agent', 'hidden-test');
  assert.equal(reopened.project, 'example');
  await waitFor(async () => window.webContents.getURL().startsWith(runtime.origin) && (await js(`document.querySelector('.mw-example-label')?.textContent`)) === 'Synthetic teaching example', 'example reopened from the CLI', 60_000);
  const settingsFolder = path.join(support, 'preferences');
  let unsaved;
  await fs.chmod(settingsFolder, 0o500);
  try { unsaved = await ok('content', 'teaching', 'remove', '--agent', 'hidden-test'); } finally { await fs.chmod(settingsFolder, 0o700); }
  assert.equal(unsaved.example, 'removed'); assert.equal(unsaved.hidden, false); assert.match(unsaved.notice, /could not be saved yet/);
  await assert.rejects(fs.lstat(exampleRoot), { code: 'ENOENT' });
  const settled = await ok('content', 'teaching', 'state');
  assert.equal(settled.hidden, true); assert.equal(settled.notice, undefined);
  assert.equal(await ok('settings', 'get', 'getStartedVisible'), false);
  await waitFor(async () => window.webContents.getURL().startsWith(runtime.origin) && (await titleButton()) !== 'Get started' && (await titleButton()) !== 'Remove example', 'Get started hidden after the retried write', 60_000);
  pass('a real Settings write failure during Remove is reported, kept pending and retried; removal itself is truthful');

  // The second bundled example, old newspaper photographs: opens through the same lifecycle into the same
  // isolated engine, catalogues every photograph and page through the real confirmed import, refuses a second
  // example while it is held, and removes cleanly.
  const paperRoot = path.join(support, 'teaching/example');
  const paper = await ok('content', 'teaching', 'open', 'newspaper', '--agent', 'hidden-test');
  assert.equal(paper.project, 'example'); assert.equal(paper.kind, 'newspaper');
  await waitFor(async () => window.webContents.getURL().startsWith(runtime.origin) && (await js(`document.querySelector('.mw-example-label')?.textContent`)) === 'Old newspaper photographs, 1890–1946', 'newspaper example label', 90_000);
  assert.equal(runtime.project.importRoot, path.join(paperRoot, 'inputs'));
  await waitFor(async () => (await ok('content', 'library')).length === 44, 'newspaper catalogue', 120_000);
  const paperRows = await ok('content', 'library');
  assert.ok(paperRows.every(row => row.media_kind === 'image' && row.status === 'pending'));
  const photographs = paperRows.filter(row => row.title.endsWith(' photo')), pages = paperRows.filter(row => row.title.endsWith(' full page'));
  assert.equal(photographs.length, 37); assert.equal(pages.length, 6);
  assert.ok(photographs.some(row => row.title === '1892-05-09 Altonaer Nachrichten (German) p4 photo'), 'a photograph is found by its dated, named title');
  const polska = pages.find(row => row.title === '1939-09-03 Polska Zbrojna (Polish) p1 full page');
  assert.ok(polska && Math.max(polska.width, polska.height) === 2000, 'the Polska Zbrojna page is catalogued at about 2000 pixels');
  assert.ok(paperRows.some(row => row.title === 'About these photographs and their credits'));
  const another = await cli('content', 'teaching', 'open', 'teaching');
  assert.equal(another.code, 1); assert.match(another.err, /Remove the open example vault/);
  assert.equal((await ok('content', 'teaching', 'state')).kind, 'newspaper');
  await screenshot('example-newspaper-library.png');
  const paperRemoved = await ok('content', 'teaching', 'remove', '--agent', 'hidden-test');
  assert.equal(paperRemoved.example, 'removed'); assert.equal(paperRemoved.kind, null);
  await assert.rejects(fs.lstat(paperRoot), { code: 'ENOENT' });
  assert.deepEqual((await ok('content', 'library')).map(row => row.title), ['library-copy-of-map']);
  pass('the newspaper example opens, catalogues 37 photographs and 6 pages, refuses a second example while held, and removes cleanly');

  // Get started records that cannot be opened safely at launch: the library starts,
  // the page reports the example unavailable with Open disabled; Hide works for the session.
  await closeApp();
  step('show button again for the unavailable-records launch');
  assert.equal((await cli('settings', 'set', 'getStartedVisible', 'true')).code, 0);
  await fs.chmod(path.join(support, 'teaching'), 0o755);
  try {
    await launchApp();
    assert.equal(shell.teaching, null);
    assert.equal(runtime.project.data, libraryRoot);
    await waitFor(async () => await titleButton() === 'Get started', 'title-bar Get started without records');
    await clickTitle();
    await waitFor(async () => (await text()).includes('could not open its Get started records'), 'native unavailable copy');
    assert.equal(await js(`[...document.querySelectorAll('.mw-example button')].find(b => b.textContent.trim() === 'Open example').disabled`), true);
    assert.ok(!(await text()).includes('switches MultiWell to the example'));
    await screenshot('get-started-native-unavailable.png');
    await clickButton('Hide title-bar button');
    await waitFor(async () => (await titleButton()) !== 'Get started', 'session Hide');
    pass('unavailable native Get started records disable the example truthfully at launch; the library and session Hide still work');
  } finally { await fs.chmod(path.join(support, 'teaching'), 0o700); }

  await closeApp();
  process.stdout.write('MEDIAWELL_TEACHING_TEST ' + JSON.stringify({ groups: passed.length, passed }) + '\n');
  app.exit(0);
}).catch(async error => {
  process.stderr.write((error.stack || String(error)) + '\n');
  try { await shell?.close(); await runtime?.close(); } catch {}
  app.exit(1);
});
