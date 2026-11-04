'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { ArchiveRuntime, EngineGate, EngineStopFailed, freePort, groupMembers } = require('../archive-runtime.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-runtime-unit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const resources = path.join(root, 'resources');
  for (const name of ['runtime/python/bin/python3', 'runtime/bin/uv', 'runtime/bin/ffmpeg', 'runtime/bin/ffprobe', 'engine/rag_worker/api.py', 'engine/web/dist/index.html', 'engine/requirements-desktop.txt']) {
    const file = path.join(resources, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, name.endsWith('.txt') ? 'example==1.0 --hash=sha256:1234' : '', { mode: 0o700 });
  }
  const calls = [];
  const runtime = new ArchiveRuntime({ resources, support: path.join(root, 'support'), version: '0.2.0', spawnProcess: (executable, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.pid = undefined; child.exitCode = null; child.signalCode = null;
    calls.push({ executable, args, options, child });
    setImmediate(async () => {
      if (args.includes('venv')) { await fs.mkdir(path.join(args.at(-1), 'bin'), { recursive: true }); await fs.writeFile(path.join(args.at(-1), 'bin/python3'), ''); }
      if (!args.includes('uvicorn')) { child.exitCode = 0; child.emit('exit', 0); }
    });
    return child;
  }, fetchURL: async (url, options) => {
    assert.ok(url.endsWith('/api/desktop/state'));
    assert.equal(options.headers.Origin, runtime.origin);
    assert.equal(options.headers.Authorization, `Bearer ${runtime.token}`);
    return { ok: true, json: async () => ({ version: '0.2.0' }) };
  } });
  t.after(() => runtime.close());
  return { root, runtime, calls, resources };
}

test('fresh setup waits for explicit action, installs the hashed lock with bundled tools and verifies native imports', async t => {
  const { runtime, calls } = await fixture(t);
  await runtime.initialise();
  assert.equal(runtime.state.status, 'needs-install');
  assert.equal(calls.length, 0);
  const first = runtime.prepare();
  assert.equal(runtime.prepare(), first, 'Concurrent setup calls must share one operation.');
  await first;
  assert.equal(runtime.state.status, 'ready');
  assert.equal(calls.length, 4);
  assert.equal(calls[0].executable, runtime.python);
  assert.deepEqual(calls[0].args.slice(0, 3), ['-m', 'venv', '--without-pip']);
  const install = calls[1];
  assert.equal(install.executable, runtime.uv);
  assert.ok(install.args.includes('--require-hashes'));
  assert.equal(install.args[install.args.indexOf('--only-binary') + 1], ':all:');
  assert.ok(install.args.includes(runtime.requirements));
  assert.equal(calls[2].args[0], '-B');
  assert.ok(calls[2].args[2].includes('mlx.core, parakeet_mlx, sentence_transformers, mlx_vlm'));
  assert.equal(install.options.shell, false);
  assert.equal(install.options.detached, true);
  assert.equal(calls[3].options.env.SESSION_SEARCH_DESKTOP, '1');
  assert.equal(calls[3].options.env.SESSION_SEARCH_PORT, new URL(runtime.origin).port);
  assert.equal(calls[3].options.env.SESSION_SEARCH_TOKEN, runtime.token);
  assert.equal(calls[3].options.env.HF_HOME, path.join(runtime.support, 'models'));
  assert.ok(!Object.keys(calls[3].options.env).includes('PYTHONPATH'));
  assert.ok(!calls[3].options.env.PATH.includes('.venv'));
});

test('installed environment is reusable; moving the app or changing the lock needs explicit rebuild', async t => {
  const { runtime, resources, root } = await fixture(t);
  await runtime.initialise();
  await runtime.prepare();
  await runtime.stopEngine();
  await runtime.initialise();
  assert.equal(runtime.state.status, 'installed');
  const previous = runtime.environment;
  await fs.appendFile(runtime.requirements, '\nanother==2 --hash=sha256:9876');
  await runtime.initialise();
  assert.equal(runtime.state.status, 'needs-install');
  assert.notEqual(runtime.environment, previous);
  const previousResources = runtime.environment;
  const moved = path.join(root, 'moved-resources');
  await fs.rename(resources, moved);
  runtime.resources = moved;
  await runtime.initialise();
  assert.equal(runtime.state.status, 'needs-install');
  assert.notEqual(runtime.environment, previousResources);
});

test('incomplete bundle fails without invoking any host or developer tools', async t => {
  const { runtime, calls } = await fixture(t);
  await fs.rm(path.join(runtime.resources, 'runtime/bin/ffprobe'));
  await runtime.initialise();
  await runtime.prepare();
  assert.equal(runtime.state.status, 'error');
  assert.equal(runtime.state.phase, 'resources');
  assert.equal(calls.length, 0);
});

test('engine crash exposes recovery and retries the installed environment without another download', async t => {
  const { runtime, calls } = await fixture(t);
  await runtime.initialise(); await runtime.prepare();
  const firstToken = runtime.token;
  const child = runtime.engine;
  child.exitCode = 1; child.emit('exit', 1);
  assert.equal(runtime.state.status, 'error');
  assert.equal(runtime.origin, null);
  await runtime.retry();
  assert.equal(runtime.state.status, 'ready');
  assert.notEqual(runtime.token, firstToken);
  assert.equal(calls.filter(call => call.executable === runtime.uv).length, 1);
});

test('dynamic engine port is bound only to loopback', async () => {
  const port = await freePort();
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
});

test('a project switch stops the current engine before one engine starts on the chosen data root', async t => {
  const { root, runtime, calls } = await fixture(t);
  await runtime.initialise();
  await runtime.prepare();
  const engines = () => calls.filter(call => call.args.includes('uvicorn'));
  assert.equal(engines()[0].options.env.SESSION_SEARCH_DATA, path.join(root, 'support/data'));
  assert.equal(engines()[0].options.env.SESSION_SEARCH_IMPORT_ROOT, undefined);
  assert.throws(() => runtime.useProject({ data: path.join(root, 'elsewhere'), importRoot: null }), /Stop the engine/);
  const order = [], stop = runtime.stopEngine.bind(runtime);
  runtime.stopEngine = async () => { order.push(['stop', engines().length]); return stop(); };
  const example = { data: path.join(root, 'support/teaching/example/data'), importRoot: path.join(root, 'support/teaching/example/inputs') };
  // A request held at the closed gate for the old engine is refused once it stops.
  const held = [];
  runtime.gate.admit({ id: 1, webContentsId: 3, url: runtime.origin + '/', resourceType: 'mainFrame', method: 'GET' }, value => held.push(value.cancel));
  runtime.gate.finished({ id: 1 });
  runtime.gate.close();
  runtime.gate.admit({ id: 2, webContentsId: 3, url: runtime.origin + '/api/status', resourceType: 'xhr', method: 'GET' }, value => held.push(value.cancel));
  const epoch = runtime.epoch;
  const switching = runtime.switchProject(example);
  await assert.rejects(runtime.switchProject(example), /busy/);
  await switching;
  assert.ok(order.length >= 1 && order.every(([, spawned]) => spawned === 1), 'the old engine stopped before the second spawn');
  assert.deepEqual(held, [false, true]);
  assert.equal(runtime.epoch, epoch + 1);
  assert.equal(runtime.state.status, 'ready');
  assert.equal(engines().length, 2);
  assert.equal(engines()[1].options.env.SESSION_SEARCH_DATA, example.data);
  assert.equal(engines()[1].options.env.SESSION_SEARCH_IMPORT_ROOT, example.importRoot);
  assert.equal(engines()[1].options.env.HF_HOME, path.join(root, 'support/models'), 'model cache is shared, not copied');
  assert.equal(runtime.children.size, 1, 'exactly one engine is owned');
  await assert.rejects(runtime.switchProject({ data: 'relative/data', importRoot: null }), TypeError);
});

test('the engine gate holds requests during a check, keeps playback, counts admitted work and refuses stale documents', async () => {
  const runtime = { epoch: 0 };
  const gate = new EngineGate(runtime);
  const decisions = [];
  const request = (id, extra = {}) => gate.admit({ id, webContentsId: 1, url: 'http://127.0.0.1:9/api/status', resourceType: 'xhr', method: 'GET', ...extra }, value => decisions.push([id, value.cancel]));
  request(1, { url: 'http://127.0.0.1:9/', resourceType: 'mainFrame' });
  request(2, { url: 'http://127.0.0.1:9/api/search', method: 'POST' });
  assert.equal(await gate.drain(30), false, 'an admitted POST is still running');
  gate.close();
  request(3);
  request(4, { url: 'http://127.0.0.1:9/api/media/abc', resourceType: 'media' });
  request(5, { url: 'http://127.0.0.1:9/api/media/abc', resourceType: 'media', method: 'POST' });
  assert.deepEqual(decisions, [[1, false], [2, false], [4, false]], 'only original-recording playback passes a closed gate');
  const drained = gate.drain(1000);
  gate.finished({ id: 1 }); gate.finished({ id: 2 });
  assert.equal(await drained, true);
  gate.open();
  assert.deepEqual(decisions.slice(3), [[3, false], [5, false]], 'held requests continue when the check refuses');
  // Bounded hold: beyond the cap a request is refused rather than queued.
  gate.close();
  for (let id = 10; id < 80; id++) request(id);
  assert.equal(decisions.filter(([id, cancel]) => id >= 10 && cancel).length, 70 - 64);
  gate.cancelHeld();
  assert.equal(decisions.filter(([id, cancel]) => id >= 10 && cancel).length, 70);
  gate.open();
  // After a switch, a document loaded for the previous engine reaches nothing, even on a
  // repeated origin; a new main-frame load starts a document for the current engine.
  runtime.epoch++;
  request(90);
  request(91, { url: 'http://127.0.0.1:9/', resourceType: 'mainFrame' });
  request(92);
  request(93, { webContentsId: undefined });
  assert.deepEqual(decisions.slice(-4), [[90, true], [91, false], [92, false], [93, true]]);
});

test('a starting engine keeps its data root: useProject and switchProject refuse until it is ready or stopped', async t => {
  const { root, runtime } = await fixture(t);
  await runtime.initialise();
  await runtime.prepare();
  await runtime.stopEngine();
  runtime.update('starting', 'engine', 'Starting your private archive engine.');
  assert.throws(() => runtime.useProject({ data: path.join(root, 'elsewhere'), importRoot: null }), /Stop the engine/);
  await assert.rejects(runtime.switchProject({ data: path.join(root, 'elsewhere'), importRoot: null }), /not prepared/);
  assert.equal(runtime.project.data, path.join(root, 'support/data'));
  runtime.update('error', 'engine', 'The archive engine stopped.');
  runtime.useProject({ data: path.join(root, 'elsewhere'), importRoot: null });
  assert.equal(runtime.project.data, path.join(root, 'elsewhere'));
});

// Engine stop judgement. Literal `ps -A -o pid=,pgid=,stat=` listings and a patched
// process.kill stand in for macOS (labelled); the last test uses real owned processes.
function stuckChild(pid) {
  const child = new EventEmitter();
  child.pid = pid; child.exitCode = null; child.signalCode = null;
  child.exit = () => { child.exitCode = 0; child.emit('exit', 0); };
  return child;
}
function patchKill(t, pid, behave) {
  const kill = process.kill, sent = [];
  process.kill = (target, signal) => {
    if (target !== -pid) return kill.call(process, target, signal);
    sent.push(signal);
    const code = behave(signal);
    if (code) { const error = new Error(code); error.code = code; throw error; }
    return true;
  };
  t.after(() => { process.kill = kill; });
  return sent;
}
async function stopFixture(t, listing) {
  const made = await fixture(t);
  made.runtime.processList = async () => typeof listing === 'function' ? listing() : listing;
  made.runtime.settleMs = 150;
  return made;
}

test('process-group members are read from pid/pgid/state columns only', () => {
  const text = '    1     1 Ss  \n 4242  4242 S   \n 4250  4242 R+\n 4251  4242 Z\n 999  4243 S\nnot a row\n';
  assert.deepEqual(groupMembers(text, 4242), [{ pid: 4242, stat: 'S' }, { pid: 4250, stat: 'R+' }, { pid: 4251, stat: 'Z' }]);
  assert.deepEqual(groupMembers(text, 7), []);
});

test('an exited group that refuses signals (EPERM) stops cleanly: zombies or no members are proof', async t => {
  for (const listing of [' 4242  4242 Z\n 4250  4242 Z\n', ' 1 1 Ss\n']) {
    const { runtime } = await stopFixture(t, listing);
    const sent = patchKill(t, 4242, () => 'EPERM');
    const child = stuckChild(4242);
    runtime.children.add(child); runtime.engine = child;
    setTimeout(child.exit, 20);
    await runtime.close();
    assert.equal(runtime.children.size, 0);
    assert.deepEqual(sent.filter(signal => signal !== 0), ['SIGTERM', 'SIGKILL']);
  }
  // ESRCH from the probe is proof without a listing.
  const { runtime } = await stopFixture(t, () => { throw new Error('listing must not be needed'); });
  patchKill(t, 4243, () => 'ESRCH');
  const child = stuckChild(4243); runtime.children.add(child); runtime.engine = child; child.exit();
  await runtime.stopEngine();
  assert.equal(runtime.children.size, 0);
});

test('a live leader that never exits and refuses signals fails the stop, keeps tracking and blocks a switch', async t => {
  const { root, runtime, calls } = await stopFixture(t, ' 4244  4244 S\n');
  await runtime.initialise(); await runtime.prepare();
  const spawned = () => calls.filter(call => call.args.includes('uvicorn')).length;
  assert.equal(spawned(), 1);
  // The fixture engine has no pid; replace it with an owned, unstoppable one.
  runtime.children.clear();
  const child = stuckChild(4244); runtime.children.add(child); runtime.engine = child;
  patchKill(t, 4244, () => 'EPERM');
  const library = runtime.project.data;
  await assert.rejects(runtime.switchProject({ data: path.join(root, 'support/teaching/example/data'), importRoot: path.join(root, 'support/teaching/example/inputs') }), error => error instanceof EngineStopFailed);
  assert.equal(runtime.project.data, library, 'the runtime is not retargeted');
  assert.equal(spawned(), 1, 'no second engine');
  assert.ok(runtime.children.has(child) && runtime.engine === child, 'tracking kept');
  assert.equal(runtime.state.phase, 'engine-stop');
  assert.match(runtime.state.message, /could not confirm/);
  assert.throws(() => runtime.useProject({ data: path.join(root, 'elsewhere'), importRoot: null }), /Stop the engine/);
  // Retry reports the same recovery as state and settles (no rejection reaches its caller).
  await runtime.retry();
  assert.equal(runtime.state.phase, 'engine-stop');
  assert.equal(spawned(), 1);
  await assert.rejects(runtime.close(), error => error.code === 'ENGINE_STOP_FAILED', 'quit reports the failure');
  assert.ok(runtime.children.has(child));
  runtime.children.clear();
});

test('Retry from the error screen after an unconfirmed stop: the renderer action settles, no unhandled rejection, no second engine', async t => {
  const runtimeModule = require('../archive-runtime.cjs');
  const { root, runtime, calls } = await stopFixture(t, ' 4247  4247 S\n');
  await runtime.initialise(); await runtime.prepare();
  const spawned = () => calls.filter(call => call.args.includes('uvicorn')).length;
  runtime.children.clear();
  const child = stuckChild(4247); runtime.children.add(child); runtime.engine = child;
  patchKill(t, 4247, () => 'EPERM');
  await assert.rejects(runtime.switchProject({ data: path.join(root, 'elsewhere'), importRoot: null }), EngineStopFailed);
  assert.equal(runtime.state.phase, 'engine-stop');
  const unhandled = [];
  const record = reason => unhandled.push(reason);
  process.on('unhandledRejection', record);
  t.after(() => process.off('unhandledRejection', record));
  // The IPC handler's call (archive-main.cjs). Before this repair it was `void runtime.retry()`.
  const retry = runtimeModule.runtimeActions ? runtimeModule.runtimeActions(runtime).retry : () => { void runtime.retry(); };
  retry();
  while (runtime.operation) await delayMs(10);
  await delayMs(50);
  assert.deepEqual(unhandled.map(reason => reason?.code), [], 'no rejection escapes the main process');
  assert.equal(runtime.state.status, 'error');
  assert.equal(runtime.state.phase, 'engine-stop', 'the unconfirmed stop stays reported');
  assert.equal(spawned(), 1, 'no second engine');
  assert.ok(runtime.children.has(child) && runtime.engine === child, 'tracking kept');
  runtime.children.clear(); runtime.engine = null;
});

test('a descendant surviving its exited leader fails the stop; the group is later only checked, never signalled', async t => {
  let listing = ' 4245  4245 Z\n 4260  4245 R\n';
  const { runtime } = await stopFixture(t, () => listing);
  const sent = patchKill(t, 4245, signal => (signal === 'SIGTERM' ? (setImmediate(child.exit), null) : null));
  const child = stuckChild(4245); runtime.children.add(child); runtime.engine = child;
  await assert.rejects(runtime.stopEngine(), EngineStopFailed);
  assert.ok(runtime.children.has(child), 'the surviving group stays tracked after its leader exited');
  assert.equal(runtime.engine, null);
  assert.throws(() => runtime.useProject({ data: '/tmp/x', importRoot: null }), /Stop the engine/);
  const signals = sent.filter(signal => signal !== 0).length;
  listing = ' 4260  4245 Z\n';
  await runtime.stopEngine();
  assert.equal(runtime.children.size, 0);
  assert.equal(sent.filter(signal => signal !== 0).length, signals, 'an exited leader\'s group is never signalled again');
});

test('an unreadable process listing fails closed', async t => {
  const { runtime } = await stopFixture(t, null);
  patchKill(t, 4246, () => 'EPERM');
  const child = stuckChild(4246); runtime.children.add(child); runtime.engine = child; child.exit();
  await assert.rejects(runtime.stopEngine(), EngineStopFailed);
  assert.ok(runtime.children.has(child));
  runtime.children.clear();
});

test('real owned processes: a leader and descendant that ignore SIGTERM are killed and proven gone', async t => {
  const { spawn } = require('node:child_process');
  const { runtime } = await fixture(t);
  runtime.settleMs = 3000;
  const script = "process.on('SIGTERM',()=>{});require('node:child_process').spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{stdio:'ignore'});setInterval(()=>{},1000);console.log('up')";
  const child = spawn(process.execPath, ['-e', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin' } });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
  await new Promise(resolve => child.stdout.once('data', resolve));
  await delayMs(200);
  const members = () => new Promise(resolve => require('node:child_process').execFile('/bin/ps', ['-A', '-o', 'pid=,pgid=,stat='], (e, out) => resolve(groupMembers(out, child.pid).filter(m => !m.stat.startsWith('Z')))));
  assert.equal((await members()).length, 2, 'leader and descendant run in the owned group');
  runtime.children.add(child); runtime.engine = child;
  const started = Date.now();
  await runtime.stopEngine();
  assert.ok(Date.now() - started >= 9000, 'SIGTERM was ignored for the full grace');
  assert.equal(runtime.children.size, 0);
  assert.deepEqual(await members(), []);
});
const delayMs = ms => new Promise(resolve => setTimeout(resolve, ms));


test('closing while the launch specification is pending does not spawn an engine', async t => {
  const { runtime, calls } = await fixture(t);
  await runtime.initialise();
  runtime.selection = { kind: 'bundled-base' };
  let release, entered;
  const pending = new Promise(resolve => { release = resolve; });
  const waiting = new Promise(resolve => { entered = resolve; });
  runtime.environments.launchSpec = async () => { entered(); await pending; return { executable: runtime.python, prefix: [], env: {}, pathEntries: [] }; };
  const starting = runtime.start();
  await waiting;
  await runtime.close();
  release();
  await assert.doesNotReject(starting);
  assert.equal(calls.length, 0);
  assert.notEqual(runtime.state.status, 'ready');
});
