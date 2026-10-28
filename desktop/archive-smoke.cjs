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

const MODES = ['bootstrap', 'engine', 'recovery', 'journeys', 'restart', 'migration', 'migrated-engine', 'models', 'runtime-setup', 'runtime-setup-restart'];
// The exact bridge the renderer may hold (archive-preload.cjs); any other name is a failure.
const BRIDGE = ['chooseSources', 'commandContext', 'frameCommand', 'onCommand', 'onShellChanged', 'openSettings', 'prepareRuntime', 'rebindCommand', 'retryRuntime', 'runtimeSetup', 'runtimeStatus', 'saveExport', 'saveResearch', 'shellState', 'teaching', 'version'];
const SETUP_BRIDGE = ['activate', 'begin', 'cancel', 'discard', 'inspect', 'onChanged', 'pause', 'recheck', 'resume', 'state'];

// Loopback and local sockets only; mDNSResponder (DNS) is denied too.
const NETWORK_PROFILE = '(version 1)(allow default)(deny network*)(allow network-bind (local ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))' +
  '(allow network* (local unix-socket))(allow network* (remote unix-socket))(deny network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))';
// Probe run by the bundled interpreter under the profile: loopback works, anything else is refused.
const NETWORK_PROBE = `import socket
server = socket.socket(); server.bind(("127.0.0.1", 0)); server.listen(1)
client = socket.create_connection(server.getsockname(), timeout=3); client.close()
try:
    socket.create_connection(("93.184.216.34", 443), timeout=3)
except OSError as error:
    print("denied", error.errno)
else:
    raise SystemExit("outside network was reachable")
try:
    socket.getaddrinfo("example.com", 443)
except OSError:
    print("dns-denied")
else:
    raise SystemExit("dns was reachable")
`;

// Starts everything the runtime spawns (its engine, health checks and lease probes) under
// NETWORK_PROFILE, after proving with the bundled interpreter that the profile denies the
// network and allows loopback. A failed control fails the run; there is no unsandboxed fallback.
async function denyNetwork(runtime) {
  const { spawn, execFile } = require('node:child_process');
  const out = await new Promise((resolve, reject) => execFile('/usr/bin/sandbox-exec', ['-p', NETWORK_PROFILE, runtime.python, '-I', '-B', '-X', 'pycache_prefix=/dev/null', '-c', NETWORK_PROBE], { timeout: 30_000, env: { PATH: '/usr/bin:/bin' } }, (error, stdout, stderr) => (error ? reject(new Error(`The offline control failed: ${String(stderr || error.message).slice(0, 200)}`)) : resolve(stdout))));
  assert.match(out, /denied \d+/);
  assert.match(out, /dns-denied/);
  runtime.spawnProcess = (executable, args, options) => spawn('/usr/bin/sandbox-exec', ['-p', NETWORK_PROFILE, executable, ...args], options);
  return { offline: true, control: out.trim().split('\n') };
}

// The bundled basic engine opens the Library with no download: it is selected at startup,
// nothing has started before the app starts it, and the app then starts it by itself exactly
// as archive-main.cjs does for an installed runtime (`await runtime.start()`), without any
// press of a setup button. `expect` is the environment this launch must select.
async function startLikeTheApp({ window, runtime, support, expect }) {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  assert.equal(runtime.state.status, 'installed', `The ${expect.kind} runtime must be ready to start without a download.`);
  assert.equal(runtime.selection?.kind, expect.kind);
  assert.ok(runtime.selection.groups.includes('base'), 'Every selected runtime includes the base group.');
  if (expect.groups) for (const group of expect.groups) assert.ok(runtime.selection.groups.includes(group), `The selected runtime includes ${group}.`);
  assert.equal(runtime.children.size, 0, 'Nothing runs before the app starts the engine.');
  await runtime.start();
  assert.equal(runtime.state.status, 'ready', `The engine must start from the ${expect.kind} runtime (${runtime.state.error || runtime.state.message}).`);
  await waitFor(async () => window.webContents.getURL() === `${runtime.origin}/` && !window.webContents.isLoading());
  // Library first: no setup page, no setup button, and no package installed or fetched.
  const page = await window.webContents.executeJavaScript(`({ title: document.title, setupButton: !!document.getElementById('prepare-runtime'), rows: document.querySelectorAll('.recording-row').length })`);
  assert.notEqual(page.title, 'MediaWell | Prepare this Mac');
  assert.equal(page.setupButton, false);
  const entries = async folder => (await fs.readdir(path.join(support, folder)).catch(() => [])).filter(name => !name.startsWith('.'));
  const environments = (await entries('runtime')).filter(name => /^\d+\.\d+\.\d+.*-[0-9a-f]{16}$/.test(name));
  assert.deepEqual(environments, [], 'No full runtime environment was installed.');
  if (expect.kind === 'bundled-base') assert.deepEqual(await entries('cache/uv'), [], 'No package was downloaded or cached.');
  assert.equal(runtime.environmentState().kind, expect.kind);
  return { selection: runtime.environmentState(), library: page.rows, setupPage: false, downloadedPackages: false };
}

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
    setupBridge: Object.keys(window.archiveDesktop.runtimeSetup || {}).sort(),
    setupButton: !!document.getElementById('prepare-runtime'),
  }))()`);
  // The bootstrap page is the transient first screen (archive-main.cjs loads it, then starts
  // the engine); its static title and mark are checked before the engine starts.
  assert.equal(result.title, 'MediaWell | Prepare this Mac');
  assert.equal(result.mark, 64, 'The MediaWell mark renders on the bootstrap page.');
  assert.equal(result.node, 'undefined');
  assert.equal(result.process, 'undefined');
  assert.equal(result.version, runtime.version);
  assert.deepEqual(result.bridge, BRIDGE);
  assert.deepEqual(result.setupBridge, SETUP_BRIDGE, 'The processing setup bridge is exactly the typed operations.');
  assert.equal(result.setupButton, true);
  if (mode === 'migration') {
    stage('migration');
    const copied = await journeys.migration({ sharedShell, support, migration });
    assert.equal(runtime.children.size, 0, 'A migration starts no runtime work.');
    return { mode, packaged, hidden: true, migration: copied };
  }
  stage('start');
  const network = process.env.ARCHIVE_SEARCH_SMOKE_OFFLINE === '1' ? await denyNetwork(runtime) : { offline: false };
  const staged = mode === 'runtime-setup-restart';
  const base = await startLikeTheApp({ window, runtime, support, expect: staged ? { kind: 'staged', groups: ['local_search'] } : { kind: 'bundled-base', groups: ['base'] } });
  if (mode === 'bootstrap') {
    const readiness = await window.webContents.executeJavaScript(`fetch('/api/desktop/state').then(r => r.json()).then(s => ({ processing: s.processing_ready, packages: Object.fromEntries(s.models.map(m => [m.id, m.packages_ready])) }))`);
    assert.deepEqual(readiness, { processing: false, packages: { embedding: false, transcription: false, generation: false } }, 'The basic engine holds no optional packages.');
    return { mode, packaged, hidden: true, sandbox: true, bridge: true, runtime: runtime.state.status, base, network, readiness, migration: migration?.outcome, childPids: [...runtime.children].map(child => child.pid).filter(Boolean) };
  }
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
  if (mode === 'runtime-setup') { stage('runtime-setup'); journey = await require('./mediawell-smoke-runtime-setup.cjs').runtimeSetup({ window, runtime, support, root, stage }); }
  if (mode === 'runtime-setup-restart') { stage('runtime-setup-restart'); journey = await require('./mediawell-smoke-runtime-setup.cjs').restart({ window, runtime, support, stage }); }
  if (mode === 'models') {
    // The model journey needs every optional package; the basic engine has none, so the
    // three roles are prepared and activated through the same bridge and CLI first.
    stage('models-packages');
    const setup = require('./mediawell-smoke-runtime-setup.cjs');
    const prepared = await setup.prepareAndActivate({ t: setup.toolkit({ window, runtime, support }), window, runtime, support, roles: setup.ROLES, stage });
    journey = { packages: prepared.report, ...(await require('./mediawell-smoke-models.cjs').models({ window, runtime, sharedShell, support, root, stage })) };
  }
  const childPids = [...runtime.children].map(child => child.pid).filter(Boolean);
  assert.equal(window.isVisible(), false);
  return { mode, packaged, hidden: true, sandbox: true, bridge: true, runtime: runtime.state.status, base, network, authenticatedAPI: true, rejectsUnauthenticated: true, rejectsExternalOrigin: true, ...(mode === 'recovery' ? { rendererRecovery: true, durablePreferences: true, authenticatedMediaOpening: true } : {}), ...(journey ? { journey } : {}), migration: migration?.outcome, childPids };
}

module.exports = { smokeArchiveWindow, MODES, BRIDGE, SETUP_BRIDGE, NETWORK_PROFILE };
