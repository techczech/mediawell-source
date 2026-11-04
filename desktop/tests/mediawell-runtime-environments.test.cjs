'use strict';
// Environment identity, startup selection, the activation record and failed-start
// recovery. The engine process is a recorded fake (spawn/fetch stand-ins); the bundled
// basic engine and staged environments are small synthetic folders with real manifests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createHash } = require('node:crypto');
const { ArchiveRuntime } = require('../archive-runtime.cjs');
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

test('dependency identity ignores app version and resource location but not artifacts or Python', () => {
  const python = { version: '3.12.12', build: '20251014', archive_sha256: sha('python') };
  const one = environmentIdentity({ target, python, artifacts: baseArtifacts });
  assert.equal(environmentIdentity({ target, python, artifacts: [...baseArtifacts].reverse() }), one);
  assert.notEqual(environmentIdentity({ target, python, artifacts: [{ ...baseArtifacts[0], sha256: sha('other') }] }), one);
  assert.notEqual(environmentIdentity({ target, python: { ...python, build: '20260101' }, artifacts: baseArtifacts }), one);
  assert.notEqual(environmentIdentity({ target, python, engineContract: 'archive-search/2', artifacts: baseArtifacts }), one);
});

test('the bundled basic engine starts the library with the bundled interpreter and no installation', async t => {
  const dir = await scratch(t, 're-');
  const { resources } = await resourcesFixture(dir);
  const { runtime, calls, engines } = fakeRuntime({ resources, support: path.join(dir, 'support') });
  t.after(() => runtime.close());
  await runtime.initialise();
  assert.equal(runtime.state.status, 'installed', 'no download is offered or needed');
  assert.equal(runtime.environmentState().kind, 'bundled-base');
  await runtime.prepare();
  assert.equal(runtime.state.status, 'ready');
  assert.equal(calls.length, 1, 'no venv, uv or import-check process ran');
  const [engine] = engines();
  assert.equal(engine.executable, path.join(resources, 'runtime/python/bin/python3'));
  assert.deepEqual(engine.args.slice(0, 4), ['-s', '-B', '-m', 'uvicorn'], 'never writes bytecode beside the environment');
  assert.equal(engine.options.env.PYTHONDONTWRITEBYTECODE, '1');
  assert.equal(engine.options.env.PYTHONPATH, path.join(resources, 'runtime/base-engine/boot'));
  assert.equal(engine.options.env.SESSION_SEARCH_FFMPEG, path.join(resources, 'runtime/bin/ffmpeg'), 'bundled media tools are kept');
  assert.ok(!engine.options.env.PATH.includes('runtime/' + '0.3.0'), 'no virtualenv is on PATH');
});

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

test('startup keeps the confirmed environment when an activation was interrupted, and falls back from a broken one', async t => {
  const dir = await scratch(t, 're-');
  const { resources, python } = await resourcesFixture(dir);
  const support = path.join(dir, 'support');
  await fs.mkdir(support, { mode: 0o700 });
  const a = await stagedFixture(support, python, { id: 'a'.repeat(32) });
  const b = await stagedFixture(support, python, { id: 'b'.repeat(32) });
  const environments = new RuntimeEnvironments({ resources, support });
  await environments.writeRecord({ active: { kind: 'staged', id: a.id }, previous: null, pending: { target: { kind: 'staged', id: b.id } } });
  let chosen = await environments.select();
  assert.equal(chosen.selection.id, a.id, 'an unconfirmed activation never starts at the next launch');
  let record = await environments.readRecord();
  assert.equal(record.pending, null);
  assert.ok(record.receipts.some(r => r.event === 'activation-interrupted'));
  await environments.writeRecord({ ...record, active: { kind: 'staged', id: b.id }, previous: { kind: 'staged', id: a.id } });
  await fs.appendFile(path.join(b.folder, 'environment/site-packages/mw_search/__init__.py'), 'changed\n');
  chosen = await environments.select();
  assert.equal(chosen.selection.id, a.id, 'a changed active environment falls back to its recorded predecessor');
  record = await environments.readRecord();
  assert.deepEqual(record.active, { kind: 'staged', id: a.id, identity: a.identity });
  assert.ok(record.receipts.some(r => r.event === 'environment-unusable' && r.problem === 'changed'));
  await fs.writeFile(environments.recordFile, '{not json');
  chosen = await environments.select();
  assert.equal(chosen.selection.kind, 'bundled-base', 'a damaged record starts the bundled basic engine');
  await assert.doesNotReject(fs.access(b.folder), 'nothing is deleted by selection');
});

test('a prepared environment that fails to start is replaced once by the previous one, after the stop is proven', async t => {
  const dir = await scratch(t, 're-');
  const { resources, python } = await resourcesFixture(dir);
  const support = path.join(dir, 'support');
  await fs.mkdir(support, { mode: 0o700 });
  const bad = await stagedFixture(support, python, { id: 'c'.repeat(32) });
  const environments = new RuntimeEnvironments({ resources, support });
  await environments.writeRecord({ active: { kind: 'staged', id: bad.id }, previous: null, pending: null });
  const { runtime, engines } = fakeRuntime({ resources, support, refuse: env => env.PYTHONPATH.includes(bad.id) });
  t.after(() => runtime.close());
  await runtime.initialise();
  assert.equal(runtime.environmentState().kind, 'staged');
  await runtime.start();
  assert.equal(runtime.state.status, 'ready');
  assert.equal(runtime.environmentState().kind, 'bundled-base');
  assert.equal(engines().length, 2, 'one failed start, then exactly one fallback engine');
  const record = await environments.readRecord();
  assert.equal(record.active.kind, 'bundled-base');
  assert.equal(record.failed.id, bad.id);
  assert.ok(record.receipts.some(r => r.event === 'start-failed'));
  await assert.doesNotReject(fs.access(bad.folder), 'the failed environment is kept');
  // A stop that cannot be proven starts nothing else.
  const second = fakeRuntime({ resources, support, refuse: () => true });
  await environments.writeRecord({ ...record, active: { kind: 'staged', id: bad.id } });
  await second.runtime.initialise();
  // The first stop (before starting) succeeds; the stop after the failed start is unproven.
  let stops = 0;
  const stop = second.runtime.stopEngine.bind(second.runtime);
  second.runtime.stopEngine = async () => { if (++stops === 2) { const error = new Error('unproven'); error.code = 'ENGINE_STOP_FAILED'; throw error; } return stop(); };
  await assert.rejects(second.runtime.start(), /unproven/);
  assert.equal(second.engines().length, 1, 'no fallback engine starts over an unproven stop');
  assert.equal((await environments.readRecord()).active.id, bad.id, 'and nothing is recorded as switched');
});

// Safety regressions (independent review 2026-10-28, S3/S5).
test('S3: after a coherent dependency update with the same app version, an older staged environment is not reused', async t => {
  const dir = await scratch(t, 're-');
  const { resources, python } = await resourcesFixture(dir);
  const support = path.join(dir, 'support');
  await fs.mkdir(support, { mode: 0o700 });
  const staged = await stagedFixture(support, python);
  const environments = new RuntimeEnvironments({ resources, support });
  await environments.writeRecord({ active: { kind: 'staged', id: staged.id }, previous: null, pending: null });
  assert.equal((await environments.select({ requirements: Buffer.from(LOCK) })).selection.id, staged.id, 'current closure: reused');
  // The new release pins mw-search 2.0; the lock changes, the marketing version does not.
  await writeCatalogue(resources, manifestOf({ base: baseArtifacts, local_search: [wheel('mw-search', '2.0', 'search-2')] }));
  await fs.writeFile(path.join(resources, 'engine/requirements-desktop.txt'), LOCK + '\nmw-search==2.0');
  const updated = new RuntimeEnvironments({ resources, support });
  assert.equal((await updated.staged(staged.id, { full: true })).problem, 'outdated');
  const { selection, receipts } = await updated.select({ requirements: Buffer.from(LOCK + '\nmw-search==2.0') });
  assert.equal(selection.kind, 'bundled-base');
  assert.ok(receipts.some(r => r.event === 'environment-unusable' && r.problem === 'outdated'));
  await assert.doesNotReject(fs.access(path.join(staged.folder, 'environment.json')), 'kept on disk');
  const runtime = fakeRuntime({ resources, support, version: '0.3.0' });
  await runtime.runtime.initialise();
  assert.equal(runtime.runtime.environmentState().kind, 'bundled-base');
});

test('S5: a parseable but damaged receipt, record or base manifest is unusable, kept, and selection continues', async t => {
  const dir = await scratch(t, 're-');
  const { resources, python } = await resourcesFixture(dir);
  const support = path.join(dir, 'support');
  await fs.mkdir(support, { mode: 0o700 });
  const good = await stagedFixture(support, python, { id: 'a'.repeat(32) });
  const bad = await stagedFixture(support, python, { id: 'b'.repeat(32) });
  const environments = new RuntimeEnvironments({ resources, support });
  const receiptFile = path.join(bad.folder, 'environment.json');
  const receipt = JSON.parse(await fs.readFile(receiptFile, 'utf8'));
  for (const damage of [{ artifacts: [null] }, { artifacts: [{ name: 1 }] }, { files: { '../x': { sha256: sha('x'), bytes: 1 } } }, { files: { a: null } }, { groups: null }, { target: 7 }]) {
    await fs.writeFile(receiptFile, JSON.stringify({ ...receipt, ...damage }));
    await environments.writeRecord({ active: { kind: 'staged', id: bad.id }, previous: { kind: 'staged', id: good.id }, pending: null });
    const { selection, receipts } = await environments.select();
    assert.equal(selection.id, good.id, JSON.stringify(damage) + ': the healthy previous environment starts');
    assert.ok(receipts.some(r => r.event === 'environment-unusable' && r.problem === 'receipt'), JSON.stringify(damage));
    await environments.writeRecord({ active: { kind: 'staged', id: bad.id }, previous: null, pending: null });
    assert.equal((await environments.select()).selection.kind, 'bundled-base', JSON.stringify(damage) + ': or the bundled engine');
    assert.deepEqual(JSON.parse(await fs.readFile(receiptFile, 'utf8')), { ...receipt, ...damage }, 'the damaged receipt is kept as found');
  }
  // Activation records whose fields have the wrong types are damaged records.
  for (const damage of [{ active: 5 }, { receipts: {} }, { pending: { target: 'x' } }, { previous: { kind: 'staged', id: '../x' } }]) {
    await fs.writeFile(environments.recordFile, JSON.stringify({ format: 'mediawell-runtime-activation/1', revision: 3, active: { kind: 'staged', id: good.id }, ...damage }));
    assert.deepEqual(await environments.readRecord(), { damaged: true }, JSON.stringify(damage));
    assert.equal((await environments.select()).selection.kind, 'bundled-base');
    assert.equal((await environments.afterFailedStart({ kind: 'staged', id: bad.id })).kind, 'bundled-base');
  }
  // A damaged bundled manifest does not abort startup when a staged environment is usable,
  // and leaves nothing selectable (not a thrown error) when it is the only candidate.
  const baseManifest = path.join(resources, 'runtime/base-engine/manifest-base-engine.json');
  const manifest = JSON.parse(await fs.readFile(baseManifest, 'utf8'));
  await fs.writeFile(baseManifest, JSON.stringify({ ...manifest, artifacts: [null] }));
  await environments.writeRecord({ active: { kind: 'staged', id: good.id }, previous: null, pending: null });
  assert.equal((await environments.select()).selection.id, good.id);
  await fs.writeFile(environments.recordFile, '{}');
  const none = await environments.select();
  assert.equal(none.selection, null);
  assert.ok(none.receipts.some(r => r.event === 'bundled-base-unusable' && r.problem === 'manifest'));
});

// F1: runtime records and boot files are written only through the runtime folder this
// instance recorded, opened without following links. `outside` is an independent folder
// with files MediaWell did not create; `replace` moves the real runtime folder aside and
// puts a link to `outside` (or `outside` itself) in its place.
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

test('a missing runtime folder is made private by the first record; a write under way follows the folder it opened', async t => {
  const f = await outsideFixture(t);
  const environments = new RuntimeEnvironments({ resources: f.resources, support: f.support });
  await fs.chmod(f.support, 0o755);
  assert.equal((await environments.readRecord()), null);
  const first = await environments.writeRecord({ active: null, previous: null, pending: null });
  const stat = await fs.lstat(f.runtime);
  assert.ok(stat.isDirectory() && (stat.mode & 0o777) === 0o700, 'made private');
  assert.deepEqual(await environments.readRecord(), first);
  // The runtime folder is replaced after the helper opened it: the record lands in the
  // folder it opened (now moved), never in the replacement; the next write refuses.
  const before = await f.outsideFacts();
  const swap = `os.rename(${JSON.stringify(f.runtime)}, ${JSON.stringify(f.moved)}); os.symlink(${JSON.stringify(f.outside)}, ${JSON.stringify(f.runtime)})`;
  const window = beforeRuntimeWrite(environments, 1, null, { inside: swap });
  let second;
  try { second = await environments.writeRecord({ ...first, pending: { target: null } }); } finally { window.restore(); }
  assert.ok(window.fired());
  assert.deepEqual(await f.outsideFacts(), before, 'the independent files keep their bytes, inode and time');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.moved, 'active-runtime.json'), 'utf8')), second, 'written into the folder the helper opened');
  await assert.rejects(environments.writeRecord(second), 'a link in its place is refused');
  await fs.unlink(f.runtime);
  await fs.mkdir(f.runtime, { mode: 0o700 });
  await assert.rejects(environments.writeRecord(second), 'another private folder in its place is not the recorded one');
  assert.deepEqual(await fs.readdir(f.runtime), [], 'and nothing was written into it');
  assert.deepEqual(await f.outsideFacts(), before);
});

test('a read-only runtime folder or an unavailable bundled interpreter refuses the record; nothing falls back to a path write', async t => {
  const f = await outsideFixture(t);
  const environments = new RuntimeEnvironments({ resources: f.resources, support: f.support });
  const first = await environments.writeRecord({ active: null, previous: null, pending: null });
  const before = await facts(environments.recordFile);
  await fs.chmod(f.runtime, 0o500);
  try {
    await assert.rejects(environments.writeRecord(first));
    assert.deepEqual(await facts(environments.recordFile), before, 'the record is unchanged');
    assert.deepEqual(await fs.readdir(f.runtime), ['active-runtime.json'], 'no temporary is left');
  } finally { await fs.chmod(f.runtime, 0o700); }
  // A copy whose bundled interpreter cannot run: no record, no boot file, no folder.
  const g = await outsideFixture(t, { python: false });
  const broken = new RuntimeEnvironments({ resources: g.resources, support: g.support });
  await assert.rejects(broken.writeRecord({ active: null, previous: null, pending: null }));
  await assert.rejects(broken.launchSpec({ kind: 'legacy-full', id: 'legacy-0123456789abcdef', site: '/earlier/site-packages', direct: false }));
  assert.deepEqual(await fs.readdir(g.support), [], 'nothing was written by another route');
  const staged = await stagedFixture(g.support, g.python, { id: 'd'.repeat(32) });
  await fs.writeFile(path.join(g.runtime, 'active-runtime.json'), JSON.stringify({ format: 'mediawell-runtime-activation/1', revision: 1, active: { kind: 'staged', id: 'e'.repeat(32) }, previous: { kind: 'staged', id: staged.id }, pending: null }));
  const recorded = await facts(path.join(g.runtime, 'active-runtime.json'));
  assert.equal((await broken.select()).selection.id, staged.id, 'startup still chooses; its fallback record is not written');
  assert.deepEqual(await facts(path.join(g.runtime, 'active-runtime.json')), recorded);
});

// Bytecode caches written by a Python run without -B (2026-10-31): only unrecorded caches
// are removed, only when they are the sole problem, and the tree is then fully re-verified.
const RECORDED_PYC = 'site-packages/mw_search/__pycache__/recorded.cpython-312.pyc';
async function cacheFixture(t) {
  const dir = await scratch(t, 'bc-');
  const { resources, python } = await resourcesFixture(dir);
  const support = path.join(dir, 'support');
  await fs.mkdir(support, { mode: 0o700 });
  const staged = await stagedFixture(support, python, { more: { [RECORDED_PYC]: 'recorded bytes' } });
  const environment = path.join(staged.folder, 'environment');
  const environments = new RuntimeEnvironments({ resources, support });
  await environments.writeRecord({ active: { kind: 'staged', id: staged.id, identity: staged.identity }, previous: null, pending: null });
  const plant = async (rel, text = 'cache') => { await fs.mkdir(path.dirname(path.join(environment, rel)), { recursive: true }); await fs.writeFile(path.join(environment, rel), text); };
  const exists = rel => fs.lstat(path.join(environment, rel)).then(() => true, () => false);
  return { dir, resources, support, staged, environment, environments, plant, exists };
}

test('unrecorded bytecode caches alone are removed and the staged environment stays usable', async t => {
  const f = await cacheFixture(t);
  await f.plant('site-packages/mw_search/__pycache__/__init__.cpython-312.pyc');
  await f.plant('site-packages/__pycache__/typing_extensions.cpython-312.pyo');
  assert.equal((await f.environments.staged(f.staged.id)).problem, 'bytecode', 'without repair the verdict is unchanged');
  const { selection, receipts } = await f.environments.select();
  assert.equal(selection.kind, 'staged');
  assert.equal(selection.id, f.staged.id);
  assert.deepEqual(receipts.map(r => r.event), ['repaired']);
  assert.equal(receipts[0].removed, 2);
  const record = await f.environments.readRecord();
  assert.equal(record.active.id, f.staged.id);
  assert.ok(record.receipts.some(r => r.event === 'repaired' && r.removed === 2 && r.target.id === f.staged.id), 'the repair is recorded');
  assert.equal(await f.exists('site-packages/mw_search/__pycache__/__init__.cpython-312.pyc'), false);
  assert.equal(await f.exists('site-packages/__pycache__'), false, 'an emptied cache folder is removed');
  assert.equal(await fs.readFile(path.join(f.environment, RECORDED_PYC), 'utf8'), 'recorded bytes', 'recorded bytecode is untouched');
  assert.equal((await f.environments.staged(f.staged.id, { full: true })).problem, null);
});

test('a bytecode cache that is a link keeps the environment unusable and nothing is removed', async t => {
  const f = await cacheFixture(t);
  await f.plant('site-packages/mw_search/__pycache__/__init__.cpython-312.pyc');
  await fs.symlink('../__init__.py', path.join(f.environment, 'site-packages/mw_search/__pycache__/linked.cpython-312.pyc'));
  const { selection, receipts } = await f.environments.select();
  assert.equal(selection.kind, 'bundled-base');
  assert.ok(receipts.some(r => r.event === 'environment-unusable' && ['bytecode', 'link'].includes(r.problem)), 'today\'s verdict (by directory order)');
  assert.ok(!receipts.some(r => r.event === 'repaired'));
  assert.equal(await f.exists('site-packages/mw_search/__pycache__/__init__.cpython-312.pyc'), true, 'the regular cache is kept');
  assert.equal(await f.exists('site-packages/mw_search/__pycache__/linked.cpython-312.pyc'), true, 'the link is kept');
});

test('a bytecode cache with any other extra or changed file keeps the environment unusable and nothing is removed', async t => {
  for (const other of ['extra', 'changed', 'stray-pyc']) {
    const f = await cacheFixture(t);
    await f.plant('site-packages/mw_search/__pycache__/__init__.cpython-312.pyc');
    if (other === 'extra') await f.plant('site-packages/mw_search/notes.txt', 'note');
    if (other === 'changed') await fs.writeFile(path.join(f.environment, 'site-packages/mw_search/__init__.py'), 'Z = 22\n');
    if (other === 'stray-pyc') await f.plant('site-packages/mw_search/legacy.pyc');
    const { selection, receipts } = await f.environments.select();
    assert.equal(selection.kind, 'bundled-base', other);
    assert.ok(receipts.some(r => r.event === 'environment-unusable'), other);
    assert.ok(!receipts.some(r => r.event === 'repaired'), other);
    assert.equal(await f.exists('site-packages/mw_search/__pycache__/__init__.cpython-312.pyc'), true, `${other}: the cache is kept`);
    assert.equal(await fs.readFile(path.join(f.environment, RECORDED_PYC), 'utf8'), 'recorded bytes');
  }
});

test('a staged environment set aside only for bytecode caches is restored at the next start when it repairs and matches', async t => {
  const f = await cacheFixture(t);
  const cache = 'site-packages/mw_search/__pycache__/__init__.cpython-312.pyc';
  // The record an earlier release wrote when it set the environment aside for caches.
  const base = await f.environments.bundledBase();
  const target = { kind: 'staged', id: f.staged.id, identity: f.staged.identity };
  const to = { kind: 'bundled-base', id: 'bundled-base', identity: base.identity };
  const at = '2026-10-31T02:45:00.000Z';
  const fallen = await f.environments.writeRecord({ ...(await f.environments.readRecord()), active: to, previous: null,
    receipts: [{ at, event: 'activated', to: target }, { at, event: 'environment-unusable', target, problem: 'bytecode' }, { at, event: 'fallback', to }] });
  await f.plant(cache);
  // A receipt naming another identity is not restored.
  const tampered = fallen.receipts.map(r => r.event === 'environment-unusable' ? { ...r, target: { ...r.target, identity: sha('other') } } : r);
  await f.environments.writeRecord({ ...fallen, receipts: tampered });
  assert.equal((await f.environments.select()).selection.kind, 'bundled-base', 'identity mismatch: not restored');
  assert.equal(await f.exists(cache), true, 'and nothing was removed');
  await f.environments.writeRecord({ ...(await f.environments.readRecord()), receipts: fallen.receipts });
  const { selection, receipts } = await f.environments.select();
  assert.equal(selection.kind, 'staged');
  assert.equal(selection.id, f.staged.id);
  assert.deepEqual(receipts.map(r => r.event), ['restored']);
  assert.equal(receipts[0].removed, 1);
  const record = await f.environments.readRecord();
  assert.deepEqual(record.active, { kind: 'staged', id: f.staged.id, identity: f.staged.identity });
  assert.equal(record.previous.kind, 'bundled-base');
  assert.equal(await f.exists(cache), false);
  assert.equal(await fs.readFile(path.join(f.environment, RECORDED_PYC), 'utf8'), 'recorded bytes');
  const again = await f.environments.select();
  assert.equal(again.selection.id, f.staged.id);
  assert.deepEqual(again.receipts, [], 'the next start keeps it without a new event');
});

test('a bytecode fallback followed by an interrupted activation is not restored', async t => {
  const f = await cacheFixture(t);
  const cache = 'site-packages/mw_search/__pycache__/__init__.cpython-312.pyc';
  const base = await f.environments.bundledBase();
  const target = { kind: 'staged', id: f.staged.id, identity: f.staged.identity };
  const to = { kind: 'bundled-base', id: 'bundled-base', identity: base.identity };
  const at = '2026-10-31T02:45:00.000Z';
  await f.environments.writeRecord({ ...(await f.environments.readRecord()), active: to, previous: null,
    receipts: [{ at, event: 'activated', to: target }, { at, event: 'environment-unusable', target, problem: 'bytecode' }, { at, event: 'fallback', to },
      { at, event: 'activation-interrupted', target }] });
  await f.plant(cache);
  assert.equal((await f.environments.select()).selection.kind, 'bundled-base', 'the later attempt wins over the old fallback');
  assert.equal(await f.exists(cache), true, 'and nothing was removed');
});

test('caches are not removed when another file changed but kept its size', async t => {
  const f = await cacheFixture(t);
  const cache = 'site-packages/mw_search/__pycache__/__init__.cpython-312.pyc';
  const file = path.join(f.environment, 'site-packages/mw_search/__init__.py');
  const before = await fs.readFile(file);
  await fs.writeFile(file, Buffer.from(before.toString('latin1').replace(/./, ch => ch === 'Z' ? 'Y' : 'Z'), 'latin1'));
  await f.plant(cache);
  assert.equal((await f.environments.select()).selection.kind, 'bundled-base');
  assert.equal(await f.exists(cache), true, 'a same-size change is caught before any cache goes');
});

test('a fallback for any other problem is never restored', async t => {
  const f = await cacheFixture(t);
  await fs.writeFile(path.join(f.environment, 'site-packages/mw_search/__init__.py'), 'Z = 22\n');
  assert.equal((await f.environments.select()).selection.kind, 'bundled-base');
  await fs.writeFile(path.join(f.environment, 'site-packages/mw_search/__init__.py'), 'Y = 1\n');
  assert.equal((await f.environments.select()).selection.kind, 'bundled-base', "a 'changed' fallback stays");
});

test('every launch specification starts Python with -B and no bytecode writes', async t => {
  const f = await cacheFixture(t);
  const staged = await f.environments.staged(f.staged.id);
  for (const spec of [await f.environments.launchSpec(staged), await f.environments.launchSpec({ kind: 'legacy-full', id: 'legacy-0123456789abcdef', environment: '/earlier', direct: true })]) {
    assert.ok(spec.prefix.includes('-B'));
    assert.equal(spec.env.PYTHONDONTWRITEBYTECODE, '1');
    assert.equal(spec.env.PYTHONPYCACHEPREFIX, '/dev/null');
  }
});


test('routine startup reuses the staged engine and reports file verification without a setup flow', async t => {
  const dir = await scratch(t, 'startup-');
  const { resources, python } = await resourcesFixture(dir);
  const support = path.join(dir, 'support');
  await fs.mkdir(support, { mode: 0o700 });
  const staged = await stagedFixture(support, python);
  const environments = new RuntimeEnvironments({ resources, support });
  await environments.writeRecord({ active: { kind: 'staged', id: staged.id }, previous: null, pending: null });
  for (let launch = 0; launch < 2; launch++) {
    const { runtime, calls } = fakeRuntime({ resources, support });
    const states = [];
    runtime.on('state', state => states.push(state));
    try {
      await runtime.initialise();
      assert.equal(runtime.selection.id, staged.id);
      assert.equal(calls.length, 0);
      assert.ok(states.some(s => s.phase === 'files' && s.progress === 1));
      assert.ok(states.every(s => !/Checking this Mac|Download/.test(s.message)));
      await runtime.start();
      assert.equal(runtime.state.status, 'ready');
      assert.equal(calls.length, 1);
    } finally { await runtime.close(); }
  }
});
