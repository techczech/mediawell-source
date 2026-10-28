'use strict';
// Staged package preparation with synthetic wheels, the real bundled uv (offline,
// hash-locked, binary-only) and the real bundled Python import check. Proves lifecycle
// only: no real ML package is installed and no model is touched. All files live in a
// fresh folder under .build; uv's HOME/TMPDIR/cache are inside the stage.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { RuntimeEnvironments, pythonIdentity } = require('../mediawell-runtime-environments.cjs');
const { RuntimePreparation, wheelContents, httpsTransport, PreparationFailed } = require('../mediawell-runtime-preparation.cjs');
const { scratch, buildWheel, transportOf, root } = require('./fixtures/runtime-wheels.cjs');

const bundled = path.join(root, 'desktop/resources/runtime');
const tools = { python: path.join(bundled, 'python/bin/python3'), uv: path.join(bundled, 'bin/uv') };
const target = { os: 'darwin', architecture: 'arm64', python_abi: 'cp312', minimum_os: '14.0' };
const imports = { base: ['mw_fixture_base'], local_search: ['mw_fixture_search'] };

async function setup(t, { transport, wheels: extra = [], measureFree, groupImports = imports } = {}) {
  const dir = await scratch(t);
  const resources = path.join(dir, 'resources'), support = path.join(dir, 'support');
  await fs.mkdir(path.join(resources, 'runtime'), { recursive: true });
  await fs.copyFile(path.join(bundled, 'manifest-runtime.json'), path.join(resources, 'runtime/manifest-runtime.json'));
  await fs.mkdir(support, { mode: 0o700 });
  const wheels = path.join(dir, 'wheels');
  const base = await buildWheel(wheels, { name: 'mw-fixture-base', module: 'mw_fixture_base' });
  const search = await buildWheel(wheels, { name: 'mw-fixture-search', module: 'mw_fixture_search' });
  const all = [base, search, ...await Promise.all(extra.map(spec => buildWheel(wheels, spec)))];
  const served = transport ? transport(all) : transportOf(all);
  const environments = new RuntimeEnvironments({ resources, support });
  const preparation = new RuntimePreparation({ environments, ...tools, transport: served, groupImports, ...(measureFree ? { measureFree } : {}) });
  const python = await pythonIdentity(resources);
  const artifact = w => ({ name: w.name, version: w.version, filename: w.filename, source: w.source, sha256: w.sha256, downloadBytes: w.download_bytes });
  const create = (list = [base, search], groups = ['base', 'local_search']) => preparation.create({ planId: 'a'.repeat(64), target, python, groups, artifacts: list.map(artifact) });
  return { dir, support, environments, preparation, create, base, search, all, served, artifact };
}

test('a reviewed closure is downloaded, verified, installed offline into its own stage and recorded', async t => {
  const s = await setup(t);
  const stage = await s.create();
  const result = await s.preparation.run(stage.id);
  assert.equal(result.state, 'verified', JSON.stringify(result));
  assert.equal(s.served.calls.length, 2);
  assert.deepEqual(result.packages, { total: 2, verified: 2, bytes: s.base.download_bytes + s.search.download_bytes, verifiedBytes: s.base.download_bytes + s.search.download_bytes });
  assert.equal(result.health.ok, true);
  assert.equal(result.measured.expandedBytes.exact, (await wheelContents(s.base.file)).expandedBytes + (await wheelContents(s.search.file)).expandedBytes);
  const staged = await s.environments.staged(stage.id, { full: true });
  assert.equal(staged.problem, null);
  assert.equal(staged.identity, stage.identity);
  assert.deepEqual(staged.groups, ['base', 'local_search']);
  const folder = s.preparation.folder(stage.id);
  await assert.rejects(fs.access(path.join(folder, 'uv-cache')), 'the per-install uv cache is removed');
  await assert.rejects(fs.access(path.join(folder, 'environment/site-packages/bin')), 'console scripts with absolute paths are removed');
  // A same-length change is caught by the full check; a different length by the quick one.
  const module = path.join(folder, 'environment/site-packages/mw_fixture_search/__init__.py');
  await fs.writeFile(module, 'VALUE = 2\n');
  assert.equal((await s.environments.staged(stage.id)).problem, null, 'quick check is length-only (documented bound)');
  assert.equal((await s.environments.staged(stage.id, { full: true })).problem, 'changed');
  await fs.writeFile(module, 'VALUE = 22\n');
  assert.equal((await s.environments.staged(stage.id)).problem, 'changed');
  await fs.writeFile(module, 'VALUE = 1\n');
  assert.equal((await s.environments.staged(stage.id, { full: true })).problem, null);
  await fs.writeFile(path.join(folder, 'environment/site-packages/surprise.py'), '');
  assert.equal((await s.environments.staged(stage.id)).problem, 'extra');
});

test('a wrong hash, a short, a long or a mislabelled download never reaches the stage', async t => {
  const flip = data => { const copy = Buffer.from(data); copy[copy.length - 30] ^= 1; return { length: copy.length, body: [copy] }; };
  for (const [name, change, state, code] of [
    ['hash', flip, 'failed', 'artifact-mismatch'],
    ['short', data => ({ length: null, body: [data.subarray(0, 10)] }), 'interrupted', 'download-failed'],
    ['long', data => ({ length: null, body: [data, Buffer.from('x')] }), 'failed', 'artifact-mismatch'],
    ['declared', data => ({ length: data.length + 1, body: [data] }), 'failed', 'artifact-mismatch'],
  ]) {
    const s = await setup(t, { transport: all => transportOf(all, { mutate: { [all[1].source]: change } }) });
    const stage = await s.create();
    const result = await s.preparation.run(stage.id);
    assert.equal(result.state, state, name);
    assert.equal(result.code, code, name);
    const wheels = await fs.readdir(path.join(s.preparation.folder(stage.id), 'wheels'));
    assert.deepEqual(wheels, [s.base.filename], name + ': only the verified wheel is kept; no partial file remains');
    await assert.rejects(fs.access(path.join(s.preparation.folder(stage.id), 'environment')), name);
    assert.equal((await s.environments.staged(stage.id)).problem, 'receipt', name + ': an unverified stage is never usable');
  }
});

test('resume after an interrupted download reuses only re-verified wheels', async t => {
  let fail = true;
  const s = await setup(t, { transport: all => transportOf(all, { mutate: { [all[1].source]: data => fail ? { length: null, body: [data.subarray(0, 5)] } : { length: data.length, body: [data] } } }) });
  const stage = await s.create();
  assert.equal((await s.preparation.run(stage.id)).state, 'interrupted');
  fail = false;
  const result = await s.preparation.run(stage.id);
  assert.equal(result.state, 'verified');
  assert.equal(s.served.calls.filter(url => url === s.base.source).length, 1, 'the verified wheel was not downloaded again');
});

test('a retained wheel that changed after verification stops preparation and is kept', async t => {
  let fail = true;
  const s = await setup(t, { transport: all => transportOf(all, { mutate: { [all[1].source]: data => fail ? { length: null, body: [] } : { length: data.length, body: [data] } } }) });
  const stage = await s.create();
  await s.preparation.run(stage.id);
  fail = false;
  const kept = path.join(s.preparation.folder(stage.id), 'wheels', s.base.filename);
  const bytes = await fs.readFile(kept);
  bytes[40] ^= 1;
  await fs.writeFile(kept, bytes);
  const result = await s.preparation.run(stage.id);
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'changed-artifact');
  assert.deepEqual(await fs.readFile(kept), bytes, 'the changed file is retained, not repaired or deleted');
  const cancelled = await s.preparation.cancel(stage.id);
  assert.equal(cancelled.removed, false);
  assert.deepEqual(cancelled.retained, ['wheels/' + s.base.filename]);
  assert.deepEqual(await fs.readFile(kept), bytes);
});

test('pause and cancel stop a download at once; cancel removes only what preparation wrote', async t => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const s = await setup(t, { transport: all => transportOf(all, { mutate: { [all[1].source]: async (data, { signal }) => ({ length: data.length, body: (async function* () {
    yield data.subarray(0, 8);
    await new Promise(resolve => { signal.addEventListener('abort', resolve, { once: true }); blocked.then(resolve); });
    yield data.subarray(8);
  })() }) } }) });
  const stage = await s.create();
  const running = s.preparation.run(stage.id);
  // Wait for the blocked second wheel's partial file (the first is verified by then).
  while (!(await fs.readdir(path.join(s.preparation.folder(stage.id), 'wheels'))).some(n => n.startsWith('.' + s.search.filename) && n.endsWith('.part'))) await new Promise(r => setTimeout(r, 10));
  s.preparation.pause(stage.id);
  const paused = await running;
  assert.equal(paused.state, 'paused');
  assert.deepEqual(await fs.readdir(path.join(s.preparation.folder(stage.id), 'wheels')), [s.base.filename], 'the partial file is removed');
  release();
  const surprise = path.join(s.preparation.folder(stage.id), 'notes.txt');
  await fs.writeFile(surprise, 'not created by preparation');
  const cancelled = await s.preparation.cancel(stage.id);
  assert.deepEqual(cancelled, { removed: false, retained: ['notes.txt'] });
  assert.equal(await fs.readFile(surprise, 'utf8'), 'not created by preparation');
  assert.deepEqual(await fs.readdir(path.join(s.preparation.folder(stage.id), 'wheels')), [], 'the verified wheel it downloaded was removed');
  await fs.rm(surprise);
  const second = await s.create();
  assert.deepEqual(await s.preparation.cancel(second.id), { removed: true, retained: [] });
  await assert.rejects(fs.access(s.preparation.folder(second.id)));
});

test('a crash in any phase leaves an interrupted stage that restarts its own install from scratch', async t => {
  const s = await setup(t);
  const stage = await s.create();
  // Simulate a crash during installation: active phase recorded, partial output present.
  const folder = s.preparation.folder(stage.id);
  for (const w of [s.base, s.search]) await fs.copyFile(w.file, path.join(folder, 'wheels', w.filename));
  const record = await s.preparation.load(stage.id);
  record.state = 'installing'; record.phase = 'installing';
  for (const w of [s.base, s.search]) record.verified[w.sha256] = { bytes: w.download_bytes };
  await s.preparation.save(record);
  await fs.mkdir(path.join(folder, 'environment/site-packages/half'), { recursive: true });
  await fs.writeFile(path.join(folder, 'wheels', `.${s.search.filename}.0123456789abcdef.part`), 'partial');
  const fresh = new RuntimePreparation({ environments: s.environments, ...tools, transport: s.served, groupImports: imports });
  await fresh.recoverInterrupted();
  assert.equal((await fresh.load(stage.id)).state, 'interrupted');
  assert.equal((await s.environments.staged(stage.id)).problem, 'receipt', 'an interrupted stage is never started');
  const result = await fresh.run(stage.id);
  assert.equal(result.state, 'verified');
  assert.equal(s.served.calls.length, 0, 'retained verified wheels were reused after rehashing');
  await assert.rejects(fs.access(path.join(folder, 'environment/site-packages/half')), 'partial install output was discarded');
});

test('a tool group that outlived a crash blocks the rebuild until it is gone', async t => {
  const s = await setup(t);
  const stage = await s.create();
  const { spawn } = require('node:child_process');
  const orphan = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-orphan.pid, 'SIGKILL'); } catch {} });
  const record = await s.preparation.load(stage.id);
  record.state = 'installing'; record.phase = 'installing'; record.process = { pgid: orphan.pid, startedAt: new Date().toISOString() };
  await s.preparation.save(record);
  await fs.mkdir(path.join(s.preparation.folder(stage.id), 'environment'), { recursive: true });
  await fs.writeFile(path.join(s.preparation.folder(stage.id), 'environment/still-writing'), '');
  await s.preparation.recoverInterrupted();
  let result = await s.preparation.run(stage.id);
  assert.equal(result.state, 'interrupted');
  assert.equal(result.code, 'previous-process');
  await assert.doesNotReject(fs.access(path.join(s.preparation.folder(stage.id), 'environment/still-writing')), 'nothing is removed under a live writer');
  process.kill(-orphan.pid, 'SIGKILL');
  await new Promise(resolve => orphan.once('exit', resolve));
  result = await s.preparation.run(stage.id);
  assert.equal(result.state, 'verified');
});

test('insufficient space before download or installation interrupts, keeping what was verified', async t => {
  let free = 10;
  const s = await setup(t, { measureFree: async () => ({ free, blockSize: 4096 }) });
  const stage = await s.create();
  let result = await s.preparation.run(stage.id);
  assert.equal(result.state, 'interrupted');
  assert.equal(result.code, 'disk-insufficient');
  assert.equal(s.served.calls.length, 0);
  free = s.base.download_bytes + s.search.download_bytes;
  result = await s.preparation.run(stage.id);
  assert.equal(result.state, 'interrupted', 'archives fit, but the conservative install peak does not');
  assert.equal(result.code, 'disk-insufficient');
  assert.ok(result.measured.peakBytes.conservativeBound > free);
  free = 10 * 1024 * 1024;
  result = await s.preparation.run(stage.id);
  assert.equal(result.state, 'verified');
  assert.equal(s.served.calls.length, 2);
});

test('a package that fails its import check is never recorded as an environment', async t => {
  const s = await setup(t, { wheels: [{ name: 'mw-fixture-broken', module: 'mw_fixture_broken', code: 'raise ImportError("synthetic")\n' }], groupImports: { base: ['mw_fixture_base'], local_search: ['mw_fixture_broken'] } });
  const stage = await s.create([s.base, s.all[2]]);
  const result = await s.preparation.run(stage.id);
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'health-failed');
  await assert.rejects(fs.access(path.join(s.preparation.folder(stage.id), 'environment')));
  await assert.rejects(fs.access(path.join(s.preparation.folder(stage.id), 'environment.json')));
});

test('downloads use only HTTPS on the approved package host, with no redirects or credentials', async () => {
  for (const url of ['http://files.pythonhosted.org/x.whl', 'https://example.com/x.whl', 'https://user:contact@example.invalid/x.whl']) {
    await assert.rejects(httpsTransport(url, { signal: new AbortController().signal }), error => error instanceof PreparationFailed && error.code === 'source-refused', url);
  }
});

test('preparation records refuse foreign or unsafe folders', async t => {
  const s = await setup(t);
  const stage = await s.create();
  await assert.rejects(s.preparation.load('0'.repeat(32)), PreparationFailed);
  await fs.chmod(s.preparation.folder(stage.id), 0o777);
  await assert.rejects(s.preparation.load(stage.id), PreparationFailed, 'a folder others can change is not trusted');
  await fs.chmod(s.preparation.folder(stage.id), 0o700);
  await assert.rejects(s.preparation.create({ planId: 'a'.repeat(64), target, python: {}, groups: ['local_search'], artifacts: [s.artifact(s.base)] }), TypeError, 'the base group is always part of a stage');
});
