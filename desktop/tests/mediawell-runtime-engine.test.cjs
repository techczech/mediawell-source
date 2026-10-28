'use strict';
// Real engine proof (no fakes): the actual uvicorn archive engine, started by
// ArchiveRuntime from the bundled basic engine with IP networking denied by a macOS
// sandbox; then real staged preparation (the 27 real base wheels served from the owned
// build cache, plus synthetic wheels), idle activation, failed-start recovery and
// version-only reuse. The synthetic group wheels prove lifecycle only, not ML.
//
// Needs the disposable resources tree and wheel cache made by
//   desktop/tools/stage-mediawell-base-engine.py --assemble-dev-resources DIR --cache CACHE
// passed as MEDIAWELL_ENGINE_RESOURCES and MEDIAWELL_BASE_WHEELS (both under .build).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, execFile } = require('node:child_process');
const { ArchiveRuntime } = require('../archive-runtime.cjs');
const { RuntimeEnvironments } = require('../mediawell-runtime-environments.cjs');
const { GROUP_IMPORTS } = require('../mediawell-runtime-preparation.cjs');
const { scratch, buildWheel, manifestOf, transportOf, root } = require('./fixtures/runtime-wheels.cjs');

const resources = process.env.MEDIAWELL_ENGINE_RESOURCES, cache = process.env.MEDIAWELL_BASE_WHEELS;
const owned = value => typeof value === 'string' && path.resolve(value).startsWith(path.join(root, '.build') + path.sep);
const skip = owned(resources) && owned(cache) ? false : 'Set MEDIAWELL_ENGINE_RESOURCES and MEDIAWELL_BASE_WHEELS to the staged folders under .build.';
// IP networking denied except loopback; the DNS resolver socket is denied as well.
// (An earlier `network* (local ip "localhost:*")` form also admitted outbound connections.)
const PROFILE = '(version 1)(allow default)(deny network*)(allow network-bind (local ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))' +
  '(allow network* (local unix-socket))(allow network* (remote unix-socket))(deny network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))';
const sandboxed = (executable, args, options) => spawn('/usr/bin/sandbox-exec', ['-p', PROFILE, executable, ...args], options);
const models = require('../../docs/design/2026-10-26-mediawell-runtime-setup/spec-mediawell-runtime-groups.json').models;

function png(width, height) {
  const chunk = (type, data) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length, 0); out.write(type, 4); data.copy(out, 8); out.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type), data])), 8 + data.length); return out; };
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const rows = Buffer.concat(Array.from({ length: height }, (_, y) => Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, y * 7)])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const run = (file, args, env) => new Promise(resolve => execFile(file, args, { env, timeout: 60_000 }, (error, stdout, stderr) => resolve({ code: error ? error.code ?? 1 : 0, stdout: String(stdout), stderr: String(stderr) })));

async function ownedEnvironment(t) {
  const dir = await scratch(t, 'en-');
  for (const name of ['home', 'tmp']) await fs.mkdir(path.join(dir, name));
  // Every child (engine, job supervisor, worker, lease probe, uv) inherits only these.
  const previous = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  process.env.HOME = path.join(dir, 'home'); process.env.TMPDIR = path.join(dir, 'tmp');
  t.after(() => { process.env.HOME = previous.HOME; process.env.TMPDIR = previous.TMPDIR; });
  const support = path.join(dir, 'support');
  await fs.mkdir(support, { mode: 0o700 });
  return { dir, support };
}

// A staged environment is used only while it matches the app's catalogue, so a test with
// its own synthetic groups needs resources whose catalogue lists them. The retained tree is
// overlaid by links, never changed; only the catalogue file is this test's own.
async function overlay(dir, manifest) {
  const top = path.join(dir, 'resources');
  await fs.mkdir(path.join(top, 'engine'), { recursive: true });
  for (const name of await fs.readdir(resources)) if (name !== 'engine') await fs.symlink(path.join(resources, name), path.join(top, name));
  for (const name of await fs.readdir(path.join(resources, 'engine'))) if (name !== 'runtime-catalogue-mediawell.json') await fs.symlink(path.join(resources, 'engine', name), path.join(top, 'engine', name));
  await fs.writeFile(path.join(top, 'engine/runtime-catalogue-mediawell.json'), JSON.stringify({ manifest, models }));
  return top;
}

async function json(runtime, route, options) {
  const response = await runtime.request(route, options);
  return { status: response.status, body: await response.json() };
}

test('the real engine opens a library from the bundled basic engine with networking denied', { skip, timeout: 240_000 }, async t => {
  const { dir, support } = await ownedEnvironment(t);
  const spawned = [];
  const runtime = new ArchiveRuntime({ resources, support, version: '0.3.0-alpha.1', spawnProcess: (executable, args, options) => { spawned.push({ executable, args, env: options.env }); return sandboxed(executable, args, options); } });
  t.after(() => runtime.close().catch(() => {}));
  await runtime.initialise();
  assert.equal(runtime.state.status, 'installed', 'nothing to download before the library opens');
  assert.equal(runtime.environmentState().kind, 'bundled-base');
  await runtime.start();
  assert.equal(runtime.state.status, 'ready', JSON.stringify(runtime.state));
  assert.equal(spawned.length, 1, 'only the engine itself was started: no venv, uv or pip');
  assert.equal(spawned[0].executable, path.join(resources, 'runtime/python/bin/python3'));
  assert.equal(spawned[0].env.PYTHONPATH, path.join(resources, 'runtime/base-engine/boot'));
  const state = await json(runtime, '/api/desktop/state');
  assert.equal(state.status, 200);
  assert.equal(state.body.version, '0.3.0-alpha.1');
  assert.ok(Array.isArray(state.body.models));
  assert.ok(state.body.models.every(model => model.packages_ready === false), 'no local processing package group is present');
  assert.deepEqual((await json(runtime, '/api/recordings')).body, []);
  // A real import through the engine's job supervisor and worker (inherited environment).
  const inputs = path.join(dir, 'inputs');
  await fs.mkdir(inputs);
  await fs.writeFile(path.join(inputs, 'synthetic-chart.png'), png(32, 24));
  const preview = await json(runtime, '/api/desktop/import/preview', { method: 'POST', body: { paths: [path.join(inputs, 'synthetic-chart.png')] } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal((await json(runtime, '/api/desktop/import', { method: 'POST', body: { confirmation_id: preview.body.confirmation_id } })).status, 200);
  let job;
  for (let i = 0; i < 300; i++) { job = (await json(runtime, '/api/desktop/state')).body.job; if (job?.state === 'idle' && (await json(runtime, '/api/recordings')).body.length) break; await new Promise(r => setTimeout(r, 200)); }
  const rows = (await json(runtime, '/api/recordings')).body;
  assert.equal(rows.length, 1, JSON.stringify(job));
  assert.equal(rows[0].media_kind, 'image');
  const source = await json(runtime, `/api/recordings/${rows[0].id}/source`);
  assert.equal(source.status, 200);
  assert.equal(source.body.width, 32);
  const search = await json(runtime, '/api/search', { method: 'POST', body: { query: 'harbour' } });
  t.diagnostic('search on an unindexed library ' + search.status + ' ' + JSON.stringify(search.body).slice(0, 200));
  // Processing the imported image needs the local search packages, which the base lacks.
  const processing = await json(runtime, '/api/desktop/process', { method: 'POST', body: { action: 'start' } });
  assert.equal(processing.status, 409, JSON.stringify(processing.body));
  assert.match(JSON.stringify(processing.body), /processing packages are unavailable/);
  // The same sandbox refuses outbound IP and name resolution; the base has no ML stack.
  const python = path.join(resources, 'runtime/python/bin/python3');
  const probe = await run('/usr/bin/sandbox-exec', ['-p', PROFILE, python, '-s', '-c', [
    'import importlib.util, json, socket',
    'out = {}',
    // 192.0.2.1 is reserved for documentation: an allowed attempt times out, a denied one is refused at once.
    'try: socket.create_connection(("192.0.2.1", 443), timeout=2); out["ip"] = "connected"',
    'except OSError as e: out["ip"] = type(e).__name__',
    'try: socket.getaddrinfo("example.invalid", 443); out["dns"] = "resolved"',
    'except OSError as e: out["dns"] = type(e).__name__',
    'out["absent"] = [m for m in ["torch", "transformers", "sentence_transformers", "mlx", "mlx_vlm", "parakeet_mlx", "librosa", "soundfile"] if importlib.util.find_spec(m) is None]',
    'print(json.dumps(out))'].join('\n')], { PATH: '/usr/bin:/bin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, PYTHONPATH: path.join(resources, 'runtime/base-engine/boot'), PYTHONDONTWRITEBYTECODE: '1' });
  const result = JSON.parse(probe.stdout.trim());
  t.diagnostic('network probe ' + JSON.stringify(result));
  assert.equal(result.ip, 'PermissionError', 'outbound IP is refused by the sandbox, not merely unreachable');
  assert.notEqual(result.dns, 'resolved');
  assert.equal(result.absent.length, 8);
  await runtime.close();
  assert.equal(runtime.children.size, 0, 'the owned engine group is proven gone');
});

test('real engine: prepare, activate at idle, recover from a failed start and reuse after a version change', { skip, timeout: 600_000 }, async t => {
  const { dir, support } = await ownedEnvironment(t);
  const wheels = path.join(dir, 'wheels');
  const search = await buildWheel(wheels, { name: 'mw-fixture-search', module: 'mw_fixture_search' });
  // Starts and passes its import check, but exits as soon as the desktop engine starts.
  const fault = await buildWheel(wheels, { name: 'mw-fixture-fault', module: 'mw_fixture_fault', extra: { 'mw_fixture_fault.pth': "import os; os.environ.get('SESSION_SEARCH_DESKTOP') == '1' and os._exit(3)\n" } });
  const manifest = manifestOf({ base: [], local_search: [search], local_speech: [fault] }, { realBase: true });
  const transport = transportOf([search, fault], { cache });
  const resources = await overlay(dir, manifest);
  const runtime = new ArchiveRuntime({ resources, support, version: '0.3.0-alpha.1', spawnProcess: sandboxed });
  t.after(() => runtime.close().catch(() => {}));
  await runtime.initialise();
  await runtime.start();
  assert.equal(runtime.state.status, 'ready');
  const values = { inference_mode: 'local' };
  const { createRuntimeSetup } = await import('../mediawell-runtime-setup.mjs');
  const setup = await createRuntimeSetup({ runtime, support, resources, settings: () => values, catalogue: { manifest, models }, transport,
    preparation: { groupImports: { ...GROUP_IMPORTS, local_search: ['mw_fixture_search'], local_speech: ['mw_fixture_fault'] } } });
  t.after(() => setup.close());
  const call = request => setup.dispatch(request);
  const settle = async job => {
    for (let i = 0; i < 1200; i++) {
      const found = (await call({ operation: 'state' })).jobs.find(j => j.job === job);
      if (found && !['queued', 'checking', 'downloading', 'measuring', 'installing', 'testing', 'recording'].includes(found.state)) return found;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('preparation did not settle');
  };
  const prepare = async roles => {
    const plan = await call({ operation: 'inspect', roles });
    t.diagnostic(`plan ${roles} groups=${plan.groups} packages=${plan.packages.count} download=${plan.packages.downloadBytes} reused=${plan.packages.reusedBytes} acknowledge=${plan.acknowledge}`);
    assert.equal(plan.canBegin, true, JSON.stringify(plan.reasons));
    const begun = await call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge: plan.acknowledge });
    const done = await settle(begun.job);
    assert.equal(done.state, 'verified', JSON.stringify(done));
    t.diagnostic(`prepared ${roles}: ${JSON.stringify({ measured: done.measured, installed: done.installed })}`);
    return { plan, job: begun.job, done };
  };
  const first = await prepare(['embedding']);
  assert.equal(first.plan.packages.count, 28);
  assert.equal(runtime.environmentState().kind, 'bundled-base', 'the running engine is untouched by preparation');
  const activated = await call({ operation: 'activate', job: first.job });
  assert.equal(activated.outcome, 'activated', JSON.stringify(activated));
  assert.equal(runtime.state.status, 'ready');
  assert.deepEqual(runtime.environmentState().groups, ['base', 'local_search']);
  assert.equal((await json(runtime, '/api/desktop/state')).status, 200, 'the real engine answers from the staged environment');
  // A second preparation reuses all 28 verified wheels; its environment fails to start.
  const second = await prepare(['embedding', 'transcription']);
  assert.equal(second.plan.packages.reusedBytes, first.plan.packages.downloadBytes);
  const calls = transport.calls.length;
  assert.equal(calls, 29, 'each pinned wheel was fetched once (28 for the first, the fault wheel for the second)');
  const recovered = await call({ operation: 'activate', job: second.job });
  assert.equal(recovered.outcome, 'recovered', JSON.stringify(recovered));
  assert.equal(runtime.state.status, 'ready');
  assert.equal(runtime.environmentState().environment, first.job, 'the previous working engine was restored');
  const environments = new RuntimeEnvironments({ resources, support });
  let record = await environments.readRecord();
  assert.equal(record.active.id, first.job);
  assert.equal(record.failed.id, second.job);
  await runtime.close();
  // Next launch with the fault environment recorded as active: it fails, the recorded
  // predecessor starts. A version-only change keeps the same prepared environment.
  await environments.writeRecord({ ...record, active: { kind: 'staged', id: second.job }, previous: { kind: 'staged', id: first.job } });
  const relaunch = new ArchiveRuntime({ resources, support, version: '0.3.1-alpha.1', spawnProcess: sandboxed });
  t.after(() => relaunch.close().catch(() => {}));
  await relaunch.initialise();
  assert.equal(relaunch.environmentState().environment, second.job);
  await relaunch.start();
  assert.equal(relaunch.state.status, 'ready', JSON.stringify(relaunch.state));
  assert.equal(relaunch.environmentState().environment, first.job, 'failed next start recovered to the previous prepared engine under a new app version');
  assert.equal((await json(relaunch, '/api/desktop/state')).body.version, '0.3.1-alpha.1');
  record = await environments.readRecord();
  assert.ok(record.receipts.filter(r => r.event === 'start-failed').length >= 2);
  await relaunch.close();
});
