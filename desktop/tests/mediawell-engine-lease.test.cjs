'use strict';
// Engine leases held outside the engine's process group. Real owned processes: the real
// ArchiveRuntime starts a labelled stand-in engine (fixtures/escaped_job.py) that claims
// the data root's controller lease and starts the real job supervisor in a session of its
// own with that lease inherited; the supervisor's worker holds the ingestion lease and
// ignores SIGTERM, so it lives through the supervisor's grace. Proving the engine's group
// gone therefore proves nothing about them. Remove, switch and quit must not delete,
// retarget, start or report a stop until the leases are released, and must work again
// afterwards. The example and library use the recorded fake engine.
// Every process started here is killed and proven gone in finally. Synthetic data only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { ArchiveRuntime, EngineGate } = require('../archive-runtime.cjs');
const { fixture, fakeEngine, settings, start, snapshot } = require('./fixtures/teaching-fakes.cjs');
const { python, ROOT } = require('./fixtures/legacy-support.cjs');

const STANDIN = path.join(__dirname, 'fixtures/escaped_job.py');
const VERSION = '0.3.0-alpha.1';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { if (!(pid > 0)) return false; try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
async function until(check, ms, label) {
  const deadline = Date.now() + ms;
  while (!await check()) { if (Date.now() > deadline) throw new Error(`Timed out: ${label}`); await delay(25); }
}

// One synthetic support folder with the example opened (fake engine), a real runtime and
// the processes it owns. `mode` is the stand-in worker's: 'busy', or 'idle' (job file idle).
async function harness(base, { leaseMs, mode = 'busy', project = 'example' } = {}) {
  const support = path.join(base, 'support'), proof = path.join(base, 'proof');
  await fs.mkdir(support, { mode: 0o700 });
  await fs.mkdir(proof, { mode: 0o700 });
  const visibility = settings();
  const opened = await start(support, fakeEngine().runtime, visibility);
  assert.equal((await opened.change({ action: 'open' })).project, 'example');
  const example = path.join(support, 'teaching/example'), exampleData = path.join(example, 'data');
  if (project === 'library') {
    // A legitimate committed state: the example kept open while the library is active.
    const file = path.join(support, 'teaching/state.json');
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), project: 'library' }), { mode: 0o600 });
  }
  const launches = [], standins = [];
  const standin = data => {
    const child = spawn(python(), ['-I', '-B', STANDIN, 'engine', data, proof, mode], { cwd: ROOT, env: { PATH: '/usr/bin:/bin' }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    standins.push(child);
    return child;
  };
  const runtime = new ArchiveRuntime({ resources: path.join(base, 'resources'), support, version: VERSION, ...(leaseMs ? { leaseMs } : {}),
    spawnProcess: (executable, args, options) => {
      const data = options.env.SESSION_SEARCH_DATA;
      launches.push(data);
      if (data === exampleData) return standin(data);
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.pid = undefined; child.exitCode = null; child.signalCode = null;
      return child;
    },
    fetchURL: async url => {
      const route = new URL(url).pathname, data = runtime.project.data;
      if (route === '/api/desktop/state') {
        if (data === exampleData && !fss.existsSync(path.join(proof, 'worker.pid'))) throw new Error('Not ready yet.');
        const job = JSON.parse(await fs.readFile(path.join(data, 'desktop-job.json'), 'utf8').catch(() => '{"state":"idle"}'));
        return new Response(JSON.stringify({ version: VERSION, job, models: [] }));
      }
      if (route === '/api/research/results') return new Response('[]');
      return new Response('{}');
    } });
  // Labelled test seam: the probe runs the staged bundled interpreter on this checkout.
  runtime.leaseTools = { python: python(), engine: ROOT };
  Object.assign(runtime, { identity: {}, environment: path.join(base, 'runtime-env'), venvPython: 'stand-in', engineRoot: ROOT });
  runtime.state = { status: 'installed', phase: 'installed' };
  const teaching = await start(support, runtime, visibility);
  runtime.useProject(teaching.initialProject);
  const pids = async () => ({
    supervisor: Number(await fs.readFile(path.join(proof, 'supervisor.pid'), 'utf8').catch(() => 0)),
    worker: Number(await fs.readFile(path.join(proof, 'worker.pid'), 'utf8').catch(() => 0)),
  });
  // Both escaped processes have exited and no engine lease on the example is held.
  const released = async () => { const { supervisor, worker } = await pids(); return supervisor > 0 && !alive(supervisor) && !alive(worker); };
  const watchers = [];
  async function cleanup() {
    for (const stop of watchers) await stop();
    const { supervisor, worker } = await pids();
    for (const child of standins) if (child.exitCode === null && child.signalCode === null) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    for (const pid of [supervisor, worker]) if (pid > 0 && alive(pid)) { try { process.kill(-pid, 'SIGKILL'); } catch {} }
    await until(async () => [supervisor, worker].every(pid => !pid || !alive(pid)) && standins.every(child => child.exitCode !== null || child.signalCode !== null), 10_000, 'owned processes gone');
    await runtime.close().catch(() => {});
  }
  return { support, proof, example, exampleData, runtime, teaching, launches, standin, pids, released, cleanup, watchers };
}

// Starts the stand-in engine through the runtime on the example and waits for its worker.
async function startExample(h) {
  await h.runtime.start();
  assert.equal(h.runtime.state.status, 'ready');
  assert.ok(h.runtime.engine?.pid, 'the stand-in engine runs in its own owned group');
  const { supervisor, worker } = await h.pids();
  assert.ok(alive(supervisor) && alive(worker), 'supervisor and worker run');
  // Each in a session (and group) of its own, outside the engine's group.
  const groups = await new Promise(resolve => require('node:child_process').execFile('/bin/ps', ['-o', 'pid=,pgid=', '-p', `${supervisor},${worker}`], (e, out) => resolve(out)));
  for (const pid of [supervisor, worker]) assert.match(groups, new RegExp(`^\\s*${pid}\\s+${pid}\\s*$`, 'm'), 'leads its own group');
}

// The engine crashes (SIGKILL of its leader only, as a crash would): the runtime proves its
// group gone, while the escaped supervisor starts its grace with the worker still running.
async function crash(h) {
  process.kill(h.runtime.engine.pid, 'SIGKILL');
  await until(() => h.runtime.state.status === 'error' && h.runtime.children.size === 0, 10_000, 'engine group proven gone');
  const { supervisor, worker } = await h.pids();
  assert.ok(alive(supervisor) && alive(worker), 'the escaped supervisor and worker outlive the engine group');
}

// Records whether the example's ownership record ever disappeared while either escaped
// process was still alive. Stopped by its caller, or by cleanup after a failure.
function watchDeletion(h) {
  let stopped = false, violated = false;
  const loop = (async () => {
    while (!stopped) {
      const { supervisor, worker } = await h.pids();
      if (!fss.existsSync(path.join(h.example, 'owned.json')) && (alive(supervisor) || alive(worker))) violated = true;
      await delay(10);
    }
  })();
  const stop = async () => { stopped = true; await loop; return violated; };
  h.watchers.push(stop);
  return stop;
}

test('after an engine crash, Remove refuses while the escaped supervisor holds the example: nothing deleted, retargeted or started; it works once released', async () => fixture(async base => {
  const { MESSAGES } = await import('../mediawell-teaching.mjs');
  const h = await harness(base, { leaseMs: 1000 });
  try {
    await startExample(h);
    await crash(h);
    const before = await snapshot(h.example), launched = h.launches.length;
    const deletion = watchDeletion(h);
    await assert.rejects(h.teaching.change({ action: 'remove' }), error => error.message === MESSAGES.engineStop, 'Remove must refuse while the lease is held');
    assert.deepEqual(await snapshot(h.example), before, 'the example is byte-identical');
    assert.equal(h.runtime.project.data, h.exampleData, 'not retargeted');
    assert.equal(h.launches.length, launched, 'no second engine');
    assert.equal(h.runtime.state.phase, 'engine-stop');
    assert.equal((await h.teaching.state()).example, 'open');
    assert.throws(() => h.runtime.useProject({ data: path.join(h.support, 'data'), importRoot: null }), /Stop the engine/, 'the unreleased root keeps the runtime from retargeting');
    // After the supervisor's grace it stops its worker group and releases the lease.
    await until(h.released, 15_000, 'supervisor cleanup');
    const removed = await h.teaching.change({ action: 'remove' });
    assert.equal(removed.example, 'removed');
    assert.equal(fss.existsSync(h.example), false);
    assert.equal(h.runtime.project.data, path.join(h.support, 'data'));
    assert.equal(h.runtime.state.status, 'ready', 'the library engine started only after release');
    assert.equal(await deletion(), false, 'nothing was deleted while an escaped process lived');
  } finally { await h.cleanup(); }
}));

test('after an engine crash, a switch waits for the escaped supervisor\'s bounded cleanup before it retargets or starts', async () => fixture(async base => {
  const h = await harness(base);
  try {
    await startExample(h);
    await crash(h);
    let retargetedEarly = false;
    const switched = h.runtime.switchProject({ data: path.join(h.support, 'data'), importRoot: null });
    const watch = setInterval(async () => {
      const { supervisor } = await h.pids();
      if (h.runtime.project.data !== h.exampleData && alive(supervisor)) retargetedEarly = true;
    }, 10);
    try { await switched; } finally { clearInterval(watch); }
    assert.equal(await h.released(), true, 'the switch completed only after the supervisor and worker exited');
    assert.equal(retargetedEarly, false);
    assert.equal(h.runtime.project.data, path.join(h.support, 'data'));
    assert.equal(h.runtime.state.status, 'ready');
  } finally { await h.cleanup(); }
}));

test('quit after an engine crash fails closed while the escaped supervisor holds the lease, and stops cleanly once it is released', async () => fixture(async base => {
  const h = await harness(base, { leaseMs: 1000 });
  try {
    await startExample(h);
    await crash(h);
    await assert.rejects(h.runtime.close(), error => error.code === 'ENGINE_STOP_FAILED', 'quit must not report engine-stopped while the lease is held');
    await until(h.released, 15_000, 'supervisor cleanup');
    await h.runtime.close();
  } finally { await h.cleanup(); }
}));

test('a worker still finishing after its job file says idle: Remove stops the live engine first, then waits for the lease before deleting', async () => fixture(async base => {
  const h = await harness(base, { mode: 'idle' });
  try {
    await startExample(h);
    assert.equal(JSON.parse(await fs.readFile(path.join(h.exampleData, 'desktop-job.json'), 'utf8')).state, 'idle');
    const deletion = watchDeletion(h);
    const removed = await h.teaching.change({ action: 'remove' });
    assert.equal(removed.example, 'removed');
    assert.equal(await h.released(), true);
    assert.equal(await deletion(), false, 'nothing was deleted while the supervisor or worker lived');
    assert.equal(h.runtime.project.data, path.join(h.support, 'data'));
  } finally { await h.cleanup(); }
}));

test('an inactive example held by a supervisor from an earlier MediaWell process is kept until its lease is released', async () => fixture(async base => {
  const { MESSAGES } = await import('../mediawell-teaching.mjs');
  const h = await harness(base, { leaseMs: 1000, project: 'library' });
  try {
    assert.equal(h.runtime.project.data, path.join(h.support, 'data'));
    // An engine of an earlier process: started directly, then killed; its supervisor escapes.
    const earlier = h.standin(h.exampleData);
    await until(async () => (await h.pids()).worker > 0, 15_000, 'earlier worker');
    earlier.kill('SIGKILL');
    await until(() => earlier.exitCode !== null || earlier.signalCode !== null, 5000, 'earlier engine exit');
    const before = await snapshot(h.example), deletion = watchDeletion(h);
    await assert.rejects(h.teaching.change({ action: 'remove' }), error => error.message === MESSAGES.engineStop);
    assert.deepEqual(await snapshot(h.example), before, 'the example is byte-identical');
    assert.equal(h.launches.length, 0, 'no engine started');
    await until(h.released, 15_000, 'supervisor cleanup');
    assert.equal((await h.teaching.change({ action: 'remove' })).example, 'removed');
    assert.equal(fss.existsSync(h.example), false);
    assert.equal(await deletion(), false);
  } finally { await h.cleanup(); }
}));

test('the lease probe: no lease files need no probe; an unanswered probe or a linked lease file counts as held', async () => fixture(async base => {
  const { leasesReleased } = require('../mediawell-lease.cjs');
  const data = path.join(base, 'data'), broken = { python: path.join(base, 'missing/python3'), engine: ROOT };
  await fs.mkdir(data, { mode: 0o700 });
  assert.equal(await leasesReleased(data, broken, { waitMs: 0 }), true, 'nothing was ever opened');
  await fs.writeFile(path.join(data, 'desktop-controller.lock'), '', { mode: 0o600 });
  assert.equal(await leasesReleased(data, broken, { waitMs: 0 }), false, 'an interpreter that cannot run proves nothing');
  assert.equal(await leasesReleased(data, { python: python(), engine: ROOT }, { waitMs: 0 }), true, 'a lease file nobody holds');
  await fs.rm(path.join(data, 'desktop-controller.lock'));
  await fs.symlink(path.join(base, 'elsewhere.lock'), path.join(data, 'ingestion.lock'));
  assert.equal(await leasesReleased(data, { python: python(), engine: ROOT }, { waitMs: 0 }), false, 'a linked lease file is never followed');
  assert.equal(await fs.lstat(path.join(base, 'elsewhere.lock')).catch(() => null), null, 'the probe created nothing');
}));

test('Remove example deletes nothing, starts no engine and keeps tracking when the example engine cannot be stopped', async t => fixture(async support => {
  const { MESSAGES } = await import('../mediawell-teaching.mjs');
  const fake = fakeEngine(), visibility = settings();
  const opened = await start(support, fake.runtime, visibility);
  assert.equal((await opened.change({ action: 'open' })).project, 'example');
  const example = path.join(support, 'teaching/example');
  const before = await snapshot(example);

  const spawned = [];
  const runtime = new ArchiveRuntime({ resources: path.join(support, 'resources'), support, version: '0.3.0-alpha.1',
    spawnProcess: (...args) => { spawned.push(args); throw new Error('no engine may start'); },
    processList: async () => ' 4301  4301 S\n', settleMs: 100 });
  runtime.identity = {};
  runtime.state = { status: 'ready', phase: 'ready' };
  runtime.project = { data: path.join(example, 'data'), importRoot: path.join(example, 'inputs') };
  runtime.request = (route, options) => fake.runtime.request(route, options);
  const engine = new EventEmitter();
  engine.pid = 4301; engine.exitCode = null; engine.signalCode = null;
  runtime.engine = engine; runtime.children.add(engine);
  const kill = process.kill;
  process.kill = (pid, signal) => { if (pid === -4301) { const error = new Error('EPERM'); error.code = 'EPERM'; throw error; } return kill.call(process, pid, signal); };
  t.after(() => { process.kill = kill; });
  assert.ok(runtime.gate instanceof EngineGate);

  const teaching = await start(support, runtime, visibility);
  await assert.rejects(teaching.change({ action: 'remove' }), error => error.message === MESSAGES.engineStop);
  assert.deepEqual(await snapshot(example), before, 'the example folder is byte-identical');
  assert.deepEqual(runtime.project, { data: path.join(example, 'data'), importRoot: path.join(example, 'inputs') }, 'still pointed at the running example');
  assert.deepEqual(spawned, [], 'no second engine');
  assert.ok(runtime.children.has(engine) && runtime.engine === engine, 'the engine stays tracked');
  const state = await teaching.state();
  assert.equal(state.example, 'open');
  // Once the group is proven gone, the runtime stops tracking it and may switch again.
  runtime.processList = async () => ' 4301  4301 Z\n';
  await runtime.stopEngine();
  assert.equal(runtime.children.size, 0);
}));
