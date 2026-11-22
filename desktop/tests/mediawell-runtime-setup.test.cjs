'use strict';
// The processing-setup backend end to end with synthetic wheels: plan review and
// acknowledgement, real staged preparation (bundled uv and Python), idle activation and
// recovery. The archive engine is a recorded fake (spawn/fetch stand-ins) so busy work,
// an unprovable stop and a failed start can be produced exactly; the real-engine proof
// is mediawell-runtime-engine.test.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { ArchiveRuntime } = require('../archive-runtime.cjs');
const { RuntimeEnvironments } = require('../mediawell-runtime-environments.cjs');
const fss = require('node:fs');
const { scratch, buildWheel, manifestOf, transportOf, root, beforeRuntimeWrite, facts } = require('./fixtures/runtime-wheels.cjs');
const { writeCatalogue } = require('./fixtures/runtime-wheels.cjs');

const bundled = path.join(root, 'desktop/resources/runtime');
const tools = { python: path.join(bundled, 'python/bin/python3'), uv: path.join(bundled, 'bin/uv') };
const computer = async () => ({ os: 'darwin', architecture: 'arm64', osVersion: '26.5', pythonAbi: 'cp312', backends: ['cpu', 'mlx'], memoryBytes: 17179869184, memoryPressure: 'normal', libraryAvailable: true });
const models = { embedding: { repo: 'fixture/embedding', revision: 'a'.repeat(40), licence: 'CC0-1.0', files: ['model.safetensors'] } };

async function harness(t, { refuse = () => false, engineState = () => ({ job: { state: 'idle' }, models: [] }), settings = { inference_mode: 'local' }, vaultTasks = null, includeGeneration = false } = {}) {
  const dir = await scratch(t, 'rs-');
  const resources = path.join(dir, 'resources'), support = path.join(dir, 'support');
  // Runtime records are written by the bundled interpreter: the repository's, linked.
  await fs.mkdir(path.join(resources, 'runtime'), { recursive: true });
  await fs.symlink(path.dirname(path.dirname(tools.python)), path.join(resources, 'runtime/python'));
  for (const name of ['runtime/bin/uv', 'runtime/bin/ffmpeg', 'runtime/bin/ffprobe', 'engine/rag_worker/api.py', 'engine/web/dist/index.html']) {
    await fs.mkdir(path.dirname(path.join(resources, name)), { recursive: true });
    await fs.writeFile(path.join(resources, name), '', { mode: 0o700 });
  }
  await fs.writeFile(path.join(resources, 'engine/requirements-desktop.txt'), 'example==1.0 --hash=sha256:1234');
  await fs.copyFile(path.join(bundled, 'manifest-runtime.json'), path.join(resources, 'runtime/manifest-runtime.json'));
  const wheels = path.join(dir, 'wheels');
  const base = await buildWheel(wheels, { name: 'mw-fixture-base', module: 'mw_fixture_base' });
  const search = await buildWheel(wheels, { name: 'mw-fixture-search', module: 'mw_fixture_search' });
  const generation = includeGeneration ? await buildWheel(wheels, { name: 'mw-fixture-generation', module: 'mw_fixture_generation' }) : null;
  const manifest = manifestOf({ base: [base], local_search: [search], ...(generation ? { local_generation: [generation] } : {}) });
  const catalogueModels = generation ? { ...models, generation: { repo: 'fixture/generation', revision: 'b'.repeat(40), files: ['model.safetensors'] } } : models;
  await writeCatalogue(resources, manifest, catalogueModels);
  // The bundled basic engine: a synthetic folder with a real manifest.
  const { pythonIdentity } = require('../mediawell-runtime-environments.cjs');
  const python = await pythonIdentity(resources);
  const baseFolder = path.join(resources, 'runtime/base-engine');
  await fs.mkdir(path.join(baseFolder, 'boot'), { recursive: true });
  await fs.writeFile(path.join(baseFolder, 'boot/sitecustomize.py'), '# boot\n');
  const { createHash } = require('node:crypto');
  await fs.writeFile(path.join(baseFolder, 'manifest-base-engine.json'), JSON.stringify({ format: 'mediawell-base-engine/1', target: manifest.target, engine_contract: 'archive-search/1', python, groups: ['base'],
    artifacts: [{ name: base.name, version: base.version, sha256: base.sha256 }], files: { 'boot/sitecustomize.py': { sha256: createHash('sha256').update('# boot\n').digest('hex'), bytes: 7 } } }));
  const calls = [];
  const runtime = new ArchiveRuntime({ resources, support, version: '0.3.0', settleMs: 50, leaseMs: 0, spawnProcess: (executable, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.pid = undefined; child.exitCode = null; child.signalCode = null;
    calls.push({ executable, args, options, child });
    setImmediate(() => { if (refuse(options.env)) { child.exitCode = 3; child.emit('exit', 3); } });
    return child;
  }, fetchURL: async url => {
    const engine = calls.at(-1);
    if (!engine || refuse(engine.options.env)) throw new Error('refused');
    const route = new URL(url).pathname;
    const body = route === '/api/desktop/state' ? { version: '0.3.0', ...engineState() } : route === '/api/research/results' ? [] : {};
    return new Response(JSON.stringify(body), { status: 200 });
  } });
  runtime.released = async () => true;
  t.after(() => runtime.close());
  await runtime.initialise();
  await runtime.start();
  const values = { ...settings };
  const transport = transportOf(generation ? [base, search, generation] : [base, search]);
  const { createRuntimeSetup } = await import('../mediawell-runtime-setup.mjs');
  const setup = await createRuntimeSetup({ runtime, support, resources, settings: () => values, catalogue: { manifest, models: catalogueModels }, transport, measure: { computer },
    preparation: { ...tools, groupImports: { base: ['mw_fixture_base'], local_search: ['mw_fixture_search'], local_generation: ['mw_fixture_generation'] } }, ...(vaultTasks ? { vaultTasks } : {}) });
  t.after(() => setup.close());
  const call = request => setup.dispatch(request);
  const settle = async job => {
    for (let i = 0; i < 400; i++) {
      const found = (await call({ operation: 'state' })).jobs.find(j => j.job === job);
      if (found && !['queued', 'checking', 'downloading', 'measuring', 'installing', 'testing', 'recording'].includes(found.state)) return found;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('preparation did not settle');
  };
  const prepared = async (roles = ['embedding']) => {
    const plan = await call({ operation: 'inspect', roles });
    const progress = await call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge });
    assert.equal((await settle(progress.job)).state, 'verified');
    return { plan, job: progress.job };
  };
  const engines = () => calls.filter(c => c.args.includes('uvicorn'));
  return { dir, support, resources, runtime, setup, call, settle, prepared, values, transport, engines, base, search, environments: new RuntimeEnvironments({ resources, support }) };
}

test('a role that Settings sends elsewhere adds no package group, and nothing beyond base is prepared', async t => {
  const h = await harness(t, { settings: { inference_mode: 'local', embedding_route: 'worker' } });
  const plan = await h.call({ operation: 'inspect', roles: ['embedding'] });
  assert.deepEqual(plan.groups, ['base']);
  assert.equal(plan.nothingToPrepare, true);
  assert.equal(plan.canBegin, false);
  assert.equal(plan.roles.embedding.state, 'settings-destination');
  assert.deepEqual(Object.keys(plan.models), []);
  await assert.rejects(h.call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge }), { code: 'nothing' });
  assert.equal(h.transport.calls.length, 0);
});

test('begin recomputes the plan: a stale review, missing acknowledgement or invented handle starts nothing', async t => {
  const h = await harness(t);
  const plan = await h.call({ operation: 'inspect', roles: ['embedding'] });
  assert.equal(plan.ready, false);
  assert.equal(plan.canBegin, true);
  assert.deepEqual(plan.groups, ['base', 'local_search']);
  for (const code of ['memory-unqualified', 'model-manifest-unknown', 'installed-size-unknown', 'peak-size-unknown']) assert.ok(plan.acknowledge.includes(code), code);
  assert.equal(plan.models.embedding.preparation, 'Downloaded separately after accepting its licence in Models.');
  assert.ok(!JSON.stringify(plan).includes(h.support), 'no local path reaches the renderer');
  await assert.rejects(h.call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge.slice(1) }), { code: 'acknowledge' });
  await assert.rejects(h.call({ operation: 'begin', plan: 'f'.repeat(32), review: plan.review, acknowledge: plan.acknowledge }), { code: 'planUnknown' });
  await assert.rejects(h.call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge, roles: ['embedding'] }), TypeError, 'unexpected fields are refused');
  await assert.rejects(h.call({ operation: 'inspect', roles: ['../embedding'] }), TypeError);
  h.values.embedding_route = 'worker';
  const refused = await h.call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge }).catch(e => e);
  assert.equal(refused.code, 'planChanged');
  assert.notEqual(refused.detail.plan.review, plan.review);
  assert.deepEqual(refused.detail.plan.groups, ['base'], 'the new plan follows the changed Settings');
  assert.equal(h.transport.calls.length, 0);
  assert.equal((await h.call({ operation: 'state' })).jobs.length, 0);
});

test('a prepared environment activates at an idle boundary; the previous one is recorded and kept', async t => {
  const h = await harness(t);
  const { job } = await h.prepared();
  assert.equal(h.runtime.environmentState().kind, 'bundled-base', 'preparation never switches the running engine');
  const outcome = await h.call({ operation: 'activate', job });
  assert.equal(outcome.outcome, 'activated');
  assert.equal(h.runtime.state.status, 'ready');
  assert.deepEqual(h.runtime.environmentState().groups, ['base', 'local_search']);
  assert.equal(h.engines().length, 2, 'one engine stopped, exactly one started');
  assert.ok(h.engines()[1].options.env.PYTHONPATH.includes(job));
  const record = await h.environments.readRecord();
  assert.equal(record.active.id, job);
  assert.equal(record.previous.kind, 'bundled-base');
  assert.equal(record.pending, null);
  await assert.rejects(h.call({ operation: 'discard', job }), { code: 'referenced' });
  await assert.rejects(h.call({ operation: 'cancel', job }), { code: 'referenced' });
  // A second plan for the same role is already covered by the running engine.
  const again = await h.call({ operation: 'inspect', roles: ['embedding'] });
  assert.equal(again.alreadyActive, true);
  assert.equal(again.packages.reusedBytes, h.base.download_bytes + h.search.download_bytes, 'verified owned wheels are planned as reuse');
});

test('preparing a new capability keeps active groups and an older stage cannot drop them', async t => {
  const h = await harness(t, { includeGeneration: true });
  const older = await h.prepared(['generation']);
  assert.deepEqual(older.plan.groups, ['base', 'local_generation']);
  const search = await h.prepared();
  assert.equal((await h.call({ operation: 'activate', job: search.job })).outcome, 'activated');

  const before = await h.environments.readRecord();
  const engineCount = h.engines().length;
  await assert.rejects(h.call({ operation: 'activate', job: older.job }), { code: 'requirementsChanged' });
  assert.deepEqual(await h.environments.readRecord(), before, 'the activation record is untouched');
  assert.equal(h.engines().length, engineCount, 'no engine was replaced');
  assert.equal(h.runtime.environmentState().environment, search.job);

  const plan = await h.call({ operation: 'inspect', roles: ['generation'] });
  assert.deepEqual(plan.groups, ['base', 'local_generation', 'local_search']);
  assert.deepEqual(Object.keys(plan.roles), ['generation']);
  assert.ok(plan.packages.components.some(component => component.name === h.search.name && component.reused), 'the installed search wheel is kept as verified reuse');
  const combined = await h.call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge });
  assert.equal((await h.settle(combined.job)).state, 'verified');
  assert.equal((await h.call({ operation: 'activate', job: combined.job })).outcome, 'activated');
  assert.deepEqual(h.runtime.environmentState().groups, plan.groups);
});

test('a vault task prepares its own packages: the record keeps the task, a new version stops activation, cancel keeps downloads', async t => {
  // Main's task authority, as mediawell-tasks.mjs preparationTask answers it; the grant is held throughout.
  const VAULT = '1'.repeat(32), TASK = 'f'.repeat(16);
  const task = { id: TASK, version: 1, model: { source: 'multiwell', id: 'embedding' } };
  const h = await harness(t, { vaultTasks: { preparationTask: async (vaultId, taskId) => {
    if (vaultId !== VAULT || taskId !== TASK) throw new Error('This vault is not open.');
    return { task: { ...task, label: `${TASK}.${task.version}` }, held: () => true };
  } } });
  await assert.rejects(h.call({ operation: 'inspect', vaultTask: { vaultId: VAULT, taskId: TASK }, roles: ['embedding'] }), TypeError, 'roles never come with a vault task');
  const plan = await h.call({ operation: 'inspect', vaultTask: { vaultId: VAULT, taskId: TASK } });
  assert.deepEqual(plan.vaultTask, { vaultId: VAULT, taskId: TASK, version: 1, label: `${TASK}.1`, roles: ['embedding'] });
  assert.deepEqual(plan.groups, ['base', 'local_search']);
  assert.equal(plan.packages.downloadBytes, plan.packages.components.reduce((n, c) => n + (c.reused ? 0 : c.bytes), 0), 'exact bytes, from the plan');
  await assert.rejects(h.call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge.filter(code => code !== 'prepare-for-task') }), { code: 'acknowledge' });
  const progress = await h.call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge });
  assert.deepEqual(progress.vaultTask, plan.vaultTask);
  assert.equal((await h.settle(progress.job)).state, 'verified');
  // The binding survives the preparation's own record, read back from disk.
  const record = await h.setup.preparation.load(progress.job);
  assert.equal(record.vaultTask.taskId, TASK);
  assert.deepEqual((await h.call({ operation: 'state' })).jobs.find(j => j.job === progress.job).vaultTask, plan.vaultTask);
  task.version = 2;
  await assert.rejects(h.call({ operation: 'activate', job: progress.job }), { code: 'taskChanged' });
  assert.equal(h.engines().length, 1, 'nothing was switched');
  task.version = 1;
  record.state = 'paused';
  await h.setup.preparation.save(record);
  assert.deepEqual(await h.call({ operation: 'cancel', job: progress.job }), { removed: false, retained: ['downloaded packages'] });
});

test('activation refuses while a dialog, request or engine job is running, and switches nothing', async t => {
  let job = 'importing';
  const h = await harness(t, { engineState: () => ({ job: { state: job }, models: [] }) });
  const { job: id } = await h.prepared();
  await assert.rejects(h.call({ operation: 'activate', job: id }), error => error.code === 'work' && /Pause or finish the current import/.test(error.message));
  assert.equal(h.runtime.gate.closed, false, 'the request gate reopens after a refusal');
  job = 'idle';
  let release;
  const dialog = h.setup.lease.guard(() => new Promise(resolve => { release = resolve; }));
  await assert.rejects(h.call({ operation: 'activate', job: id }), { code: 'native-work' });
  release(); await dialog;
  h.runtime.gate.inFlight.set(99, h.runtime.epoch);
  await assert.rejects(h.call({ operation: 'activate', job: id }), { code: 'requests' });
  h.runtime.gate.inFlight.clear();
  assert.equal(h.engines().length, 1);
  assert.equal(h.runtime.environmentState().kind, 'bundled-base');
  assert.equal((await h.environments.readRecord())?.pending ?? null, null);
  // While an activation holds the boundary, a dialog or content command is refused.
  let inside;
  const original = h.runtime.activateEnvironment.bind(h.runtime);
  h.runtime.activateEnvironment = async (...args) => { inside = await h.setup.lease.guard(async () => 'ran').catch(e => e.code); return original(...args); };
  assert.equal((await h.call({ operation: 'activate', job: id })).outcome, 'activated');
  assert.equal(inside, 'busy');
});

test('an unproven engine stop refuses activation without switching, deleting or confirming anything', async t => {
  const h = await harness(t);
  const { job } = await h.prepared();
  const stop = h.runtime.stopEngine.bind(h.runtime);
  h.runtime.stopEngine = async () => { const error = new Error('unproven'); error.code = 'ENGINE_STOP_FAILED'; throw error; };
  await assert.rejects(h.call({ operation: 'activate', job }), { code: 'engineStop' });
  assert.equal(h.runtime.environmentState().kind, 'bundled-base');
  assert.equal(h.engines().length, 1, 'no second engine');
  const record = await h.environments.readRecord();
  assert.equal(record.pending, null);
  assert.equal(record.active.kind, 'bundled-base');
  assert.ok(record.receipts.some(r => r.event === 'activation-refused' && r.reason === 'engine-stop'));
  assert.equal((await h.call({ operation: 'state' })).jobs[0].state, 'verified', 'the prepared runtime is kept for a later attempt');
  h.runtime.stopEngine = stop;
});

test('a prepared environment that fails to start restores the previous runtime and is kept, not used', async t => {
  let job;
  const h = await harness(t, { refuse: env => Boolean(job) && String(env.PYTHONPATH).includes(job) });
  ({ job } = await h.prepared());
  const outcome = await h.call({ operation: 'activate', job });
  assert.equal(outcome.outcome, 'recovered');
  assert.equal(h.runtime.state.status, 'ready');
  assert.equal(h.runtime.environmentState().kind, 'bundled-base');
  assert.equal(h.engines().length, 3, 'old stopped, prepared failed, previous restarted');
  const record = await h.environments.readRecord();
  assert.equal(record.active.kind, 'bundled-base');
  assert.equal(record.failed.id, job);
  const state = await h.call({ operation: 'state' });
  assert.equal(state.jobs[0].state, 'failed');
  assert.equal(state.jobs[0].code, 'start-failed');
  await assert.doesNotReject(fs.access(path.join(h.support, 'runtime/environments', job, 'environment.json')), 'kept for inspection');
});

test('a prepared environment changed after verification is never activated', async t => {
  const h = await harness(t);
  const { job } = await h.prepared();
  await fs.appendFile(path.join(h.support, 'runtime/environments', job, 'environment/site-packages/mw_fixture_search/__init__.py'), '# changed\n');
  await assert.rejects(h.call({ operation: 'activate', job }), { code: 'changed' });
  assert.equal(h.engines().length, 1);
});

test('resume refuses when Settings no longer send the role here; a fresh plan reuses verified wheels', async t => {
  const h = await harness(t);
  const plan = await h.call({ operation: 'inspect', roles: ['embedding'] });
  const progress = await h.call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge });
  await h.settle(progress.job);
  // Pretend it was paused before installation, then Settings changed.
  const record = await h.setup.preparation.load(progress.job);
  record.state = 'paused';
  await h.setup.preparation.save(record);
  h.values.embedding_route = 'worker';
  await assert.rejects(h.call({ operation: 'resume', job: progress.job }), { code: 'requirementsChanged' });
  h.values.embedding_route = 'local';
  assert.equal((await h.call({ operation: 'resume', job: progress.job })).job, progress.job);
  assert.equal((await h.settle(progress.job)).state, 'verified');
  assert.equal(h.transport.calls.length, 2, 'resume rehashed and reused both wheels');
  await assert.rejects(h.call({ operation: 'resume', job: 'e'.repeat(32) }), { code: 'jobUnknown' });
});

test('with Get started records, activation holds their switch boundary in both directions', async () => {
  const { fixture, fakeEngine, settings, start } = require('./fixtures/teaching-fakes.cjs');
  await fixture(async support => {
    const { runtime } = fakeEngine();
    const teaching = await start(support, runtime, settings());
    const { createRuntimeLease } = await import('../mediawell-runtime-setup.mjs');
    const { MESSAGES } = await import('../mediawell-teaching.mjs');
    const lease = createRuntimeLease({ runtime, teaching });
    let release;
    const dialog = lease.guard(() => new Promise(resolve => { release = resolve; }));
    await assert.rejects(lease.exclusive(async () => 'switched'), { code: 'native-work' });
    release(); await dialog;
    runtime.job = 'importing';
    await assert.rejects(lease.exclusive(async () => 'switched'), error => error.code === 'work' && error.message === MESSAGES.job);
    assert.equal(runtime.gate.closed, false);
    runtime.job = 'idle';
    let during;
    assert.equal(await lease.exclusive(async () => {
      assert.equal(runtime.gate.closed, true, 'renderer requests are held during the switch');
      during = { open: await teaching.change({ action: 'open' }).catch(e => e.message), guard: await teaching.guard(async () => 'ran').catch(e => e.message), lease: await lease.guard(async () => 'ran').catch(e => e.code) };
      return 'switched';
    }), 'switched');
    assert.deepEqual(during, { open: MESSAGES.busy, guard: MESSAGES.busy, lease: 'busy' });
    assert.equal(runtime.gate.closed, false);
    assert.equal(await lease.guard(async () => 'ran'), 'ran');
  });
});

test('headless content access offers the same setup operations, outside the content lease', async t => {
  const h = await harness(t);
  const { contentDispatch } = await import('../mediawell-content.mjs');
  const { parseContentArgs } = await import('../mediawell-content-cli.mjs');
  const request = parseContentArgs(['runtime-setup', 'inspect', '--role', 'embedding', '--json']);
  const plan = await contentDispatch(h.runtime, h.support, request, null, h.setup);
  assert.equal(plan.canBegin, true);
  const begun = await contentDispatch(h.runtime, h.support, parseContentArgs(['runtime-setup', 'begin', plan.plan, '--review', plan.review, ...plan.acknowledge.flatMap(code => ['--acknowledge', code])]), null, h.setup);
  assert.equal((await h.settle(begun.job)).state, 'verified');
  const outcome = await contentDispatch(h.runtime, h.support, parseContentArgs(['runtime-setup', 'activate', begun.job, '--agent', 'unit-agent']), null, h.setup);
  assert.equal(outcome.outcome, 'activated', 'an agent activation is not blocked by its own content lease');
  await assert.rejects(contentDispatch(h.runtime, h.support, { action: 'runtime-setup', input: { operation: 'inspect', roles: ['embedding'], path: '/tmp' } }, null, h.setup), TypeError);
  assert.throws(() => parseContentArgs(['runtime-setup', 'inspect', '--path', '/tmp']), /Invalid runtime setup option/);
  await assert.rejects(contentDispatch(h.runtime, h.support, request, null, null), /unavailable/);
  // Refusals keep their code and the fresh plan across the socket (and IPC): returned as values.
  const stale = await contentDispatch(h.runtime, h.support, parseContentArgs(['runtime-setup', 'inspect', '--role', 'embedding']), null, h.setup);
  h.values.embedding_route = 'worker';
  const refusal = await contentDispatch(h.runtime, h.support, parseContentArgs(['runtime-setup', 'begin', stale.plan, '--review', stale.review, ...stale.acknowledge.flatMap(code => ['--acknowledge', code])]), null, h.setup);
  assert.equal(refusal.refused.code, 'planChanged');
  assert.deepEqual(refusal.refused.plan.groups, ['base']);
  assert.equal(JSON.parse(JSON.stringify(refusal)).refused.plan.review, refusal.refused.plan.review, 'serialisable as the socket sends it');
});

// Safety regressions (independent review 2026-10-28, S3/S6).
test('S3: after a coherent dependency update, the running older packages do not cover the plan', async t => {
  const h = await harness(t);
  const { job } = await h.prepared();
  assert.equal((await h.call({ operation: 'activate', job })).outcome, 'activated');
  assert.equal((await h.call({ operation: 'inspect', roles: ['embedding'] })).alreadyActive, true, 'same catalogue: covered');
  const updatedSearch = await buildWheel(path.join(h.dir, 'updated-wheels'), { name: 'mw-fixture-search', version: '2.0', module: 'mw_fixture_search' });
  const manifest = manifestOf({ base: [h.base], local_search: [updatedSearch] });
  const { createRuntimeSetup } = await import('../mediawell-runtime-setup.mjs');
  const updated = await createRuntimeSetup({ runtime: h.runtime, support: h.support, resources: h.resources, settings: () => h.values, catalogue: { manifest, models }, transport: transportOf([h.base, updatedSearch]), measure: { computer },
    preparation: { ...tools, groupImports: { base: ['mw_fixture_base'], local_search: ['mw_fixture_search'] } } });
  t.after(() => updated.close());
  const plan = await updated.dispatch({ operation: 'inspect', roles: ['embedding'] });
  assert.equal(plan.alreadyActive, false);
  assert.equal(plan.canBegin, true);
  assert.deepEqual(plan.packages.components.map(c => [c.name, c.version]), [['mw-fixture-base', '1.0'], ['mw-fixture-search', '2.0']]);
  // On disk, the same update makes the next start fall back instead of reusing it.
  await writeCatalogue(h.resources, manifest, models);
  assert.equal((await new RuntimeEnvironments({ resources: h.resources, support: h.support }).staged(job)).problem, 'outdated');
});

test('S6: two concurrent begins for one reviewed plan admit exactly one preparation', async t => {
  const h = await harness(t);
  const plan = await h.call({ operation: 'inspect', roles: ['embedding'] });
  const request = { operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge };
  const results = await Promise.allSettled([h.call(request), h.call(request), h.setup.respond(request)]);
  const admitted = results.filter(r => r.status === 'fulfilled' && r.value.job);
  assert.equal(admitted.length, 1, JSON.stringify(results));
  assert.equal(results[1].reason.code, 'lifecycle');
  assert.equal(results[2].value.refused.code, 'lifecycle');
  assert.equal((await h.setup.preparation.list()).length, 1, 'one stage on disk');
  assert.equal((await h.settle(admitted[0].value.job)).state, 'verified');
  // The consumed plan admits nothing more; a fresh plan is admitted (the slot was released).
  await assert.rejects(h.call(request), { code: 'planUnknown' });
  const again = await h.call({ operation: 'inspect', roles: ['embedding'] });
  const second = await h.call({ operation: 'begin', plan: again.plan, review: again.review, acknowledge: again.acknowledge });
  assert.equal((await h.settle(second.job)).state, 'verified');
});

test('S6: a failed admission releases the slot, and activation excludes every other lifecycle step', async t => {
  const h = await harness(t);
  const create = h.setup.preparation.create.bind(h.setup.preparation);
  h.setup.preparation.create = async () => { throw new Error('synthetic failure'); };
  const plan = await h.call({ operation: 'inspect', roles: ['embedding'] });
  await assert.rejects(h.call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge }), /synthetic failure/);
  h.setup.preparation.create = create;
  const progress = await h.call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge });
  assert.equal((await h.settle(progress.job)).state, 'verified', 'the same reviewed plan is admitted after the failure');
  const other = await h.call({ operation: 'inspect', roles: ['embedding'] });
  // Hold the activation inside its idle boundary while every other step is attempted.
  let release, entered;
  const inside = new Promise(resolve => { entered = resolve; });
  const original = h.runtime.activateEnvironment.bind(h.runtime);
  h.runtime.activateEnvironment = async (...args) => { entered(); await new Promise(resolve => { release = resolve; }); return original(...args); };
  const activation = h.call({ operation: 'activate', job: progress.job });
  await inside;
  for (const request of [{ operation: 'begin', plan: other.plan, review: other.review, acknowledge: other.acknowledge }, { operation: 'resume', job: progress.job }, { operation: 'cancel', job: progress.job }, { operation: 'discard', job: progress.job }, { operation: 'activate', job: progress.job }]) {
    await assert.rejects(h.call(request), { code: 'lifecycle' }, request.operation);
  }
  assert.equal((await h.call({ operation: 'state' })).jobs.length, 1, 'state and pause stay available; nothing new was created');
  release();
  assert.equal((await activation).outcome, 'activated');
  h.runtime.activateEnvironment = original;
  await assert.rejects(h.call({ operation: 'discard', job: progress.job }), { code: 'referenced' }, 'admitted again once the activation settled');
});

// Residual review 2026-10-28, R2: close() shuts admission at once and resolves only after
// the admitted step and every launched preparation have settled; nothing is downloaded,
// installed or started afterwards. Steps are held at a promise barrier, never a timer.
const held = () => { let enter, release; const entered = new Promise(r => { enter = r; }), gate = new Promise(r => { release = r; }); return { entered, gate, enter, release }; };
const turns = async n => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
// Starts close and reports whether it resolved while the held step was still waiting.
async function closeWhileHeld(h, barrier) {
  let resolved = false;
  const closing = h.setup.close().then(() => { resolved = true; });
  await turns(20);
  const early = resolved;
  barrier.release();
  return { early, closing };
}

test('R2: close waits for an admitted begin, which then starts nothing; every later step is refused', async t => {
  for (const variant of ['created during close', 'admission fails during close']) {
    const h = await harness(t);
    const plan = await h.call({ operation: 'inspect', roles: ['embedding'] });
    const request = { operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge };
    const prep = h.setup.preparation, create = prep.create.bind(prep), barrier = held();
    prep.create = async (...args) => { barrier.enter(); await barrier.gate; if (variant === 'admission fails during close') throw new Error('synthetic failure'); return create(...args); };
    const begin = h.call(request).then(value => value, error => error);
    await barrier.entered;
    const { early, closing } = await closeWhileHeld(h, barrier);
    assert.equal(early, false, variant + ': close waits for the admitted step');
    const refused = await begin;
    await closing;
    assert.equal(prep.running.size, 0, variant);
    assert.equal(h.transport.calls.length, 0, variant + ': nothing was downloaded');
    if (variant === 'created during close') {
      assert.equal(refused.code, 'closed');
      const [stage] = await prep.list();
      assert.equal(stage.state, 'paused', 'kept and resumable, never started');
      assert.deepEqual((await fs.readdir(prep.folder(stage.id))).sort(), ['owned.json', 'progress.json', 'wheels'], 'nothing was installed');
    } else assert.match(refused.message, /synthetic failure/);
    for (const later of [request, { operation: 'inspect', roles: ['embedding'] }, { operation: 'resume', job: 'a'.repeat(32) }, { operation: 'cancel', job: 'a'.repeat(32) }, { operation: 'discard', job: 'a'.repeat(32) }, { operation: 'activate', job: 'a'.repeat(32) }]) {
      await assert.rejects(h.call(later), { code: 'closed' }, variant + ': ' + later.operation);
    }
    assert.ok(Array.isArray((await h.call({ operation: 'state' })).jobs), 'state stays available');
    await h.setup.close();
    assert.equal(h.transport.calls.length, 0);
    assert.equal(h.engines().length, 1, 'no engine was started');
  }
});

test('R2: close at the resume boundary or during activation starts no preparation and no second engine', async t => {
  {
    const h = await harness(t);
    const plan = await h.call({ operation: 'inspect', roles: ['embedding'] });
    const prep = h.setup.preparation, run = prep.run.bind(prep);
    prep.run = () => Promise.resolve();
    const { job } = await h.call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge });
    prep.run = run;
    const record = await prep.load(job);
    record.state = 'paused';
    await prep.save(record);
    const load = prep.load.bind(prep), barrier = held();
    let armed = true;
    prep.load = async id => { if (armed) { armed = false; barrier.enter(); await barrier.gate; } return load(id); };
    const resumed = h.call({ operation: 'resume', job }).then(value => value, error => error);
    await barrier.entered;
    const { early, closing } = await closeWhileHeld(h, barrier);
    assert.equal(early, false);
    assert.equal((await resumed).code, 'closed');
    await closing;
    assert.equal(prep.running.size, 0);
    assert.equal((await load(job)).state, 'paused', 'still resumable');
    assert.equal(h.transport.calls.length, 0, 'nothing was downloaded');
  }
  for (const moment of ['before the switch', 'during the switch']) {
    const h = await harness(t);
    const { job } = await h.prepared();
    const barrier = held();
    const environments = h.runtime.environments, staged = environments.staged.bind(environments), activate = h.runtime.activateEnvironment.bind(h.runtime);
    if (moment === 'before the switch') environments.staged = async (id, options) => { if (options?.full) { barrier.enter(); await barrier.gate; } return staged(id, options); };
    else h.runtime.activateEnvironment = async (...args) => { barrier.enter(); await barrier.gate; return activate(...args); };
    const activation = h.call({ operation: 'activate', job }).then(value => value, error => error);
    await barrier.entered;
    const { early, closing } = await closeWhileHeld(h, barrier);
    assert.equal(early, false, moment + ': close waits for the admitted activation');
    const outcome = await activation;
    await closing;
    const engines = h.engines().length;
    const record = await h.environments.readRecord();
    if (moment === 'before the switch') {
      assert.equal(outcome.code, 'closed');
      assert.equal(engines, 1, 'nothing was switched');
      assert.equal(record?.pending ?? null, null);
    } else {
      assert.equal(outcome.outcome, 'activated', 'a switch already under way completes');
      assert.equal(engines, 2, 'one engine stopped, exactly one started');
      assert.equal(record.active.id, job);
      assert.equal(record.pending, null);
    }
    await assert.rejects(h.call({ operation: 'activate', job }), { code: 'closed' });
    await h.setup.close();
    assert.equal(h.engines().length, engines, moment + ': no engine started after close');
  }
});

// F1: an activation's intent, confirmation, refusal and failed-start records are written
// only through the runtime folder MediaWell recorded. Immediately before the named record
// write, the real runtime folder is moved aside and its name replaced by a link to (or by)
// an independent folder holding its own active-runtime.json.
test('F1: activation never writes its record through a replaced runtime folder; the moved stage and engine are kept', async t => {
  const cases = [
    ['intent', 1, 'link'], ['intent', 1, 'folder'], ['confirmation', 2, 'link'], ['confirmation', 2, 'folder'],
    ['refusal', 2, 'link'], ['failed-start recovery', 2, 'link'], ['failed-start recovery', 2, 'folder'],
  ];
  for (const [label, n, by] of cases) {
    let job = null;
    const failing = label === 'failed-start recovery';
    const h = await harness(t, { refuse: env => failing && Boolean(job) && String(env.PYTHONPATH).includes(job) });
    ({ job } = await h.prepared());
    if (label === 'refusal') h.runtime.activateEnvironment = () => Promise.reject(new Error('The engine is busy.'));
    const runtimeFolder = path.join(h.support, 'runtime'), moved = runtimeFolder + '-moved', other = path.join(h.dir, 'outside-runtime');
    await fs.mkdir(other, { mode: 0o700 });
    await fs.writeFile(path.join(other, 'active-runtime.json'), 'independent activation history\n');
    const before = await facts(path.join(other, 'active-runtime.json'));
    const window = beforeRuntimeWrite(h.runtime.environments, n, () => { fss.renameSync(runtimeFolder, moved); by === 'link' ? fss.symlinkSync(other, runtimeFolder) : fss.renameSync(other, runtimeFolder); });
    let result;
    try { result = await h.call({ operation: 'activate', job }); } catch (error) { result = { error: error.code || error.message }; } finally { window.restore(); }
    const name = `${label} (${by})`;
    t.diagnostic(`${name}: ${JSON.stringify({ result: result.outcome || result.error, engines: h.engines().length, engine: h.runtime.state.status, running: h.runtime.environmentState().kind })}`);
    assert.ok(window.fired() && fss.existsSync(moved), name + ': the window was reached and the folder replaced');
    assert.deepEqual(await facts(path.join(by === 'link' ? other : runtimeFolder, 'active-runtime.json')), before, name + ': the independent record keeps its bytes, inode and time');
    assert.deepEqual(await fs.readdir(by === 'link' ? other : runtimeFolder), ['active-runtime.json'], name + ': nothing else was written there');
    await assert.doesNotReject(fs.access(path.join(moved, 'environments', job, 'environment.json')), name + ': the moved stage is kept');
    if (label === 'intent') {
      assert.ok(result.error, name + ': refused before any switch');
      assert.equal(h.engines().length, 1, name + ': the original engine still runs');
      assert.equal(h.runtime.environmentState().kind, 'bundled-base');
    } else if (label === 'confirmation') {
      assert.equal(result.outcome, 'activated-unrecorded', name + ': running, and truthfully not recorded');
      const record = JSON.parse(await fs.readFile(path.join(moved, 'active-runtime.json'), 'utf8'));
      assert.equal(record.pending.target.id, job, name + ': the intent stays in the owned (moved) folder only');
    } else if (label === 'refusal') {
      assert.equal(result.error, 'busy');
      assert.equal(h.engines().length, 1);
    } else {
      assert.notEqual(result.outcome, 'activated', name + ': never reported as activated');
      assert.notEqual(result.outcome, 'recovered', name + ': the fallback is not started without its record');
    }
  }
});

test('Read text prepares local MLX packages even when the answers route is remote', async t => {
  const vaultId = 'a'.repeat(32), taskId = 'b'.repeat(16);
  const task = { id: taskId, version: 1, label: `${taskId}.1`, model: { source: 'mlx-recognition', id: `ocr-${'c'.repeat(32)}` } };
  const h = await harness(t, {
    includeGeneration: true,
    settings: { inference_mode: 'local', generation_route: 'worker' },
    vaultTasks: { preparationTask: async () => ({ task, held: () => true }) },
  });
  const plan = await h.call({ operation: 'inspect', vaultTask: { vaultId, taskId } });
  assert.deepEqual(plan.groups, ['base', 'local_generation']);
  assert.deepEqual(plan.vaultTask.roles, ['generation']);
  assert.equal(plan.roles.generation.provider, 'local');
  assert.equal(plan.packages.components.some(wheel => wheel.name === 'mw-fixture-generation'), true);
});
