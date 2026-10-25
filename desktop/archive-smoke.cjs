'use strict';

const assert = require('node:assert/strict');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await Promise.race([check(), delay(2500).then(() => false)])) return;
    await delay(150);
  }
  throw new Error('The hidden desktop check timed out.');
}

const MODES = ['bootstrap', 'engine', 'recovery', 'journeys', 'restart', 'migration', 'migrated-engine', 'models'];

async function smokeArchiveWindow({ window, runtime, sharedShell, mediaWindows, mode, packaged, support, migration }) {
  const stage = name => process.stdout.write(`ARCHIVE_SMOKE_STAGE ${name}\n`);
  // Renderer errors (synthetic content only) explain a blank page in a failed check.
  const consoleErrors = [];
  window.webContents.on('console-message', details => { if (details.level === 'error' && consoleErrors.length < 6) consoleErrors.push(String(details.message).slice(0, 240)); });
  stage('bootstrap');
  assert.ok(MODES.includes(mode), 'Unknown hidden smoke mode.');
  const journeys = require('./mediawell-smoke-journeys.cjs');
  const root = process.env.ARCHIVE_SEARCH_SMOKE_ROOT;
  assert.equal(window.isVisible(), false, 'The smoke window must stay hidden.');
  const prefs = window.webContents.getLastWebPreferences();
  assert.equal(prefs.contextIsolation, true, 'Renderer context isolation must be enabled.');
  assert.equal(prefs.sandbox, true, 'Renderer sandbox must be enabled.');
  assert.equal(prefs.nodeIntegration, false, 'Renderer Node integration must be disabled.');
  assert.equal(window.webContents.getBackgroundThrottling(), false, 'Hidden rendering must keep running.');
  const result = await window.webContents.executeJavaScript(`(async () => ({
    mark: await (async () => { const img = document.querySelector('img.mark'); if (img && !img.complete) await new Promise(r => { img.onload = img.onerror = r; }); return img?.naturalWidth || 0; })(),
    title: document.title,
    node: typeof require,
    process: typeof process,
    bridge: Object.keys(window.archiveDesktop).sort(),
    version: window.archiveDesktop.version,
    setupButton: !!document.getElementById('prepare-runtime'),
  }))()`);
  assert.equal(result.title, 'MediaWell | Prepare this Mac');
  assert.equal(result.mark, 64, 'The MediaWell mark renders on the setup page.');
  assert.equal(result.node, 'undefined');
  assert.equal(result.process, 'undefined');
  assert.equal(result.version, runtime.version);
  assert.deepEqual(result.bridge, ['chooseSources', 'commandContext', 'frameCommand', 'onCommand', 'onShellChanged', 'openSettings', 'prepareRuntime', 'rebindCommand', 'retryRuntime', 'runtimeStatus', 'saveExport', 'saveResearch', 'shellState', 'teaching', 'version']);
  assert.equal(result.setupButton, true);
  if (mode === 'bootstrap') {
    assert.equal(runtime.state.status, 'needs-install', 'Bootstrap must use a complete bundle and a fresh runtime.');
    await waitFor(async () => window.webContents.executeJavaScript(`!document.getElementById('prepare-runtime').disabled`));
    assert.equal(runtime.children.size, 0, 'Setup cannot download or start processes before explicit action.');
    return { mode, packaged, hidden: true, sandbox: true, bridge: true, runtime: runtime.state.status, migration: migration?.outcome };
  }
  if (mode === 'migration') {
    stage('migration');
    const copied = await journeys.migration({ sharedShell, support, migration });
    assert.equal(runtime.children.size, 0, 'A migration starts no runtime work.');
    return { mode, packaged, hidden: true, migration: copied };
  }
  // The test deliberately presses the same explicit runtime-download button as a user.
  await waitFor(async () => window.webContents.executeJavaScript(`!document.getElementById('prepare-runtime').disabled`));
  await window.webContents.executeJavaScript(`document.getElementById('prepare-runtime').click()`);
  stage('runtime-setup');
  await waitFor(async () => {
    if (runtime.state.status === 'error') throw new Error(`${runtime.state.message} ${runtime.state.error}`);
    return runtime.state.status === 'ready';
  }, 15 * 60_000);
  await waitFor(async () => window.webContents.getURL() === `${runtime.origin}/` && !window.webContents.isLoading());
  const state = await window.webContents.executeJavaScript(`fetch('/api/desktop/state').then(async r => ({ status: r.status, body: await r.json() }))`);
  assert.equal(state.status, 200, 'Renderer requests must receive the bearer header.');
  assert.equal(state.body.version, runtime.version);
  assert.ok(Array.isArray(state.body.models));
  const status = await window.webContents.executeJavaScript(`fetch('/api/status').then(r => r.status)`);
  assert.equal(status, 200);
  const origin = runtime.origin;
  const unauthenticated = await fetch(`${origin}/api/desktop/state`, { redirect: 'error' });
  assert.equal(unauthenticated.status, 401, 'The engine must reject unauthenticated requests.');
  const wrongOrigin = await fetch(`${origin}/api/desktop/state`, { headers: { Authorization: `Bearer ${runtime.token}`, Origin: 'https://example.invalid' }, redirect: 'error' });
  assert.equal(wrongOrigin.status, 403, 'The engine must reject external request origins.');
  const rendered = await window.webContents.executeJavaScript(`({ text: document.body.innerText.length, node: typeof require, tokenInDOM: document.documentElement.outerHTML.includes(${JSON.stringify(runtime.token)}) })`);
  if (!(rendered.text > 30)) {
    await delay(5000);
    const page = await window.webContents.executeJavaScript(`({ url: location.pathname, text: document.body.innerText.slice(0, 160), length: document.body.innerText.length })`);
    assert.ok(page.length > 30, `The real engine UI must render (${JSON.stringify({ ...page, consoleErrors })}).`);
  }
  assert.equal(rendered.node, 'undefined');
  assert.equal(rendered.tokenInDOM, false);
  if (process.env.ARCHIVE_SEARCH_SMOKE_SCREENSHOT) {
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const destination = path.resolve(process.env.ARCHIVE_SEARCH_SMOKE_SCREENSHOT);
    await fs.writeFile(destination, (await window.webContents.capturePage()).toPNG(), { mode: 0o600 });
  }
  if (mode === 'recovery') {
    stage('renderer-recovery');
    // Save through the actual bridge, lose the renderer, then hydrate from app-owned storage.
    for (const [key, value] of Object.entries({ dark: true, dimensions: 256, includeFrames: false })) assert.equal((await sharedShell.store.set(key, value)).ok, true);
    assert.equal((await window.webContents.executeJavaScript(`window.archiveDesktop.rebindCommand('desktop-archive','⌘⌥M')`)).ok, true);
    await sharedShell.store.flushWithin(5000);
    const liveEngine = runtime.engine.pid;
    const reloaded = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
    window.webContents.forcefullyCrashRenderer();
    await Promise.race([reloaded, delay(30_000).then(() => { throw new Error('The renderer did not reload after its crash.'); })]);
    await waitFor(async () => window.webContents.getURL() === `${runtime.origin}/` && !window.webContents.isLoading() && window.webContents.executeJavaScript(`document.documentElement.dataset.theme === 'dark'`));
    assert.equal(runtime.engine.pid, liveEngine, 'Renderer recovery must reuse the live engine.');
    const rendererRecoveredSettings = await window.webContents.executeJavaScript('window.archiveDesktop.shellState()');
    assert.equal(rendererRecoveredSettings.settings.dark, true);
    assert.equal(rendererRecoveredSettings.settings.dimensions, 256);
    assert.equal(rendererRecoveredSettings.settings.includeFrames, false);
    assert.equal(rendererRecoveredSettings.keys['desktop-archive'], '⌘⌥M');
    stage('media-import');

    // A real, synthetic WAV import tests the same authenticated popup path as Open original.
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const filename = path.join(process.env.ARCHIVE_SEARCH_SMOKE_ROOT, 'synthetic-media.wav');
    const wave = Buffer.alloc(44 + 32_000);
    wave.write('RIFF', 0); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
    wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
    wave.writeUInt32LE(16_000, 24); wave.writeUInt32LE(32_000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
    wave.write('data', 36); wave.writeUInt32LE(32_000, 40);
    await fs.writeFile(filename, wave, { mode: 0o600 });
    const preview = await fetch(`${runtime.origin}/api/desktop/import/preview`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runtime.token}`, Origin: runtime.origin }, body: JSON.stringify({ paths: [filename] }), signal: AbortSignal.timeout(30_000) });
    assert.equal(preview.ok, true); const plan = await preview.json();
    const imported = await fetch(`${runtime.origin}/api/desktop/import`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runtime.token}`, Origin: runtime.origin }, body: JSON.stringify({ confirmation_id: plan.confirmation_id }), signal: AbortSignal.timeout(30_000) });
    assert.equal(imported.ok, true); await imported.body?.cancel();
    let recording;
    await waitFor(async () => { const response = await runtime.request('/api/recordings'); const rows = await response.json(); recording = rows[0]; return !!recording; });
    await window.webContents.executeJavaScript(`window.open('/api/media/${recording.id}#t=0', '_blank')`);
    stage('media-window');
    await waitFor(async () => {
      if (mediaWindows.lastError) throw new Error(mediaWindows.lastError);
      return mediaWindows.windows.size === 1 && [...mediaWindows.windows][0].originalReady;
    });
    const media = [...mediaWindows.windows][0];
    await waitFor(async () => !media.webContents.isLoading());
    assert.equal(media.isVisible(), false);
    await waitFor(async () => media.webContents.executeJavaScript(`document.querySelector('video')?.readyState >= 1`));
    const mediaStatus = await media.webContents.executeJavaScript(`fetch('/api/media/${recording.id}', {headers:{Range:'bytes=0-63'}}).then(async r=>({status:r.status,size:(await r.arrayBuffer()).byteLength,bridge:typeof window.archiveDesktop}))`);
    assert.deepEqual(mediaStatus, { status: 206, size: 64, bridge: 'undefined' });
    mediaWindows.close();
    stage('engine-recovery');

    const first = runtime.engine;
    runtime.signalGroup(first, 'SIGKILL');
    await waitFor(async () => runtime.state.status === 'error' && window.webContents.getURL().startsWith('file:') && !window.webContents.isLoading());
    await window.webContents.executeJavaScript(`window.archiveDesktop.retryRuntime()`);
    await waitFor(async () => runtime.state.status === 'ready', 90_000);
    await waitFor(async () => window.webContents.getURL() === `${runtime.origin}/` && !window.webContents.isLoading());
    assert.notEqual(runtime.engine.pid, first.pid);
    const engineRecoveredSettings = await window.webContents.executeJavaScript('window.archiveDesktop.shellState()');
    assert.equal(engineRecoveredSettings.settings.dark, true);
    assert.equal(engineRecoveredSettings.settings.dimensions, 256);
    assert.equal(engineRecoveredSettings.settings.includeFrames, false);
    assert.equal(engineRecoveredSettings.keys['desktop-archive'], '⌘⌥M');
  }
  let journey;
  if (mode === 'journeys') { stage('journeys'); journey = await journeys.journeys({ window, runtime, sharedShell, support, root }); }
  if (mode === 'restart') { stage('restart'); journey = await journeys.restart({ window, sharedShell, support }); }
  if (mode === 'migrated-engine') { stage('migrated-engine'); journey = await journeys.migratedEngine({ runtime, support }); }
  if (mode === 'models') { stage('models'); journey = await require('./mediawell-smoke-models.cjs').models({ window, runtime, sharedShell, support, root, stage }); }
  const childPids = [...runtime.children].map(child => child.pid).filter(Boolean);
  assert.equal(window.isVisible(), false);
  return { mode, packaged, hidden: true, sandbox: true, bridge: true, runtime: runtime.state.status, authenticatedAPI: true, rejectsUnauthenticated: true, rejectsExternalOrigin: true, ...(mode === 'recovery' ? { rendererRecovery: true, durablePreferences: true, authenticatedMediaOpening: true } : {}), ...(journey ? { journey } : {}), migration: migration?.outcome, childPids };
}

module.exports = { smokeArchiveWindow };
