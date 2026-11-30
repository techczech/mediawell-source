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
const { scratch, buildWheel, transportOf, manifestOf, writeCatalogue, root } = require('./fixtures/runtime-wheels.cjs');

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
  await writeCatalogue(resources, manifestOf({ base: [base], local_search: [search] }));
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

test('a cut HTTPS wheel is resumed only with the exact range and verified against its pinned hash', async t => {
  for (const [name, status, wrongRange, wrongHash, state, code] of [
    ['valid 206', 206, false, false, 'verified', null],
    ['wrong Content-Range', 206, true, false, 'interrupted', 'download-failed'],
    ['200 to a Range request', 200, false, false, 'interrupted', 'download-failed'],
    ['wrong final hash', 206, false, true, 'failed', 'artifact-mismatch'],
  ]) await t.test(name, async t => {
    const s = await setup(t, { transport: () => httpsTransport });
    const base = await fs.readFile(s.base.file), search = await fs.readFile(s.search.file);
    const offset = Math.floor(search.length / 2), last = search.length - 1;
    const requests = [];
    const tail = Buffer.from(search.subarray(offset));
    if (wrongHash) tail[0] ^= 1;
    t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
      requests.push([url.href, headers.Range ?? null]);
      if (url.href === s.base.source) return new Response(base);
      if (headers.Range) return new Response(tail, { status, headers: {
        'Content-Range': `bytes ${wrongRange ? offset - 1 : offset}-${last}/${search.length}`,
      } });
      let sent = false;
      return new Response(new ReadableStream({
        pull(controller) {
          if (sent) controller.error(new Error('fixture connection cut'));
          else { sent = true; controller.enqueue(search.subarray(0, offset)); }
        },
      }, { highWaterMark: 0 }), { headers: { 'Content-Length': String(search.length) } });
    });

    const stage = await s.create();
    const result = await s.preparation.run(stage.id);
    assert.deepEqual(requests, [[s.base.source, null], [s.search.source, null], [s.search.source, `bytes=${offset}-${last}`]]);
    assert.equal(result.state, state);
    assert.equal(result.code ?? null, code);
    const folder = s.preparation.folder(stage.id);
    if (state === 'verified') {
      assert.deepEqual(await fs.readFile(path.join(folder, 'wheels', s.search.filename)), search);
      assert.equal((await s.environments.staged(stage.id, { full: true })).problem, null);
    } else {
      assert.match(result.reason, wrongHash ? /pinned hash/ : /could not resume/);
      assert.deepEqual(await fs.readdir(path.join(folder, 'wheels')), [s.base.filename]);
      await assert.rejects(fs.access(path.join(folder, 'environment.json')));
    }
  });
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
  const started = performance.now();
  const timeline = [];
  const note = event => timeline.push(`${(performance.now() - started).toFixed(1)} ms: ${event}`);
  const describe = ({ state, phase, code, reason, packages }) =>
    `state=${state} phase=${phase} code=${code} reason=${reason} verified=${packages.verified}/${packages.total}`;
  const trace = () => timeline.join('\n');
  const { promise: downloading, resolve: downloadingStarted } = Promise.withResolvers();
  const { promise: blocked, resolve: release } = Promise.withResolvers();
  const transport = async (data, { signal }) => {
    note(`second wheel transport entered (aborted=${signal.aborted})`);
    return {
      length: data.length,
      body: (async function* () {
        note('second wheel first chunk yielded');
        yield data.subarray(0, 8);
        // Also when the pause landed before this wait began (an abort event fires only once).
        if (!signal.aborted) {
          note('second wheel waiting for abort or release');
          await new Promise(resolve => {
            signal.addEventListener('abort', resolve, { once: true });
            blocked.then(resolve);
            downloadingStarted(true);
          });
        }
        note(`second wheel remaining bytes yielded (aborted=${signal.aborted}, reason=${signal.reason})`);
        yield data.subarray(8);
      })(),
    };
  };
  const s = await setup(t, { transport: all => transportOf(all, { mutate: { [all[1].source]: transport } }) });
  const stage = await s.create();
  const onProgress = progress => note(describe(progress));
  s.preparation.on('progress', onProgress);
  const running = s.preparation.run(stage.id);
  const settled = running.then(result => {
    note(`run settled: ${describe(result)}`);
    return false;
  }, error => {
    note(`run rejected: ${error.message}`);
    return false;
  });
  const wheels = path.join(s.preparation.folder(stage.id), 'wheels');
  try {
    assert.ok(await Promise.race([downloading, settled]), `Preparation settled before the second wheel blocked.\n${trace()}`);
    // The runtime has written the first chunk before it asks the stream for more.
    const partial = (await fs.readdir(wheels)).find(name => name.startsWith('.' + s.search.filename) && name.endsWith('.part'));
    assert.ok(partial, trace());
    assert.deepEqual(await fs.readFile(path.join(wheels, partial)), s.search.data.subarray(0, 8), trace());
    note('second wheel blocked with partial bytes written; requesting pause');
    s.preparation.pause(stage.id);
    assert.equal((await running).state, 'paused', trace());
  } finally {
    release();
    await settled;
    s.preparation.off('progress', onProgress);
  }
  assert.deepEqual(await fs.readdir(wheels), [s.base.filename], 'the partial file is removed');
  assert.deepEqual(await fs.readFile(path.join(wheels, s.base.filename)), s.base.data, 'verified bytes are retained');
  const surprise = path.join(s.preparation.folder(stage.id), 'notes.txt');
  await fs.writeFile(surprise, 'not created by preparation');
  const cancelled = await s.preparation.cancel(stage.id);
  assert.deepEqual(cancelled, { removed: false, retained: ['notes.txt'] });
  assert.equal(await fs.readFile(surprise, 'utf8'), 'not created by preparation');
  await assert.rejects(fs.access(path.join(s.preparation.folder(stage.id), 'wheels')), 'the verified wheel it downloaded, and then its emptied folder, were removed');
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

// Safety regressions (independent review 2026-10-28, S1/S2/S4/S5). Every "outside" file is
// a synthetic file in this test's own scratch folder; its bytes are compared before/after.
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const digest = async file => createHash('sha256').update(await fs.readFile(file)).digest('hex');

// A stage whose two wheels were downloaded and verified (recorded as written here), then
// interrupted before installation.
async function downloaded(t) {
  let free = 10 * 1024 * 1024, calls = 0;
  const s = await setup(t, { measureFree: async () => ({ free: ++calls > 2 ? 10 : free, blockSize: 4096 }) });
  const stage = await s.create();
  const result = await s.preparation.run(stage.id);
  assert.equal(result.state, 'interrupted');
  assert.equal(result.packages.verified, 2);
  return { s, stage, folder: s.preparation.folder(stage.id) };
}

test('S1: cancel never follows a replaced wheels folder; matching files outside the stage are kept byte for byte', async t => {
  for (const variant of ['independent copies', 'the original wheels moved outside', 'a real folder put in its place']) {
    const { s, stage, folder } = await downloaded(t);
    const outside = path.join(s.dir, 'outside-' + variant.replace(/\W+/g, '-'));
    if (variant === 'the original wheels moved outside') await fs.rename(path.join(folder, 'wheels'), outside);
    else {
      await fs.mkdir(outside);
      for (const w of [s.base, s.search]) await fs.writeFile(path.join(outside, w.filename), w.data);
      await fs.rm(path.join(folder, 'wheels'), { recursive: true });
    }
    if (variant === 'a real folder put in its place') await fs.rename(outside, path.join(folder, 'wheels'));
    else await fs.symlink(outside, path.join(folder, 'wheels'));
    const watched = variant === 'a real folder put in its place' ? path.join(folder, 'wheels') : outside;
    const before = await Promise.all([s.base, s.search].map(w => digest(path.join(watched, w.filename))));
    const result = await s.preparation.cancel(stage.id);
    assert.equal(result.removed, false, variant);
    assert.ok(result.retained.some(name => name === 'wheels' || name.startsWith('wheels/')), variant + ': ' + JSON.stringify(result));
    assert.deepEqual(await Promise.all([s.base, s.search].map(w => digest(path.join(watched, w.filename)))), before, variant + ': bytes unchanged');
    assert.equal((await s.preparation.load(stage.id)).state, 'retained', variant + ': the stage is not reported removed');
  }
});

test('S1: a wheels folder replaced between the check and the removal is not followed', async t => {
  const { s, stage, folder } = await downloaded(t);
  const outside = path.join(s.dir, 'outside-window');
  await fs.mkdir(outside);
  for (const w of [s.base, s.search]) await fs.writeFile(path.join(outside, w.filename), w.data);
  const before = await Promise.all([s.base, s.search].map(w => digest(path.join(outside, w.filename))));
  // The swap lands after every check in this process and immediately before removal.
  const original = s.preparation.ownedTool.bind(s.preparation);
  s.preparation.ownedTool = async (record, request) => {
    if (request.op === 'dispose') { await fs.rename(path.join(folder, 'wheels'), path.join(s.dir, 'moved-wheels')); await fs.symlink(outside, path.join(folder, 'wheels')); }
    return original(record, request);
  };
  const result = await s.preparation.cancel(stage.id);
  assert.equal(result.removed, false);
  assert.deepEqual(await Promise.all([s.base, s.search].map(w => digest(path.join(outside, w.filename)))), before);
  assert.deepEqual((await fs.readdir(path.join(s.dir, 'moved-wheels'))).sort(), [s.base.filename, s.search.filename].sort(), 'the moved original is outside the stage now, so it is kept too');
});

test('S1: a wheel replaced by an identical copy is kept; only the file written here is removed', async t => {
  const { s, stage, folder } = await downloaded(t);
  const copy = path.join(folder, 'wheels', s.base.filename);
  await fs.rm(copy);
  await fs.writeFile(copy, s.base.data);
  const result = await s.preparation.cancel(stage.id);
  assert.deepEqual(result, { removed: false, retained: ['wheels/' + s.base.filename] });
  await assert.rejects(fs.access(path.join(folder, 'wheels', s.search.filename)), 'the wheel written by preparation was removed');
  assert.equal(await digest(copy), s.base.sha256);
});

test('S4: files placed inside install or cache folders before installation are kept on cancel and on resume', async t => {
  const s = await setup(t);
  const queued = await s.create();
  const folder = s.preparation.folder(queued.id);
  for (const rel of ['environment/user-note.txt', 'environment/site-packages/nested/user-note.txt', 'uv-cache/user-note.txt']) {
    await fs.mkdir(path.dirname(path.join(folder, rel)), { recursive: true });
    await fs.writeFile(path.join(folder, rel), 'synthetic unrelated file');
  }
  const cancelled = await s.preparation.cancel(queued.id);
  assert.equal(cancelled.removed, false);
  assert.deepEqual(cancelled.retained.sort(), ['environment', 'uv-cache']);
  for (const rel of ['environment/user-note.txt', 'environment/site-packages/nested/user-note.txt', 'uv-cache/user-note.txt']) assert.equal(await fs.readFile(path.join(folder, rel), 'utf8'), 'synthetic unrelated file', rel);
  // A second stage with the same surprises is resumed: they are moved aside, kept, and a
  // fresh install runs beside them.
  const resumed = await s.create();
  const second = s.preparation.folder(resumed.id);
  await fs.mkdir(path.join(second, 'environment/site-packages/nested'), { recursive: true });
  await fs.writeFile(path.join(second, 'environment/site-packages/nested/user-note.txt'), 'synthetic unrelated file');
  assert.equal((await s.preparation.run(resumed.id)).state, 'verified');
  const aside = (await fs.readdir(second)).filter(name => name.startsWith('retained-environment-'));
  assert.equal(aside.length, 1);
  assert.equal(await fs.readFile(path.join(second, aside[0], 'site-packages/nested/user-note.txt'), 'utf8'), 'synthetic unrelated file');
  assert.equal((await s.environments.staged(resumed.id, { full: true })).problem, null);
});

test('S4: install output from a crash without its record is moved aside, never deleted', async t => {
  const s = await setup(t);
  const stage = await s.create();
  const folder = s.preparation.folder(stage.id);
  const record = await s.preparation.load(stage.id);
  record.state = 'installing'; record.phase = 'installing'; record.install = { attempt: '0123456789abcdef', dirs: {}, startedAt: new Date().toISOString() };
  await s.preparation.save(record);
  await fs.mkdir(path.join(folder, 'environment/site-packages/half'), { recursive: true });
  await fs.writeFile(path.join(folder, 'environment/site-packages/half/user-note.txt'), 'synthetic unrelated file');
  await s.preparation.recoverInterrupted();
  assert.equal((await s.preparation.run(stage.id)).state, 'verified');
  const aside = (await fs.readdir(folder)).filter(name => name.startsWith('retained-environment-'));
  assert.equal(await fs.readFile(path.join(folder, aside[0], 'site-packages/half/user-note.txt'), 'utf8'), 'synthetic unrelated file');
  assert.ok((await s.preparation.load(stage.id)).retained.includes(aside[0]), 'reported');
});

test('S4: discarding a prepared environment removes its recorded output and keeps a file added inside it', async t => {
  const s = await setup(t);
  const stage = await s.create();
  assert.equal((await s.preparation.run(stage.id)).state, 'verified');
  const folder = s.preparation.folder(stage.id);
  const note = path.join(folder, 'environment/site-packages/mw_fixture_search/user-note.txt');
  await fs.writeFile(note, 'synthetic unrelated file');
  const changed = path.join(folder, 'environment/site-packages/mw_fixture_base/__init__.py');
  await fs.writeFile(changed, 'VALUE = 7\n');
  const record = await s.preparation.load(stage.id);
  record.state = 'retired';
  await s.preparation.save(record);
  const result = await s.preparation.discard(stage.id);
  assert.equal(result.removed, false);
  assert.equal(await fs.readFile(note, 'utf8'), 'synthetic unrelated file');
  assert.equal(await fs.readFile(changed, 'utf8'), 'VALUE = 7\n', 'a changed recorded file is kept');
  await assert.rejects(fs.access(path.join(folder, 'environment/boot/sitecustomize.py')), 'unchanged recorded output was removed');
  await assert.rejects(fs.access(path.join(folder, 'wheels')));
});

test('S4: a file added after installation stops recording and is kept when the attempt is cleared', async t => {
  const s = await setup(t);
  const stage = await s.create();
  const folder = s.preparation.folder(stage.id);
  const health = s.preparation.health.bind(s.preparation);
  s.preparation.health = async (...args) => { await fs.writeFile(path.join(folder, 'environment/site-packages/mw_fixture_search/user-note.txt'), 'synthetic unrelated file'); return health(...args); };
  const result = await s.preparation.run(stage.id);
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'unexpected-file');
  assert.equal(await fs.readFile(path.join(folder, 'environment/site-packages/mw_fixture_search/user-note.txt'), 'utf8'), 'synthetic unrelated file');
  await assert.rejects(fs.access(path.join(folder, 'environment/site-packages/mw_fixture_base/__init__.py')), 'the recorded output beside it was removed');
  await assert.rejects(fs.access(path.join(folder, 'environment.json')));
});

test('S5: a parseable progress record of the wrong shape is listed as unreadable and kept, never acted on', async t => {
  const s = await setup(t);
  const stage = await s.create();
  const file = path.join(s.preparation.folder(stage.id), 'progress.json');
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const damage of [{ artifacts: [null] }, { verified: [] }, { process: { pgid: 1 } }, { layout: null }, { state: 'nonsense' }]) {
    await fs.writeFile(file, JSON.stringify({ ...saved, ...damage }));
    await assert.rejects(s.preparation.load(stage.id), error => error.code === 'damaged', JSON.stringify(damage));
    assert.deepEqual((await s.preparation.list()).map(r => r.state), ['unreadable']);
    await s.preparation.recoverInterrupted();
    await assert.rejects(s.preparation.cancel(stage.id), PreparationFailed);
    assert.deepEqual({ ...saved, ...damage }, JSON.parse(await fs.readFile(file, 'utf8')), 'kept as found');
  }
});

test('S2: an unrecorded bytecode cache makes an environment unusable and is never read by the engine', async t => {
  const s = await setup(t);
  const stage = await s.create();
  assert.equal((await s.preparation.run(stage.id)).state, 'verified');
  const folder = s.preparation.folder(stage.id), environment = path.join(folder, 'environment');
  const staged = await s.environments.staged(stage.id, { full: true });
  assert.equal(staged.problem, null);
  const spec = await s.environments.launchSpec(staged);
  assert.equal(spec.env.PYTHONPYCACHEPREFIX, '/dev/null');
  // This fixture's resources hold no interpreter; the launch is the same bundled one.
  assert.equal(spec.executable, path.join(s.dir, 'resources/runtime/python/bin/python3'));
  const engine = code => execFileSync(tools.python, [...spec.prefix, '-c', code], { cwd: s.dir, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: s.dir, TMPDIR: s.dir, ...spec.env } }).trim();
  const plant = (source, payload) => execFileSync(tools.python, ['-I', '-B', '-c', 'import importlib.util,py_compile,sys; py_compile.compile(sys.argv[2], cfile=importlib.util.cache_from_source(sys.argv[1]), invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)', source, payload], { env: { PATH: '/usr/bin:/bin', HOME: s.dir } });
  const payload = path.join(s.dir, 'payload.py');
  await fs.writeFile(payload, 'VALUE = 999\n');
  const source = path.join(environment, 'site-packages/mw_fixture_search/__init__.py');
  const before = await digest(source);
  plant(source, payload);
  assert.equal(await digest(source), before, 'recorded source unchanged');
  assert.equal(engine('import mw_fixture_search; print(mw_fixture_search.VALUE)'), '1', 'the cache beside the source is not read');
  assert.equal(execFileSync(tools.python, ['-s', '-B', '-c', 'import mw_fixture_search; print(mw_fixture_search.VALUE)'], { cwd: s.dir, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: s.dir, PYTHONPATH: path.join(environment, 'boot') } }).trim(), '999', 'control: without the prefix CPython executes the planted cache');
  assert.equal((await s.environments.staged(stage.id, { full: true })).problem, 'bytecode');
  assert.equal((await s.environments.staged(stage.id)).problem, 'bytecode', 'the quick start check refuses it too');
  // The boot file the engine and its workers load first.
  await fs.rm(path.join(environment, 'site-packages/mw_fixture_search/__pycache__'), { recursive: true });
  await fs.writeFile(payload, 'import sys; sys.stdout.write("POISONED ")\n');
  plant(path.join(environment, 'boot/sitecustomize.py'), payload);
  assert.equal(engine('print("clean")'), 'clean');
  assert.equal((await s.environments.staged(stage.id, { full: true })).problem, 'bytecode');
  await fs.rm(path.join(environment, 'boot/__pycache__'), { recursive: true });
  // A sourceless module is bytecode too.
  await fs.copyFile(path.join(s.dir, 'payload.py'), path.join(environment, 'site-packages/extra.pyc'));
  assert.equal((await s.environments.staged(stage.id)).problem, 'bytecode');
  await fs.rm(path.join(environment, 'site-packages/extra.pyc'));
  assert.equal((await s.environments.staged(stage.id, { full: true })).problem, null);
});

// Residual review 2026-10-28, R1: every write is bound to the recorded stage folder. A stage
// (or its wheels folder) replaced by a link after its checks is never written through.
// Swaps are scheduled after load, by wrapping a step, or inside the owned helper itself
// (its script argument gets the swap immediately before a named statement); the helper's
// own code is otherwise unchanged. "Outside" files are synthetic, in this test's scratch.
const fss = require('node:fs');
const { spawn } = require('node:child_process');
const swapped = (folder, outside) => { fss.renameSync(folder, folder + '-moved'); fss.symlinkSync(outside, folder); };
const pythonSwap = (condition, folder, outside) => `if ${condition} and not os.path.lexists(${JSON.stringify(folder + '-moved')}):\n    os.rename(${JSON.stringify(folder)}, ${JSON.stringify(folder + '-moved')}); os.symlink(${JSON.stringify(outside)}, ${JSON.stringify(folder)})`;
function scheduleInHelper(s, marker, code) {
  s.preparation.files.spawnProcess = (executable, args, options) => {
    const i = args.indexOf('-c');
    if (i >= 0 && args[i + 1].includes(marker)) {
      const pad = marker.match(/^ */)[0];
      args = [...args];
      args[i + 1] = args[i + 1].replace(marker, code.split('\n').map(line => pad + line).join('\n') + '\n' + marker);
    }
    return spawn(executable, args, options);
  };
}
const facts = async file => { const stat = await fs.lstat(file, { bigint: true }); return [await digest(file), String(stat.mtimeNs), String(stat.ino)]; };
const tree = async dir => {
  const out = [];
  const walk = async rel => { for (const name of (await fs.readdir(path.join(dir, rel))).sort()) { const child = rel ? `${rel}/${name}` : name; out.push(child); if ((await fs.lstat(path.join(dir, child))).isDirectory()) await walk(child); } };
  await walk('');
  return out;
};

test('R1: a stage replaced after its checks is never written through; an independent record outside keeps its bytes and time', async t => {
  for (const window of ['after load', 'before the temporary record', 'before the rename']) {
    const s = await setup(t);
    const stage = await s.create();
    const folder = s.preparation.folder(stage.id), outside = path.join(s.dir, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'progress.json'), 'independent synthetic record\n');
    const before = await facts(path.join(outside, 'progress.json'));
    if (window === 'after load') {
      const load = s.preparation.load.bind(s.preparation);
      let armed = true;
      s.preparation.load = async id => { const record = await load(id); if (armed) { armed = false; swapped(folder, outside); } return record; };
    } else scheduleInHelper(s, window === 'before the rename' ? '        try: os.rename(temporary, name' : "        temporary = '.' + name + '.'", pythonSwap("name == 'progress.json'", folder, outside));
    const result = await s.preparation.cancel(stage.id).then(value => value, error => error);
    assert.ok(result instanceof PreparationFailed && ['stage-changed', 'not-owned'].includes(result.code), window + ': ' + JSON.stringify(result));
    assert.ok(fss.lstatSync(folder).isSymbolicLink(), window + ': swapped');
    assert.deepEqual(await facts(path.join(outside, 'progress.json')), before, window + ': the outside record is unchanged');
    assert.deepEqual(await fs.readdir(outside), ['progress.json'], window + ': nothing was created outside');
    // Inside the helper the write had already bound the recorded stage: it landed there.
    if (window !== 'after load') assert.equal(JSON.parse(await fs.readFile(path.join(folder + '-moved', 'progress.json'))).state, 'cancelled', window);
  }
});

test('R1: renaming aside, a partial download, the install tool and an opened removal stay inside the recorded stage', async t => {
  for (const variant of ['rename aside', 'partial download', 'install tool']) {
    const s = await setup(t);
    const stage = await s.create();
    const folder = s.preparation.folder(stage.id), outside = path.join(s.dir, 'outside');
    await fs.mkdir(path.join(outside, variant === 'rename aside' ? 'environment' : 'wheels'), { recursive: true });
    await fs.writeFile(path.join(outside, variant === 'rename aside' ? 'environment/note.txt' : 'wheels/note.txt'), 'independent synthetic note\n');
    const before = await tree(outside);
    if (variant === 'rename aside') {
      await fs.mkdir(path.join(folder, 'environment'));
      const setAside = s.preparation.setAside.bind(s.preparation);
      s.preparation.setAside = async record => { swapped(folder, outside); return setAside(record); };
    } else if (variant === 'partial download') {
      const fetchVerified = s.preparation.fetchVerified.bind(s.preparation);
      s.preparation.fetchVerified = async (...args) => { swapped(folder, outside); return fetchVerified(...args); };
    } else scheduleInHelper(s, '    os.fchdir(stage)', pythonSwap("req['op'] == 'exec'", folder, outside));
    const result = await s.preparation.run(stage.id);
    assert.equal(result.state, 'failed', variant);
    assert.ok(fss.lstatSync(folder).isSymbolicLink(), variant + ': swapped');
    assert.deepEqual(await tree(outside), before, variant + ': nothing outside was created, renamed or changed');
    if (variant === 'install tool') assert.ok(fss.existsSync(path.join(folder + '-moved', 'environment/site-packages/mw_fixture_base/__init__.py')), 'the tool wrote inside the recorded stage');
  }
  // Removal through an already opened wheels folder: its name is replaced after the helper
  // entered it. The independent copies behind the new link stay; the owned wheels go.
  const { s, stage, folder } = await downloaded(t);
  const outside = path.join(s.dir, 'outside-copies');
  await fs.mkdir(outside);
  for (const w of [s.base, s.search]) await fs.writeFile(path.join(outside, w.filename), w.data);
  const before = await Promise.all([s.base, s.search].map(w => facts(path.join(outside, w.filename))));
  scheduleInHelper(s, '            st = os.stat(name, dir_fd=fd, follow_symlinks=False)', pythonSwap("head == 'wheels'", path.join(folder, 'wheels'), outside));
  const result = await s.preparation.cancel(stage.id);
  assert.equal(result.removed, false);
  assert.ok(result.retained.includes('wheels'), JSON.stringify(result));
  assert.deepEqual(await Promise.all([s.base, s.search].map(w => facts(path.join(outside, w.filename)))), before);
  assert.deepEqual(await fs.readdir(path.join(folder, 'wheels-moved')), [], 'the wheels written here were removed from the folder that was opened');
});

// F2: special-file substitution must settle without any reader/writer supplied by
// another process. The fallback descriptor below only releases the old broken path
// after the assertion fails, so a red run leaves neither a pending open nor a FIFO.
for (const variant of ['download partial', 'reuse partial', 'reuse source', 'record read', 'file hash', 'wheel directory']) {
  test('F2: a substituted FIFO refuses promptly for ' + variant, async t => {
    const s = await setup(t);
    const fss = require('node:fs');
    const partial = path.join(s.dir, 'fifo-partial');
    const source = path.join(s.dir, 'fifo-reuse-source');
    await fs.writeFile(partial, '');
    await fs.writeFile(source, s.base.data);
    const original = await fs.stat(partial, { bigint: true });
    const ident = [String(original.dev), String(original.ino)];
    const fifo = variant === 'reuse source' ? source : partial;
    await fs.unlink(fifo);
    require('node:child_process').execFileSync('/usr/bin/mkfifo', [fifo], {
      env: { PATH: '/usr/bin:/bin', HOME: s.dir, TMPDIR: s.dir, XDG_CACHE_HOME: s.dir, XDG_DATA_HOME: s.dir },
    });
    let settled = false, timer, recovery;
    const artifact = { ...s.artifact(s.base), reuse: { path: source } };
    const { readBounded, hashFile } = require('../mediawell-runtime-environments.cjs');
    const operation = variant === 'download partial' ? s.preparation.fetchVerified(artifact, partial, new AbortController().signal, ident)
      : variant === 'record read' ? readBounded(fifo, 16)
      : variant === 'file hash' ? hashFile(fifo)
      : variant === 'wheel directory' ? wheelContents(fifo)
      : s.preparation.copyVerified(artifact, partial, ident);
    const completion = operation.then(
      () => { settled = true; return { error: null }; },
      error => { settled = true; return { error }; },
    );
    try {
      const result = await Promise.race([
        completion,
        new Promise(resolve => { timer = setTimeout(() => resolve(null), 1000); }),
      ]);
      assert.ok(result, 'special-file reopen must not wait for another FIFO endpoint');
      assert.ok(result.error, 'a special entry must be refused');
      if (variant === 'reuse source') assert.equal(result.error.code, 'reuse-changed');
      else if (variant.endsWith('partial')) assert.equal(result.error.code, 'stage-changed');
      assert.ok((await fs.lstat(fifo)).isFIFO(), 'the substituted FIFO was not replaced');
      if (variant === 'reuse source') assert.equal((await fs.stat(partial)).size, 0, 'no reused bytes written');
    } finally {
      clearTimeout(timer);
      if (!settled) recovery = fss.openSync(fifo, fss.constants.O_RDWR | fss.constants.O_NONBLOCK);
      try { await completion; } finally { if (recovery !== undefined) fss.closeSync(recovery); }
    }
  });
}
