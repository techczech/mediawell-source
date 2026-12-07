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

{
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const { createHash } = require('node:crypto');
  const { RuntimeEnvironments, environmentIdentity, pythonIdentity, ENVIRONMENT_FORMAT } = require('../mediawell-runtime-environments.cjs');
  const fss = require('node:fs');
  const { scratch, root, manifestOf, writeCatalogue, beforeRuntimeWrite, facts } = require('./fixtures/runtime-wheels.cjs');
  const sha = data => createHash('sha256').update(data).digest('hex');
  const target = { os: 'darwin', architecture: 'arm64', python_abi: 'cp312', minimum_os: '14.0' };
  const wheel = (name, version, seed) => ({ name, version, filename: `${name.replace(/-/g, '_')}-${version}-py3-none-any.whl`, sha256: sha(seed), download_bytes: 4, source: `https://files.pythonhosted.org/packages/fixture/${name.replace(/-/g, '_')}-${version}-py3-none-any.whl` });
  const baseArtifacts = [wheel('mw-base', '1', 'base')];
  const searchArtifact = wheel('mw-search', '1', 'search');
  const LOCK = 'example==1.0 --hash=sha256:1234';

  async function writeTree(folder, files) {
    const manifest = {};
    for (const [rel, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(folder, rel)), { recursive: true });
      await fs.writeFile(path.join(folder, rel), text);
      manifest[rel] = { sha256: sha(text), bytes: Buffer.byteLength(text) };
    }
    return manifest;
  }

  // Resources with a bundled basic engine (synthetic), plus the earlier installer inputs.
  // Runtime records are written by the bundled interpreter, so `python` links the
  // repository's real one (read only); `python: false` leaves a placeholder that cannot run.
  async function resourcesFixture(dir, { base = true, python: real = true } = {}) {
    const resources = path.join(dir, 'resources');
    if (real) {
      await fs.mkdir(path.join(resources, 'runtime'), { recursive: true });
      await fs.symlink(path.join(root, 'desktop/resources/runtime/python'), path.join(resources, 'runtime/python'));
    }
    for (const name of [...(real ? [] : ['runtime/python/bin/python3']), 'runtime/bin/uv', 'runtime/bin/ffmpeg', 'runtime/bin/ffprobe', 'engine/rag_worker/api.py', 'engine/web/dist/index.html']) {
      await fs.mkdir(path.dirname(path.join(resources, name)), { recursive: true });
      await fs.writeFile(path.join(resources, name), '', { mode: 0o700 });
    }
    await fs.writeFile(path.join(resources, 'engine/requirements-desktop.txt'), LOCK);
    await writeCatalogue(resources, manifestOf({ base: baseArtifacts, local_search: [searchArtifact] }));
    await fs.copyFile(path.join(root, 'desktop/resources/runtime/manifest-runtime.json'), path.join(resources, 'runtime/manifest-runtime.json'));
    const python = await pythonIdentity(resources);
    if (base) {
      const folder = path.join(resources, 'runtime/base-engine');
      const files = await writeTree(folder, { 'boot/sitecustomize.py': '# boot\n', 'site-packages/mw_base/__init__.py': 'X = 1\n' });
      await fs.writeFile(path.join(folder, 'manifest-base-engine.json'), JSON.stringify({ format: 'mediawell-base-engine/1', target, engine_contract: 'archive-search/1', python, groups: ['base'], artifacts: baseArtifacts, files, regular_bytes: 13 }));
    }
    return { resources, python };
  }

  async function stagedFixture(support, python, { id = 'b'.repeat(32), groups = ['base', 'local_search'], code = 'Y = 1\n', more = {} } = {}) {
    const folder = path.join(support, 'runtime/environments', id);
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    for (const part of ['runtime', 'runtime/environments']) await fs.chmod(path.join(support, part), 0o700);
    const files = await writeTree(path.join(folder, 'environment'), { 'boot/sitecustomize.py': '# boot\n', 'site-packages/mw_search/__init__.py': code, ...more });
    const artifacts = [...baseArtifacts, searchArtifact].map(a => ({ name: a.name, version: a.version, sha256: a.sha256 }));
    const identity = environmentIdentity({ target, python, artifacts });
    await fs.writeFile(path.join(folder, 'environment.json'), JSON.stringify({ format: ENVIRONMENT_FORMAT, id, identity, target, python, engineContract: 'archive-search/1', groups, artifacts, files, regularBytes: 20 }));
    return { id, folder, identity };
  }

  // ArchiveRuntime with a recorded fake engine. `refuse(env)` decides whether the fake
  // engine (identified by its PYTHONPATH) reaches readiness.
  function fakeRuntime({ resources, support, version = '0.3.0', refuse = () => false }) {
    const calls = [];
    const runtime = new ArchiveRuntime({ resources, support, version, settleMs: 50, leaseMs: 0, spawnProcess: (executable, args, options) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.pid = undefined; child.exitCode = null; child.signalCode = null;
      calls.push({ executable, args, options, child });
      setImmediate(() => { if (!args.includes('uvicorn') || refuse(options.env)) { child.exitCode = args.includes('uvicorn') ? 3 : 0; child.emit('exit', child.exitCode); } });
      return child;
    }, fetchURL: async () => {
      const engine = calls.filter(c => c.args.includes('uvicorn')).at(-1);
      if (!engine || refuse(engine.options.env)) throw new Error('connection refused');
      return { ok: true, json: async () => ({ version }) };
    } });
    runtime.released = async () => true;
    return { runtime, calls, engines: () => calls.filter(c => c.args.includes('uvicorn')) };
  }

  test('a version-only update or a moved app keeps the same environments; a damaged base is refused', async t => {
    const dir = await scratch(t, 're-');
    const { resources, python } = await resourcesFixture(dir);
    const support = path.join(dir, 'support');
    await fs.mkdir(support, { mode: 0o700 });
    const staged = await stagedFixture(support, python);
    const environments = new RuntimeEnvironments({ resources, support });
    await environments.writeRecord({ active: { kind: 'staged', id: staged.id }, previous: null, pending: null });
    const baseBefore = (await environments.bundledBase()).identity;
    const first = fakeRuntime({ resources, support, version: '0.3.0' });
    await first.runtime.initialise();
    const before = first.runtime.environmentState();
    const moved = path.join(dir, 'moved');
    await fs.rename(resources, moved);
    const second = fakeRuntime({ resources: moved, support, version: '0.4.0' });
    await second.runtime.initialise();
    assert.equal(before.kind, 'staged');
    assert.deepEqual(second.runtime.environmentState(), before, 'same staged environment after a version change and a move');
    assert.equal((await new RuntimeEnvironments({ resources: moved, support }).bundledBase()).identity, baseBefore, 'the bundled engine identity does not include its location');
    await fs.appendFile(path.join(moved, 'runtime/base-engine/site-packages/mw_base/__init__.py'), '# changed\n');
    assert.equal((await new RuntimeEnvironments({ resources: moved, support }).bundledBase()).problem, 'changed');
  });

  test('an earlier full environment is reused after a version-only update, never after a lock change', async t => {
    const dir = await scratch(t, 're-');
    const { resources } = await resourcesFixture(dir, { base: false });
    const support = path.join(dir, 'support');
    const old = fakeRuntime({ resources, support, version: '0.2.0' });
    await old.runtime.initialise();
    assert.equal(old.runtime.state.status, 'needs-install', 'without a bundled engine the earlier installer path remains');
    // The earlier release's marker for its full virtualenv.
    await fs.mkdir(path.join(old.runtime.environment, 'bin'), { recursive: true });
    await fs.mkdir(path.join(old.runtime.environment, 'lib/python3.12/site-packages'), { recursive: true });
    await fs.writeFile(path.join(old.runtime.environment, 'bin/python3'), '');
    await fs.writeFile(old.runtime.marker, JSON.stringify(old.runtime.identity));
    const next = fakeRuntime({ resources, support, version: '0.3.0' });
    await next.runtime.initialise();
    assert.equal(next.runtime.state.status, 'installed', 'the same locked inputs under a new app version are reused');
    assert.equal(next.runtime.environmentState().kind, 'legacy-full');
    await next.runtime.start();
    assert.equal(next.engines()[0].options.env.PYTHONPATH, path.join(support, 'runtime/boot', next.runtime.selection.id), 'started through an owned boot folder when its interpreter link does not resolve');
    await next.runtime.close();
    await fs.appendFile(path.join(resources, 'engine/requirements-desktop.txt'), '\nanother==2 --hash=sha256:9876');
    const changed = fakeRuntime({ resources, support, version: '0.3.0' });
    await changed.runtime.initialise();
    assert.equal(changed.runtime.state.status, 'needs-install', 'a changed lock is not reused');
  });

  async function outsideFixture(t, { base = true, python = true } = {}) {
    const dir = await scratch(t, 're-');
    const fixture = await resourcesFixture(dir, { base, python });
    const support = path.join(dir, 'support'), outside = path.join(dir, 'outside');
    await fs.mkdir(support, { mode: 0o700 });
    await fs.mkdir(outside, { mode: 0o700 });
    for (const name of ['active-runtime.json', 'sitecustomize.py']) await fs.writeFile(path.join(outside, name), `independent ${name}\n`);
    const runtime = path.join(support, 'runtime'), moved = runtime + '-moved';
    const replace = (folder = runtime, by = 'link') => { fss.renameSync(folder, folder + '-moved'); by === 'link' ? fss.symlinkSync(outside, folder) : fss.renameSync(outside, folder); };
    const outsideFacts = async (folder = outside) => ({ record: await facts(path.join(folder, 'active-runtime.json')), boot: await facts(path.join(folder, 'sitecustomize.py')), names: (await fs.readdir(folder)).sort() });
    return { ...fixture, dir, support, outside, runtime, moved, replace, outsideFacts };
  }

  test('F1: startup fallback and failed-start records are never written through a replaced runtime folder', async t => {
    for (const by of ['link', 'folder']) {
      for (const step of ['select', 'afterFailedStart']) {
        const f = await outsideFixture(t);
        const bad = await stagedFixture(f.support, f.python, { id: 'c'.repeat(32) });
        const writer = new RuntimeEnvironments({ resources: f.resources, support: f.support });
        await writer.writeRecord({ active: { kind: 'staged', id: bad.id }, previous: null, pending: null });
        await fs.appendFile(path.join(bad.folder, 'environment/site-packages/mw_search/__init__.py'), 'changed\n');
        const environments = new RuntimeEnvironments({ resources: f.resources, support: f.support });
        await environments.readRecord();
        const before = await f.outsideFacts();
        const recordBefore = await facts(environments.recordFile);
        const window = beforeRuntimeWrite(environments, 1, () => f.replace(f.runtime, by));
        let outcome;
        try { outcome = step === 'select' ? await environments.select() : await environments.afterFailedStart({ kind: 'staged', id: bad.id }); } catch (error) { outcome = { error }; } finally { window.restore(); }
        assert.ok(window.fired() && fss.existsSync(f.moved), `${by}/${step}: the window was reached and the folder replaced`);
        assert.deepEqual(await f.outsideFacts(by === 'link' ? f.outside : f.runtime), before, `${by}/${step}: the independent files keep their bytes, inode and time`);
        assert.deepEqual(await facts(path.join(f.moved, 'active-runtime.json')), recordBefore, `${by}/${step}: nothing was written once the folder was replaced`);
        if (step === 'select') assert.equal(outcome.selection.kind, 'bundled-base', 'the startup decision stands for this run');
        else assert.ok(outcome.error, 'the failed-start record is refused, so no fallback is reported as recorded');
        await assert.doesNotReject(fs.access(path.join(f.moved, 'environments', bad.id, 'environment.json')), 'the moved stage is kept');
      }
    }
  });

  test('F1: a legacy boot file is never written through a replaced runtime or boot folder, and a linked boot folder is refused', async t => {
    const legacy = { kind: 'legacy-full', id: 'legacy-0123456789abcdef', site: '/earlier/site-packages', direct: false };
    for (const [label, n, replaced] of [['runtime', 1, 'runtime'], ['boot', 2, 'boot'], ['environment boot', 2, 'boot/legacy-0123456789abcdef']]) {
      const f = await outsideFixture(t, { base: false });
      const environments = new RuntimeEnvironments({ resources: f.resources, support: f.support });
      await environments.writeRecord({ active: null, previous: null, pending: null });
      if (n === 2) await environments.launchSpec(legacy);
      const folder = replaced === 'runtime' ? f.runtime : path.join(f.runtime, replaced);
      const before = await f.outsideFacts();
      const bootBefore = n === 2 ? await facts(path.join(f.runtime, 'boot', legacy.id, 'sitecustomize.py')) : null;
      // The second write replaces a boot file with different text (a moved earlier environment).
      const window = beforeRuntimeWrite(environments, 1, () => f.replace(folder, 'link'));
      let failure = null;
      try { await environments.launchSpec(n === 2 ? { ...legacy, site: '/moved/site-packages' } : legacy); } catch (error) { failure = error; } finally { window.restore(); }
      assert.ok(window.fired() && fss.lstatSync(folder).isSymbolicLink(), label + ': the window was reached and the folder replaced');
      assert.deepEqual(await f.outsideFacts(), before, label + ': the independent files and folder keep their bytes, inode, time and names');
      assert.ok(failure, label + ': the boot write is refused');
      assert.match(failure.message, /^The runtime folder/, label + ': refused by the owned writer');
      if (bootBefore) assert.deepEqual(await facts(path.join(folder + '-moved', ...(replaced === 'boot' ? [legacy.id] : []), 'sitecustomize.py')), bootBefore, label + ': the owned boot file is unchanged');
    }
    // Already a link when the engine starts (not a race): nothing is made through it.
    const f = await outsideFixture(t, { base: false });
    const environments = new RuntimeEnvironments({ resources: f.resources, support: f.support });
    await fs.mkdir(f.runtime, { mode: 0o700 });
    await fs.symlink(f.outside, path.join(f.runtime, 'boot'));
    const before = await f.outsideFacts();
    await assert.rejects(environments.launchSpec(legacy));
    assert.deepEqual(await f.outsideFacts(), before, 'no folder or file is created through a linked boot folder');
  });
}
