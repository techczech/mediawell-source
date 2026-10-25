'use strict';
// Startup recovery from every durable write and rename boundary of Open and Remove.
// Each case rebuilds exactly what a process death after that write leaves on disk,
// from a real example the module created, then restarts the lifecycle. Synthetic
// fixtures under .build; the engine is a recorded fake.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { root, seed, assets, fixture, fakeEngine, settings, start, snapshot, tree, plantEngineOutput } = require('./fixtures/teaching-fakes.cjs');
const ownedBytes = id => JSON.stringify({ format: 'mediawell-teaching-owned/1', id, files: seed });
const read = file => fs.readFile(file, 'utf8').then(JSON.parse);

// A real opened example, its committed record, and the record as it stood before Open.
async function opened(support) {
  const { runtime } = fakeEngine(), visibility = settings();
  const teaching = await start(support, runtime, visibility);
  const before = await read(path.join(support, 'teaching/state.json')).catch(() => null);
  await teaching.change({ action: 'open' });
  return { runtime, visibility, record: await read(path.join(support, 'teaching/state.json')), before };
}
const write = (support, value) => fs.writeFile(path.join(support, 'teaching/state.json'), JSON.stringify(value), { mode: 0o600 });
const blank = { format: 'mediawell-teaching/1', revision: 3, example: 'absent', project: 'library', tried: ['import'], exampleId: null, rootName: null, root: null, pending: null, events: [] };

test('every Open boundary recovers to the library with nothing of the interrupted copy left, and Open then works', async () => fixture(async support => {
  const boundaries = {
    // after the pending record, before the staging folder
    'pending-only': async () => {},
    'staging-folder': async (dir, id) => fs.mkdir(path.join(dir, '.staging-' + id), { mode: 0o700 }),
    'partial-ownership-record': async (dir, id) => { await fs.mkdir(path.join(dir, '.staging-' + id), { mode: 0o700 }); await fs.writeFile(path.join(dir, '.staging-' + id, 'owned.json'), ownedBytes(id).slice(0, 25), { mode: 0o600 }); },
    'partial-seed-copy': async (dir, id) => {
      const staging = path.join(dir, '.staging-' + id);
      await fs.mkdir(staging, { mode: 0o700 }); await fs.writeFile(path.join(staging, 'owned.json'), ownedBytes(id), { mode: 0o600 });
      for (const sub of ['inputs', 'data']) await fs.mkdir(path.join(staging, sub), { mode: 0o700 });
      await fs.copyFile(path.join(assets, seed[0].name), path.join(staging, 'inputs', seed[0].name));
      const bytes = await fs.readFile(path.join(assets, seed[1].name));
      await fs.writeFile(path.join(staging, 'inputs', seed[1].name), bytes.subarray(0, 1000), { mode: 0o600 });
    },
    'complete-staging': async (dir, id) => {
      const staging = path.join(dir, '.staging-' + id);
      await fs.mkdir(staging, { mode: 0o700 }); await fs.writeFile(path.join(staging, 'owned.json'), ownedBytes(id), { mode: 0o600 });
      for (const sub of ['inputs', 'data']) await fs.mkdir(path.join(staging, sub), { mode: 0o700 });
      for (const file of seed) await fs.copyFile(path.join(assets, file.name), path.join(staging, 'inputs', file.name));
    },
    // renamed into place, root identity not yet saved (exampleId still null)
    'renamed-before-root-save': 'renamed',
    // root saved, engine switched and the seed import partly written
    'root-saved-engine-wrote': 'saved',
  };
  for (const [name, make] of Object.entries(boundaries)) {
    const where = path.join(support, name); await fs.mkdir(where, { mode: 0o700 });
    const dir = path.join(where, 'teaching');
    const { runtime, record } = await opened(where);
    const id = record.exampleId;
    const pendingBefore = { ...blank, events: record.events.slice(0, -1), pending: { action: 'open', id } };
    if (make === 'renamed' || make === 'saved') {
      await plantEngineOutput(path.join(dir, 'example/data'));
      await write(where, make === 'saved' ? { ...pendingBefore, exampleId: id, rootName: 'example', root: record.root } : pendingBefore);
    } else {
      await fs.rm(path.join(dir, 'example'), { recursive: true });
      await make(dir, id);
      await write(where, pendingBefore);
    }
    const teaching = await start(where, runtime, settings());
    assert.deepEqual(teaching.initialProject, { data: path.join(where, 'data'), importRoot: null }, name);
    const state = await teaching.state();
    assert.equal(state.project, 'library', name); assert.notEqual(state.example, 'open', name);
    assert.match(state.notice, /interrupted/, name);
    assert.deepEqual(state.tried, ['import'], name + ': lifecycle progress kept');
    assert.deepEqual(await tree(dir), ['state.json'], name + ': the interrupted copy is gone');
    assert.equal((await teaching.change({ action: 'open' })).project, 'example', name + ': Open works again');
    assert.equal((await teaching.change({ action: 'remove' })).example, 'removed', name + ': Remove works again');
  }
}));

test('a renamed example whose record was never saved is adopted, not bricked, when its content is not provably ours', async () => fixture(async support => {
  const { runtime, record } = await opened(support);
  const dir = path.join(support, 'teaching');
  await fs.writeFile(path.join(dir, 'example/data/personal-notes.txt'), 'mine');
  await write(support, { ...blank, pending: { action: 'open', id: record.exampleId } });
  const before = await snapshot(path.join(dir, 'example'));
  let teaching = await start(support, runtime, settings());
  let state = await teaching.state();
  assert.equal(state.example, 'open'); assert.equal(state.project, 'library'); assert.match(state.notice, /reopened safely/);
  assert.deepEqual(await snapshot(path.join(dir, 'example')), before, 'kept byte-identical');
  await assert.rejects(teaching.change({ action: 'remove' }), /kept the teaching example folder/, 'Remove is offered and refuses truthfully');
  await fs.rm(path.join(dir, 'example/data/personal-notes.txt'));
  teaching = await start(support, runtime, settings());
  assert.equal((await teaching.change({ action: 'remove' })).example, 'removed');
  // An untracked example folder with no pending intent (record set aside or lost) is adopted too.
  ({ record: state } = await opened(support));
  await write(support, blank);
  teaching = await start(support, runtime, settings());
  state = await teaching.state();
  assert.equal(state.example, 'open'); assert.match(state.notice, /kept a teaching example folder/);
  assert.equal((await teaching.change({ action: 'open' })).project, 'example', 'the adopted example reopens after verification');
  assert.equal((await teaching.change({ action: 'remove' })).example, 'removed');
  assert.deepEqual(await tree(dir), ['state.json']);
}));

test('every Remove boundary finishes the verified removal, and never reports removed while its tree remains', async () => fixture(async support => {
  const boundaries = [
    // pending saved while the example engine still ran
    ['pending-example-active', { project: 'example' }, async () => {}],
    ['pending-library-active', {}, async () => {}],
    // renamed to quarantine, record still names example (the rename-then-save window)
    ['quarantined-before-save', {}, async (dir, id) => fs.rename(path.join(dir, 'example'), path.join(dir, '.removing-' + id))],
    ['quarantine-saved', { quarantine: true }, async (dir, id) => fs.rename(path.join(dir, 'example'), path.join(dir, '.removing-' + id))],
    // part-way through unlinking: some files gone, the ownership record still present
    ['partly-unlinked', { quarantine: true }, async (dir, id) => {
      const q = path.join(dir, '.removing-' + id); await fs.rename(path.join(dir, 'example'), q);
      await fs.rm(path.join(q, 'inputs', seed[0].name)); await fs.rm(path.join(q, 'data/transcripts'), { recursive: true });
    }],
    ['only-ownership-record', { quarantine: true }, async (dir, id) => {
      const q = path.join(dir, '.removing-' + id); await fs.rename(path.join(dir, 'example'), q);
      for (const entry of ['inputs', 'data']) await fs.rm(path.join(q, entry), { recursive: true });
    }],
    ['empty-quarantine', { quarantine: true }, async (dir, id) => {
      const q = path.join(dir, '.removing-' + id); await fs.rename(path.join(dir, 'example'), q);
      for (const entry of await fs.readdir(q)) await fs.rm(path.join(q, entry), { recursive: true });
    }],
    ['tree-gone-before-commit', { quarantine: true }, async dir => fs.rm(path.join(dir, 'example'), { recursive: true })],
  ];
  for (const [name, fields, make] of boundaries) {
    const where = path.join(support, name); await fs.mkdir(where, { mode: 0o700 });
    const dir = path.join(where, 'teaching');
    const { runtime, record } = await opened(where);
    await plantEngineOutput(path.join(dir, 'example/data'));
    await make(dir, record.exampleId);
    await write(where, { ...record, project: fields.project ?? 'library', rootName: fields.quarantine ? '.removing-' + record.exampleId : 'example', pending: { action: 'remove', id: record.exampleId } });
    const visibility = settings(true);
    const teaching = await start(where, runtime, visibility);
    assert.deepEqual(teaching.initialProject, { data: path.join(where, 'data'), importRoot: null }, name);
    const state = await teaching.state();
    assert.equal(state.example, 'removed', name); assert.equal(state.project, 'library', name);
    assert.equal(state.hidden, true, name + ': removal hides Get started');
    assert.deepEqual(await tree(dir), ['state.json'], name + ': nothing of the example remains');
  }
  // A quarantined tree that is not provably ours is kept and the removal is not reported done.
  const where = path.join(support, 'quarantine-unknown'); await fs.mkdir(where, { mode: 0o700 });
  const dir = path.join(where, 'teaching');
  const { runtime, record } = await opened(where);
  await fs.writeFile(path.join(dir, 'example/data/personal-notes.txt'), 'mine');
  const quarantine = path.join(dir, '.removing-' + record.exampleId);
  await fs.rename(path.join(dir, 'example'), quarantine);
  await write(where, { ...record, project: 'library', pending: { action: 'remove', id: record.exampleId } });
  const before = await snapshot(quarantine);
  const teaching = await start(where, runtime, settings());
  const state = await teaching.state();
  assert.equal(state.example, 'open', 'never removed while its owned tree is present'); assert.match(state.notice, /could not be removed safely/);
  assert.deepEqual(await snapshot(quarantine), before);
  const kept = await read(path.join(dir, 'state.json'));
  assert.equal(kept.rootName, '.removing-' + record.exampleId, 'the record now tracks the quarantine name');
  await assert.rejects(teaching.change({ action: 'remove' }), /kept the teaching example folder/);
  await fs.rm(path.join(quarantine, 'data/personal-notes.txt'));
  assert.equal((await teaching.change({ action: 'remove' })).example, 'removed');
  assert.deepEqual(await tree(dir), ['state.json']);
}));

test('records written before this repair stay readable', async () => fixture(async support => {
  const { runtime, record } = await opened(support);
  // The earlier format: no visibility field, and an ownership record with a creation time.
  const { visibility, ...older } = record;
  assert.equal(visibility, null);
  const ownedFile = path.join(support, 'teaching/example/owned.json');
  const owned = await read(ownedFile);
  await fs.writeFile(ownedFile, JSON.stringify({ ...owned, created: '2026-10-24T20:00:00.000Z' }), { mode: 0o600 });
  await write(support, older);
  const teaching = await start(support, runtime, settings());
  assert.equal((await teaching.state()).project, 'example');
  assert.equal((await teaching.change({ action: 'remove' })).example, 'removed');
}));

test('the separate Settings CLI refuses inference changes when the Get started record is damaged and an example search runs', async () => fixture(async support => {
  await fs.chmod(support, 0o700);
  const cli = (...args) => new Promise((resolve, reject) => {
    // MEDIAWELL_SUPPORT always names the synthetic fixture, never real application support.
    const child = spawn(process.execPath, [path.join(root, 'desktop/mediawell-cli.mjs'), ...args], { env: { PATH: process.env.PATH, HOME: support, MEDIAWELL_SUPPORT: support }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', c => { out += c; }); child.stderr.on('data', c => { err += c; });
    child.once('error', reject); child.once('exit', code => resolve({ code, out, err }));
  });
  assert.equal((await cli('settings', 'set', 'remote_url', 'https://worker-one.example.test')).code, 0, 'never-used Get started: the library guard applies');
  const { record } = await opened(support);
  await fs.writeFile(path.join(support, 'teaching/example/data/desktop-inference-active.json'), JSON.stringify({ pid: process.pid, count: 1 }));
  let result = await cli('settings', 'set', 'remote_url', 'https://worker-two.example.test');
  assert.notEqual(result.code, 0); assert.match(result.err, /current search or answer/);
  await fs.writeFile(path.join(support, 'teaching/state.json'), '{"damaged"', { mode: 0o600 });
  result = await cli('settings', 'set', 'remote_url', 'https://worker-two.example.test');
  assert.notEqual(result.code, 0); assert.match(result.err, /could not be checked/);
  await write(support, { ...record, project: 'example', rootName: null });
  result = await cli('settings', 'set', 'remote_url', 'https://worker-two.example.test');
  assert.notEqual(result.code, 0, 'an incoherent record fails closed'); assert.match(result.err, /could not be checked/);
  assert.equal((await cli('settings', 'get', 'remote_url')).out.trim().includes('worker-one'), true, 'no refused change was written');
}));
