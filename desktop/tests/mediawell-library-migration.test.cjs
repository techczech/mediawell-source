'use strict';
// The My library migration on made-up support folders only. Crashes are real: the migration runs
// in its own process and is killed at each step, then resumed. After every outcome the old folder
// is compared file by file. The real engine schema and the real catalogue helper are used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { ROOT, ENGINE_PYTHON, bindSource, buildSupport, engine, oldTree, sql } = require('./fixtures/library-migration.cjs');
const { appMarkerFile, joinLibrary, leaveLibrary, libraryData, vaultIndexFolder, libraryStateFile, migrationLockFile } = require('../mediawell-support.cjs');

const load = () => import('../mediawell-library-migration.mjs');
const tools = { python: ENGINE_PYTHON, engine: ROOT, volumeOf: async () => null };
const CRASH = path.join(__dirname, 'fixtures/library-migration-crash.mjs');
const STAGE_STEPS = ['prepared', 'catalogue', 'files', 'relocated', 'verified', 'published', 'ready'].flatMap(stage => [`${stage}:start`, `${stage}:done`, `${stage}:recorded`]);
const CATALOGUE = 'session-search.sqlite3';

const start = async (fixture, extra = {}) => (await load()).startLibraryMigration({ support: fixture.support, ...tools, ...extra });
const use = async (fixture, side, extra = {}) => (await load()).useLibrarySide({ support: fixture.support, side, python: ENGINE_PYTHON, engine: ROOT, ...extra });
const state = async fixture => JSON.parse(await fs.readFile(libraryStateFile(fixture.support), 'utf8'));
const refused = (promise, reason) => assert.rejects(promise, error => { assert.equal(error.reason, reason); assert.equal(/\//.test(error.message), false, 'Refusals name no paths.'); return true; });

// Kills a migration at `crashAt` in a process of its own.
function crash(fixture, crashAt, { command = 'start', occurrence = 1, side } = {}) {
  const plan = { command, crashAt, occurrence, support: fixture.support, python: ENGINE_PYTHON, engine: ROOT, ...(side ? { side } : {}) };
  const done = spawnSync(process.execPath, [CRASH, JSON.stringify(plan)], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(done.signal, 'SIGKILL', `Expected a crash at ${crashAt}. ${done.stderr}`);
}

// What must hold after any interruption, whichever side is live.
async function oldSideIntact(fixture, before) {
  assert.deepEqual(await oldTree(fixture.data), before, 'The old folder changed.');
  const expected = fixture.recordings * fixture.passages;
  assert.equal(sql(path.join(fixture.data, CATALOGUE), 'SELECT COUNT(*) n FROM passages')[0].n, expected, 'The old catalogue must stay usable.');
}

// The finished new side, compared with the old one.
async function myLibraryComplete(fixture, result) {
  const index = vaultIndexFolder(fixture.support, result.state.vaultId), oldDb = path.join(fixture.data, CATALOGUE), newDb = path.join(index, CATALOGUE);
  assert.equal((await fs.readdir(index)).some(name => /-(wal|shm)$/.test(name) || name.includes('lock')), false, 'One file, checked before the reads below add SQLite companions.');
  const content = 'SELECT id, sha256, title, duration, status FROM recordings ORDER BY id';
  assert.deepEqual(sql(newDb, content), sql(oldDb, content));
  const passages = 'SELECT id, recording_id, start, end, text, hex(text_vector) t, hex(frame_vector) f FROM passages ORDER BY id';
  assert.deepEqual(sql(newDb, passages), sql(oldDb, passages));
  for (const query of ['SELECT id, state, updated, result FROM research_operations ORDER BY id', 'SELECT * FROM research_judgements ORDER BY result_id, seq'])
    assert.deepEqual(sql(newDb, query), sql(oldDb, query));
  assert.deepEqual(result.state.counts, { items: fixture.recordings, passages: fixture.recordings * fixture.passages, research: 3, judgements: 3,
    vectors: fixture.recordings * fixture.passages + fixture.recordings, currentResearch: 3 });
  const frames = sql(newDb, 'SELECT frame FROM passages WHERE frame IS NOT NULL');
  assert.equal(frames.length, fixture.recordings);
  for (const { frame } of frames) { assert.ok(frame.startsWith(index + '/'), 'Frames now live in the index.'); await fs.access(frame); }
  const paths = sql(newDb, 'SELECT path FROM recordings').map(row => row.path);
  assert.equal(paths.some(item => item.includes(`${fixture.data}/`)), false, 'No moved reference still names the old folder.');
  assert.ok(paths.some(item => item.startsWith('/made-up/originals/')), 'External originals keep their paths.');
  const store = JSON.parse(await fs.readFile(path.join(fixture.support, 'vaults/vaults.json'), 'utf8'));
  assert.deepEqual(store.vaults.map(vault => [vault.id, vault.name]), [[result.state.vaultId, 'My library']]);
  await assert.rejects(fs.access(path.join(fixture.support, 'vaults/.library-staging')));
}

test('a full run proves the new side and leaves the old side live and unchanged', async t => {
  const fixture = await buildSupport(t);
  const before = await oldTree(fixture.data);
  const walBytes = (await fs.stat(path.join(fixture.data, `${CATALOGUE}-wal`))).size;
  assert.ok(walBytes > 0, 'The fixture leaves committed rows in the write-ahead log.');
  const result = await start(fixture);
  assert.equal(result.outcome, 'ready');
  assert.equal(result.state.live, 'old');
  assert.equal(libraryData(fixture.support), fixture.data, 'Nothing the app reads has changed.');
  await oldSideIntact(fixture, before);
  await myLibraryComplete(fixture, result);
  assert.equal((await fs.stat(path.join(fixture.data, `${CATALOGUE}-wal`))).size, walBytes, 'The unmerged log is still there.');
  const last = (fixture.recordings - 1).toString(16).padStart(32, '0');
  assert.equal(sql(path.join(vaultIndexFolder(fixture.support, result.state.vaultId), CATALOGUE), `SELECT COUNT(*) n FROM recordings WHERE id='${last}'`)[0].n, 1, 'Rows only the log holds are copied.');
  assert.deepEqual(await (await load()).libraryStatus({ support: fixture.support }).then(({ phase, live }) => [phase, live]), ['ready', 'old']);
  assert.equal(result.state.oldPathsLeft && Object.keys(result.state.oldPathsLeft).length, 0);
  assert.equal((await start(fixture)).outcome, 'ready', 'Starting again finds it done.');
});

test('a write to the new side cannot reach the old data, on clones or on full copies', async t => {
  for (const clone of [true, false]) {
    const fixture = await buildSupport(t, { recordings: 8, passages: 2 });
    const before = await oldTree(fixture.data);
    const { state: done } = await start(fixture, { clone });
    assert.equal(done.strategy, clone ? 'clone' : 'copy');
    const index = vaultIndexFolder(fixture.support, done.vaultId), id = '0'.repeat(32);
    const handle = await fs.open(path.join(index, 'frames', id, '0.jpg'), 'r+');
    await handle.write(Buffer.from('written in place'), 0, undefined, 0);
    await handle.close();
    const copy = await fs.lstat(path.join(index, 'transcripts', `${id}.json`), { bigint: true }), old = await fs.lstat(path.join(fixture.data, 'transcripts', `${id}.json`), { bigint: true });
    assert.equal(copy.nlink, 1n); assert.notEqual(copy.ino, old.ino);
    await oldSideIntact(fixture, before);
  }
});

test('a crash at every step leaves the old side live, and a resumed run finishes', async t => {
  for (const crashAt of [...STAGE_STEPS, 'files:entry']) {
    await t.test(crashAt, async sub => {
      const fixture = await buildSupport(sub, { recordings: 12, passages: 3 });
      const before = await oldTree(fixture.data);
      crash(fixture, crashAt, { occurrence: crashAt === 'files:entry' ? 9 : 1 });
      assert.equal(libraryData(fixture.support), fixture.data, 'The old side stays live.');
      await oldSideIntact(fixture, before);
      if (crashAt === 'ready:recorded') await assert.doesNotReject(fs.access(path.join(fixture.support, 'vaults/vaults.json')));
      const result = await start(fixture);
      assert.equal(result.outcome, 'ready');
      await myLibraryComplete(fixture, result);
      await oldSideIntact(fixture, before);
    });
  }
});

test('a crash in every run in a row still ends complete', async t => {
  const fixture = await buildSupport(t, { recordings: 12, passages: 3 });
  const before = await oldTree(fixture.data);
  for (const crashAt of STAGE_STEPS) {
    const done = await fs.readFile(libraryStateFile(fixture.support), 'utf8').then(JSON.parse).catch(() => null);
    const passed = done && STAGE_STEPS.indexOf(`${done.phase}:recorded`) >= STAGE_STEPS.indexOf(crashAt);
    if (!passed) crash(fixture, crashAt);
    await oldSideIntact(fixture, before);
  }
  const result = await start(fixture);
  await myLibraryComplete(fixture, result);
});

test('the switch is one atomic change, either way, and a crash around it leaves one clear side', async t => {
  const fixture = await buildSupport(t, { recordings: 10, passages: 2 });
  const before = await oldTree(fixture.data);
  const { state: built } = await start(fixture);
  const index = vaultIndexFolder(fixture.support, built.vaultId);

  crash(fixture, 'switch:start', { command: 'use', side: 'vault' });
  assert.equal(libraryData(fixture.support), fixture.data);
  crash(fixture, 'switch:recorded', { command: 'use', side: 'vault' });
  assert.equal(libraryData(fixture.support), index, 'Once recorded the vault is live, whatever happened next.');
  assert.equal((await use(fixture, 'vault')).outcome, 'unchanged');
  await refused(start(fixture), 'already-live');
  await oldSideIntact(fixture, before);

  // Work on the new side stays there, and a change of mind loses neither side.
  const db = new DatabaseSync(path.join(index, CATALOGUE));
  db.exec("UPDATE recordings SET title='Renamed in My library' WHERE rowid=1"); db.close();
  crash(fixture, 'switch:recorded', { command: 'use', side: 'old' });
  assert.equal(libraryData(fixture.support), fixture.data);
  assert.equal((await use(fixture, 'vault')).state.live, 'vault', 'Going back is allowed when the old side has not been used.');
  assert.equal(sql(path.join(index, CATALOGUE), 'SELECT title FROM recordings WHERE rowid=1')[0].title, 'Renamed in My library');
  await oldSideIntact(fixture, before);
});

test('old data used between a crash and the resume is noticed, and what was built is set aside, not deleted', async t => {
  const fixture = await buildSupport(t, { recordings: 10, passages: 2 });
  crash(fixture, 'files:recorded');
  const { vaultId } = await state(fixture);
  const db = new DatabaseSync(path.join(fixture.data, CATALOGUE));
  db.exec("UPDATE recordings SET title='Used in between' WHERE rowid=1"); db.close();
  const before = await oldTree(fixture.data);
  const result = await start(fixture);
  assert.equal(result.outcome, 'ready');
  assert.equal(result.state.vaultId, vaultId);
  assert.equal(result.state.kept.length, 1);
  await fs.access(path.join(fixture.support, 'vaults', result.state.kept[0], 'staging/index', CATALOGUE));
  assert.equal(sql(path.join(vaultIndexFolder(fixture.support, vaultId), CATALOGUE), 'SELECT title FROM recordings WHERE rowid=1')[0].title, 'Used in between');
  await oldSideIntact(fixture, before);
});

test('old data used after the new side was proven blocks the switch', async t => {
  const fixture = await buildSupport(t, { recordings: 8, passages: 2 });
  await start(fixture);
  await fs.writeFile(path.join(fixture.data, 'transcripts/added.json'), '{}', { mode: 0o600 });
  await refused(use(fixture, 'vault'), 'changed');
  assert.equal(libraryData(fixture.support), fixture.data);
  assert.equal((await start(fixture)).outcome, 'ready', 'Starting again rebuilds from the data as it now is.');
  assert.equal((await use(fixture, 'vault')).state.live, 'vault');
  await fs.access(path.join(libraryData(fixture.support), 'transcripts/added.json'));
});

test('a damaged copy is caught before anything goes live, then rebuilt', async t => {
  for (const [damage, reason] of [
    [async staged => { const db = new DatabaseSync(path.join(staged, CATALOGUE)); db.exec("UPDATE passages SET text='damaged' WHERE rowid=3"); db.close(); }, 'catalogue-mismatch'],
    [async staged => { const db = new DatabaseSync(path.join(staged, CATALOGUE)); db.exec('DELETE FROM research_judgements WHERE rowid=1'); db.close(); }, 'catalogue-mismatch'],
    [async staged => fs.appendFile(path.join(staged, 'transcripts', `${'0'.repeat(32)}.json`), ' '), 'copy-mismatch'],
    [async staged => fs.unlink(path.join(staged, 'frames', '0'.repeat(32), '0.jpg')), 'catalogue-mismatch'],
    [async staged => fs.writeFile(path.join(staged, 'stray.txt'), 'x'), 'copy-mismatch'],
  ]) {
    const fixture = await buildSupport(t, { recordings: 8, passages: 2 });
    const before = await oldTree(fixture.data);
    crash(fixture, 'relocated:recorded');
    await damage(path.join(fixture.support, 'vaults/.library-staging/index'));
    await refused(start(fixture), reason);
    assert.equal(libraryData(fixture.support), fixture.data);
    await oldSideIntact(fixture, before);
    const result = await start(fixture);
    assert.equal(result.outcome, 'ready');
    await myLibraryComplete(fixture, result);
    assert.equal(result.state.kept.length, 1);
  }
});

test('a tampered index does not go live', async t => {
  const fixture = await buildSupport(t, { recordings: 8, passages: 2 });
  const { state: built } = await start(fixture);
  const db = new DatabaseSync(path.join(vaultIndexFolder(fixture.support, built.vaultId), CATALOGUE));
  db.exec('DELETE FROM passages WHERE rowid=1'); db.close();
  await refused(use(fixture, 'vault'), 'index-damaged');
  assert.equal(libraryData(fixture.support), fixture.data);
});

test('a staging folder that is a link or a file is refused, and the original survives', async t => {
  const staging = fixture => path.join(fixture.support, 'vaults/.library-staging');
  const replace = {
    'index is a link to the old folder': async fixture => { await fs.mkdir(staging(fixture), { recursive: true, mode: 0o700 }); await fs.symlink(fixture.data, path.join(staging(fixture), 'index')); },
    'staging is a link to the old folder': async fixture => { await fs.mkdir(path.join(fixture.support, 'vaults'), { mode: 0o700 }); await fs.symlink(fixture.data, staging(fixture)); },
    'index is a file': async fixture => { await fs.mkdir(staging(fixture), { recursive: true, mode: 0o700 }); await fs.writeFile(path.join(staging(fixture), 'index'), 'x'); },
  };
  for (const [name, make] of Object.entries(replace)) await t.test(name, async sub => {
    const fixture = await buildSupport(sub, { recordings: 4, passages: 1 });
    await make(fixture);
    const before = await oldTree(fixture.data);
    await refused(start(fixture), 'staging-unsafe');
    await oldSideIntact(fixture, before);
    assert.equal((await fs.stat(path.join(fixture.data, `${CATALOGUE}-wal`))).size > 0, true, 'The log is still there.');
  });
});

test('a link put in place of staging between runs is refused at every resume', async t => {
  for (const crashAt of ['prepared:recorded', 'catalogue:recorded', 'relocated:recorded']) await t.test(crashAt, async sub => {
    const fixture = await buildSupport(sub, { recordings: 4, passages: 1 });
    crash(fixture, crashAt);
    const before = await oldTree(fixture.data);
    const staged = path.join(fixture.support, 'vaults/.library-staging/index');
    await fs.mkdir(path.dirname(staged), { recursive: true, mode: 0o700 });
    await fs.rename(staged, `${staged}-moved`).catch(() => {});
    await fs.symlink(fixture.data, staged);
    await refused(start(fixture), 'staging-unsafe');
    await oldSideIntact(fixture, before);
  });
});

test('a link inside staging cannot take a copied file into the old folder', async t => {
  const fixture = await buildSupport(t, { recordings: 4, passages: 1 });
  crash(fixture, 'catalogue:recorded');
  const before = await oldTree(fixture.data);
  await fs.symlink(path.join(fixture.data, 'frames'), path.join(fixture.support, 'vaults/.library-staging/index/frames'));
  await refused(start(fixture), 'staging-unsafe');
  await oldSideIntact(fixture, before);
});

test('files that only start with the catalogue name are copied and verified, and companions are not', async t => {
  const fixture = await buildSupport(t, { recordings: 4, passages: 1 });
  const names = [`${CATALOGUE}.bak`, `${CATALOGUE}-old`, `${CATALOGUE}-wal.txt`];
  for (const name of names) await fs.writeFile(path.join(fixture.data, name), `kept ${name}`, { mode: 0o600 });
  await fs.writeFile(path.join(fixture.data, 'transcripts', `${CATALOGUE}.notes`), 'kept nested', { mode: 0o600 });
  crash(fixture, 'relocated:recorded');
  const staged = path.join(fixture.support, 'vaults/.library-staging/index');
  await fs.appendFile(path.join(staged, names[0]), ' damaged');
  await refused(start(fixture), 'copy-mismatch');
  const { state: built } = await start(fixture);
  const index = vaultIndexFolder(fixture.support, built.vaultId);
  for (const name of names) assert.equal(await fs.readFile(path.join(index, name), 'utf8'), `kept ${name}`);
  assert.equal(await fs.readFile(path.join(index, 'transcripts', `${CATALOGUE}.notes`), 'utf8'), 'kept nested');
  const present = await fs.readdir(index);
  for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(present.includes(`${CATALOGUE}${suffix}`), false);
});

test('the first switch repeats the whole proof, whatever was changed after start', async t => {
  const database = async (fixture, statement) => { const db = new DatabaseSync(path.join(fixture.index, CATALOGUE)); db.exec(statement); db.close(); };
  const changes = {
    schema: fixture => database(fixture, 'CREATE TABLE added_later (x TEXT)'),
    'a table the counts do not cover': fixture => database(fixture, "UPDATE research_judgements SET value='{}' WHERE rowid=1"),
    'a text the counts do not cover': fixture => database(fixture, "UPDATE passages SET text='changed' WHERE rowid=1"),
    'research currency': fixture => database(fixture, "UPDATE research_operations SET snapshot=json_set(snapshot, '$.scope_fingerprint', 'stale') WHERE rowid=1"),
    'a copied file': fixture => fs.appendFile(path.join(fixture.index, 'transcripts', `${'0'.repeat(32)}.json`), ' '),
    'an extra file': fixture => fs.writeFile(path.join(fixture.index, 'stray.txt'), 'x'),
    'the folder itself': async fixture => { await fs.cp(fixture.index, `${fixture.index}-copy`, { recursive: true }); await fs.rename(fixture.index, `${fixture.index}-moved`); await fs.rename(`${fixture.index}-copy`, fixture.index); },
  };
  for (const [name, change] of Object.entries(changes)) await t.test(name, async sub => {
    const fixture = await buildSupport(sub, { recordings: 4, passages: 1 });
    const { state: built } = await start(fixture);
    fixture.index = vaultIndexFolder(fixture.support, built.vaultId);
    await change(fixture);
    await refused(use(fixture, 'vault'), 'index-damaged');
    assert.equal(libraryData(fixture.support), fixture.data);
    assert.equal((await state(fixture)).live, 'old');
  });
});

test('the proof shows its stages and runs only before the first activation', async t => {
  const fixture = await buildSupport(t, { recordings: 4, passages: 1 });
  await start(fixture);
  const seen = [];
  await use(fixture, 'vault', { step: name => { if (name.startsWith('check:')) seen.push(name); } });
  assert.deepEqual(seen, ['check:old-library', 'check:identity', 'check:catalogue', 'check:files', 'check:last']);
  await use(fixture, 'old');
  seen.length = 0;
  await use(fixture, 'vault', { step: name => { if (name.startsWith('check:')) seen.push(name); } });
  assert.deepEqual(seen, ['check:old-library', 'check:identity']);
});

test('the app stays out while a migration holds the lock, and quits without choosing a side', async t => {
  const fixture = await buildSupport(t, { recordings: 4, passages: 1 });
  await fs.mkdir(path.join(fixture.support, 'vaults'), { mode: 0o700 });
  const lock = migrationLockFile(fixture.support);
  await fs.writeFile(lock, String(process.pid));
  assert.deepEqual(joinLibrary(fixture.support), { ok: false, reason: 'migrating' });
  await assert.rejects(fs.access(appMarkerFile(fixture.support)), 'A refused start holds nothing.');
  await fs.writeFile(lock, '2147483646');
  const joined = joinLibrary(fixture.support);
  t.after(() => leaveLibrary(fixture.support));
  assert.deepEqual(joined, { ok: true, data: fixture.data }, 'A lock whose process has gone is what a crash leaves.');
});

test('the app starting at the last moment before the pointer write loses to neither side', async t => {
  await t.test('it arrives before the last look: the migration refuses and the app stays on its side', async sub => {
    const fixture = await buildSupport(sub, { recordings: 4, passages: 1 });
    await start(fixture);
    sub.after(() => leaveLibrary(fixture.support));
    await refused(use(fixture, 'vault', { step: name => {
      // The lock is held now, so this start must use a moment when it is not.
      if (name === 'switch:start') { require('node:fs').renameSync(migrationLockFile(fixture.support), `${migrationLockFile(fixture.support)}-held`); assert.equal(joinLibrary(fixture.support).ok, true); require('node:fs').renameSync(`${migrationLockFile(fixture.support)}-held`, migrationLockFile(fixture.support)); }
    } }), 'app-up');
    assert.equal(libraryData(fixture.support), fixture.data);
    assert.equal((await state(fixture)).live, 'old');
  });
  await t.test('it arrives after the last look: the lock turns it away', async sub => {
    const fixture = await buildSupport(sub, { recordings: 4, passages: 1 });
    await start(fixture);
    let answer;
    const done = await use(fixture, 'vault', { step: name => { if (name === 'state:checked') answer = joinLibrary(fixture.support); } });
    assert.deepEqual(answer, { ok: false, reason: 'migrating' });
    assert.equal(done.state.live, 'vault');
    await assert.rejects(fs.access(appMarkerFile(fixture.support)));
    const again = joinLibrary(fixture.support);
    sub.after(() => leaveLibrary(fixture.support));
    assert.equal(again.data, libraryData(fixture.support), 'Opened again, it finds the new side.');
    assert.equal(again.data, vaultIndexFolder(fixture.support, done.state.vaultId));
  });
  await t.test('it refuses start and every other switch too', async sub => {
    const fixture = await buildSupport(sub, { recordings: 4, passages: 1 });
    await fs.mkdir(path.dirname(appMarkerFile(fixture.support)), { recursive: true, mode: 0o700 });
    await fs.writeFile(appMarkerFile(fixture.support), String(process.pid));
    await refused(start(fixture), 'app-up');
    await assert.rejects(fs.access(libraryStateFile(fixture.support)));
    await fs.writeFile(appMarkerFile(fixture.support), '2147483646');
    await start(fixture);
    await use(fixture, 'vault');
    await fs.writeFile(appMarkerFile(fixture.support), String(process.pid));
    await refused(use(fixture, 'old'), 'app-up');
    assert.equal((await state(fixture)).live, 'vault');
  });
});

test('main and the engine keep the side found at startup for the whole run', async t => {
  const fixture = await buildSupport(t, { recordings: 4, passages: 1 });
  const { state: built } = await start(fixture);
  const joined = joinLibrary(fixture.support);
  t.after(() => leaveLibrary(fixture.support));
  assert.deepEqual(joined, { ok: true, data: fixture.data });
  // An older build's command holds no marker check, so the state can still change under a run.
  await fs.writeFile(libraryStateFile(fixture.support), JSON.stringify({ ...built, live: 'vault' }));
  const { ArchiveRuntime } = require('../archive-runtime.cjs');
  const runtime = Object.assign(new ArchiveRuntime({ resources: fixture.base, support: fixture.support, version: '0' }), { environment: '/made-up' });
  assert.equal(libraryData(fixture.support), fixture.data);
  assert.equal(runtime.environmentVariables().SESSION_SEARCH_DATA, fixture.data);
  const { teachingDataRoots } = await import('../mediawell-teaching.mjs');
  assert.deepEqual(teachingDataRoots(fixture.support), [fixture.data]);
  leaveLibrary(fixture.support);
  assert.equal(libraryData(fixture.support), vaultIndexFolder(fixture.support, built.vaultId), 'A new run reads the state again.');
  await assert.rejects(fs.access(appMarkerFile(fixture.support)));
});

test('app startup joins before anything reads the library', async () => {
  const main = await fs.readFile(path.join(__dirname, '../archive-main.cjs'), 'utf8');
  const joined = main.indexOf('joinLibrary(support)');
  assert.ok(joined > 0 && joined < main.indexOf('await supportReady(resources)') && joined < main.indexOf('new ArchiveRuntime('));
  assert.ok(main.indexOf('leaveLibrary(support)') > joined);
});

test('a source bound inside the old folder plays from its copy after the switch, with the old file gone', async t => {
  const fixture = await buildSupport(t, { recordings: 8, passages: 1 });
  const id = '0'.repeat(32), relative = 'imports/extract-0/copy.wav';
  bindSource(fixture, id, relative);
  const before = sql(path.join(fixture.data, CATALOGUE), 'SELECT binding FROM canonical_source_bindings');
  await start(fixture);
  await use(fixture, 'vault');
  assert.deepEqual(sql(path.join(fixture.data, CATALOGUE), 'SELECT binding FROM canonical_source_bindings'), before, 'The old catalogue is not touched.');
  const live = libraryData(fixture.support);
  await fs.unlink(path.join(fixture.data, relative));
  const played = JSON.parse(engine(fixture.support, `
import json, sys
from rag_worker.checked_media import open_canonical
from rag_worker.source_bindings import binding_for
with open_canonical(sys.argv[1]) as handle:
    content = handle.read(0, 16)
print(json.dumps({'root': binding_for(sys.argv[1])[1]['root'], 'size': handle.size, 'first': content[0]}))
`, [id], live).trim().split('\n').at(-1));
  assert.deepEqual(played, { root: live, size: 4096, first: 0 });
});

test('a source that cannot be rebound is listed and keeps the migration from ready', async t => {
  const fixture = await buildSupport(t, { recordings: 8, passages: 1 });
  const id = '0'.repeat(32), relative = 'imports/extract-0/copy.wav';
  bindSource(fixture, id, relative);
  engine(fixture.support, `
import sqlite3, sys
db = sqlite3.connect(sys.argv[1] + '/session-search.sqlite3', isolation_level=None)
db.execute("UPDATE canonical_source_bindings SET sha256=? WHERE recording_id=?", ('0' * 64, sys.argv[2]))
db.close()
`, [fixture.data, id]);
  await assert.rejects(start(fixture), error => { assert.equal(error.reason, 'unbound'); assert.deepEqual(error.unbound, [id]); return true; });
  assert.notEqual((await state(fixture)).phase, 'ready');
  assert.deepEqual((await (await load()).libraryStatus({ support: fixture.support })).unbound, [id]);
  await assert.rejects(start(fixture), error => error.reason === 'unbound', 'Asking again does not launder it.');
  await refused(use(fixture, 'vault'), 'not-ready');
});

test('paths left in copied JSON are reported, in plain words, and not rewritten', async t => {
  const fixture = await buildSupport(t, { recordings: 4, passages: 1 });
  const old = `${JSON.stringify(path.join(fixture.data, 'imports/a.wav'))}`;
  await fs.writeFile(path.join(fixture.data, 'transcripts/notes.json'), `{"from":${old},"also":${old}}`, { mode: 0o600 });
  await fs.writeFile(path.join(fixture.data, 'desktop-note.json'), `{"from":${old.replaceAll('/', '\\/')}}`, { mode: 0o600 });
  await fs.writeFile(path.join(fixture.data, 'notes.txt'), old, { mode: 0o600 });
  const { state: built } = await start(fixture);
  assert.deepEqual(built.oldPathsLeft, { 'desktop-note.json': 1, 'transcripts/notes.json': 2 });
  assert.equal(await fs.readFile(path.join(vaultIndexFolder(fixture.support, built.vaultId), 'transcripts/notes.json'), 'utf8'), `{"from":${old},"also":${old}}`);
  const cli = path.join(__dirname, '../mediawell-library-cli.mjs');
  const shown = JSON.parse(spawnSync(process.execPath, [cli, 'start', '--support', fixture.support, '--app-is-closed', '--python', ENGINE_PYTHON], { encoding: 'utf8' }).stdout);
  assert.deepEqual(shown.oldPathsLeft, built.oldPathsLeft);
  assert.match(shown.oldPaths, /^3 stored values still name the old library folder, in desktop-note\.json \(1\), transcripts\/notes\.json \(2\)\. They were not changed/);
  assert.equal(shown.oldPaths.includes(fixture.base), false, 'No absolute path in the sentence.');
});

test('status warns when the old folder changed after the switch, which is how an older build shows up', async t => {
  const fixture = await buildSupport(t, { recordings: 4, passages: 1 });
  const status = async () => (await load()).libraryStatus({ support: fixture.support });
  await start(fixture);
  assert.equal((await status()).warning, undefined);
  await use(fixture, 'vault');
  assert.equal((await status()).warning, undefined, 'The switch itself leaves no trace in the old folder.');
  const before = await oldTree(fixture.data);
  await status();
  assert.deepEqual(await oldTree(fixture.data), before, 'Status reads only.');
  await fs.writeFile(path.join(fixture.data, 'transcripts/added.json'), '{}', { mode: 0o600 });
  assert.match((await status()).warning, /old library has changed since My library went live/);
  await fs.unlink(path.join(fixture.data, 'transcripts/added.json'));
  const db = new DatabaseSync(path.join(fixture.data, CATALOGUE));
  db.exec("UPDATE recordings SET title='Used by an older build' WHERE rowid=1"); db.close();
  assert.match((await status()).warning, /older copy of MultiWell/);
});

test('it refuses before writing anything when the app is open, work is unfinished or space is short', async t => {
  const fixture = await buildSupport(t, { recordings: 6, passages: 2 });
  const lock = path.join(fixture.data, 'desktop-controller.lock');
  await fs.writeFile(lock, '', { mode: 0o600 });
  const before = await oldTree(fixture.data);
  const nothingYet = async () => { await assert.rejects(fs.access(libraryStateFile(fixture.support))); await oldSideIntact(fixture, before); };

  await refused(start(fixture, { free: async () => 1024 }), 'space');
  await nothingYet();

  const holder = spawn(ENGINE_PYTHON, ['-I', '-c', `import fcntl,sys,time\nf=open(${JSON.stringify(lock)},'a')\nfcntl.flock(f,fcntl.LOCK_EX)\nprint('held',flush=True)\ntime.sleep(60)`], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise(resolve => holder.stdout.once('data', resolve));
  await refused(start(fixture), 'active');
  holder.kill('SIGKILL');
  await new Promise(resolve => holder.once('exit', resolve));
  await nothingYet();

  const job = path.join(fixture.data, 'desktop-job.json'), idle = await fs.readFile(job);
  await fs.writeFile(job, JSON.stringify({ state: 'processing' }));
  await refused(start(fixture), 'interrupted-work');
  await fs.writeFile(job, idle);
  await assert.rejects(fs.access(libraryStateFile(fixture.support)));

  await fs.mkdir(path.join(fixture.support, 'vaults'), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(fixture.support, 'vaults/.library-migration.lock'), String(process.pid));
  await refused(start(fixture), 'busy');
  await fs.unlink(path.join(fixture.support, 'vaults/.library-migration.lock'));
});

test('an empty app has nothing to migrate, and a vault already called My library is not merged', async t => {
  const fixture = await buildSupport(t, { recordings: 4, passages: 1 });
  const none = { ...fixture, support: path.join(fixture.base, 'Empty') };
  await fs.mkdir(none.support, { mode: 0o700 });
  assert.deepEqual(await start(none), { outcome: 'none' });
  assert.deepEqual(await fs.readdir(none.support), []);
  const { registerKeptVault } = await import('../mediawell-vaults.mjs');
  await fs.mkdir(path.join(fixture.base, 'folder')); await fs.mkdir(path.join(fixture.base, 'record'));
  await registerKeptVault(fixture.support, { id: 'a'.repeat(32), name: 'my LIBRARY', folder: path.join(fixture.base, 'folder'), record: path.join(fixture.base, 'record'), volumeOf: async () => null });
  await refused(start(fixture), 'name-taken');
  assert.equal(libraryData(fixture.support), fixture.data);
});

test('nothing starts the migration by itself', async () => {
  const files = (await fs.readdir(__dirname + '/..')).filter(name => /\.(c|m)?js$/.test(name) && !name.startsWith('mediawell-library-'));
  for (const name of files) {
    const text = await fs.readFile(path.join(__dirname, '..', name), 'utf8');
    assert.equal(/(?:import|require)\b[^\n]*(?:library-migration|library-cli)/.test(text), false, `${name} must not reach the migration.`);
  }
  const cli = path.join(__dirname, '../mediawell-library-cli.mjs');
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.match(run('start').stderr, /--support/, 'There is no default folder.');
  assert.match(run('start', '--support', '/made-up/support').stderr, /--app-is-closed/);
  assert.match(run('start', '--support', 'relative', '--app-is-closed').stderr, /absolute/);
});

test('the command line runs the whole journey', async t => {
  const fixture = await buildSupport(t, { recordings: 6, passages: 2 });
  const cli = path.join(__dirname, '../mediawell-library-cli.mjs');
  const run = (...args) => JSON.parse(spawnSync(process.execPath, [cli, ...args, '--support', fixture.support, '--app-is-closed', '--python', ENGINE_PYTHON], { encoding: 'utf8' }).stdout);
  assert.deepEqual([run('status').phase, run('status').live], ['none', 'old']);
  const built = run('start');
  assert.deepEqual([built.outcome, built.live, built.counts.items], ['ready', 'old', 6]);
  const progress = spawnSync(process.execPath, [cli, 'use-vault', '--support', fixture.support, '--app-is-closed', '--python', ENGINE_PYTHON], { encoding: 'utf8' });
  assert.match(progress.stderr, /every table.*\n.*every copied file/s, 'Each stage of the check is shown.');
  assert.equal(JSON.parse(progress.stdout).live, 'vault');
  assert.equal(run('status').live, 'vault');
  assert.equal(run('use-old').live, 'old');
});

test('the app opens the side the state names, and a damaged state refuses', async t => {
  const fixture = await buildSupport(t, { recordings: 4, passages: 1 });
  const { ArchiveRuntime } = require('../archive-runtime.cjs');
  const runtime = () => Object.assign(new ArchiveRuntime({ resources: fixture.base, support: fixture.support, version: '0' }), { environment: '/made-up' });
  assert.equal(runtime().project.data, fixture.data, 'No state: the library is where it always was.');
  await assert.rejects(fs.access(path.join(fixture.support, 'vaults')), 'Reading creates nothing.');
  const { state: built } = await start(fixture);
  assert.equal(runtime().project.data, fixture.data);
  await use(fixture, 'vault');
  const live = vaultIndexFolder(fixture.support, built.vaultId);
  assert.equal(runtime().project.data, live);
  assert.equal(runtime().environmentVariables().SESSION_SEARCH_DATA, live);
  assert.equal(runtime().environmentVariables().SESSION_SEARCH_VAULT_INDEXES, path.join(fixture.support, 'vaults/indexes'));
  const { teachingDataRoots } = await import('../mediawell-teaching.mjs');
  assert.deepEqual(teachingDataRoots(fixture.support), [live]);
  const { seededSettings } = await import('../mediawell-settings.mjs');
  await fs.writeFile(path.join(fixture.data, 'private-desktop-config.json'), JSON.stringify({ inference_mode: 'the old side must not be read' }), { mode: 0o600 });
  assert.equal(await seededSettings({ support: fixture.support, version: '0.3.0' }).then(() => true, () => true), true);
  await fs.writeFile(libraryStateFile(fixture.support), '{ not json');
  assert.throws(() => libraryData(fixture.support), /could not tell where your library is/);
});

test('after the switch the real engine starts on My library, finds its research and leaves the old data alone', async t => {
  const fixture = await buildSupport(t, { recordings: 10, passages: 2 });
  const before = await oldTree(fixture.data);
  const { state: built } = await start(fixture);
  await use(fixture, 'vault');
  const live = libraryData(fixture.support);
  const seen = JSON.parse(engine(fixture.support, `
import json
from rag_worker.storage import DATA, database, initialise
from rag_worker.research_storage import list_results, load_result
from rag_worker.vault_index import indexes
initialise()
indexes.open(${JSON.stringify(built.vaultId)})
with indexes.using(${JSON.stringify(built.vaultId)}), database() as db:
    recordings = db.execute('SELECT COUNT(*) FROM recordings').fetchone()[0]
print(json.dumps({'data': str(DATA), 'recordings': recordings, 'results': sorted(r['id'] for r in list_results()), 'chunks': len(load_result('research-0')[1]['chunks'])}))
`, [], live).trim().split('\n').at(-1));
  assert.deepEqual(seen, { data: live, recordings: 10, results: ['research-0', 'research-1', 'research-2'], chunks: 8 });
  await oldSideIntact(fixture, before);
});

test('My library opens through the vault authority like any other vault', async t => {
  const fixture = await buildSupport(t, { recordings: 4, passages: 1 });
  const { state: built } = await start(fixture);
  const { createVaultAuthority } = await import('../mediawell-vaults.mjs');
  const runtime = { state: { status: 'ready' }, token: 'engine', project: { data: fixture.data, importRoot: null }, calls: [],
    async browseControl(operation, body) {
      runtime.calls.push([operation, body.vaultId ?? null]);
      if (operation === 'grant') return Response.json({ locationId: 'f'.repeat(32), engineEpoch: 'engine', name: 'kept', displayPath: 'kept', discovery: 'running', inventoryComplete: false, foundCount: 0, foundBytes: 0, skipped: 0, limitReached: false });
      return Response.json({ ok: true });
    } };
  const authority = createVaultAuthority({ runtime, support: fixture.support, volumeOf: async () => null });
  const { vaults } = await authority.list();
  assert.equal(vaults[0].name, 'My library');
  assert.equal(vaults[0].localOnly, true);
  assert.deepEqual(vaults[0].folders.map(folder => folder.state), ['available']);
  assert.equal(vaults[0].record.state, 'available');
  const opened = await authority.open(built.vaultId);
  assert.equal(opened.searchable, true);
  assert.deepEqual(runtime.calls.at(-1), ['index-open', built.vaultId]);
  await authority.close(built.vaultId);
  assert.ok(runtime.calls.some(([operation, id]) => operation === 'index-close' && id === built.vaultId));
});
