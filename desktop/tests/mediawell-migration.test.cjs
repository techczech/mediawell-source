'use strict';
// Archive Search → MediaWell support migration on synthetic folders only. After every
// outcome the complete old tree (bytes, inodes, modes, times, links) is unchanged.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { buildLegacy, treeDigest, python, legacyCipher, renamedCipher, ROOT } = require('./fixtures/legacy-support.cjs');

const load = () => import('../mediawell-migration.mjs');
const VERSION = '0.3.0-alpha.1';

async function fixture(run, options) {
  await fs.mkdir(path.join(ROOT, '.build'), { recursive: true });
  const base = await fs.mkdtemp(path.join(ROOT, '.build/migration-test-'));
  try {
    const legacy = path.join(base, 'Archive Search'), support = path.join(base, 'MediaWell'), external = path.join(base, 'originals');
    await fs.mkdir(external, { mode: 0o700 });
    const built = options?.empty ? {} : await buildLegacy(legacy, external, options);
    const before = options?.empty ? null : await treeDigest(legacy);
    const { migrateLegacySupport } = await load();
    const migrate = (extra = {}) => migrateLegacySupport({ legacy, support, python: python(), engine: ROOT, version: VERSION, ...extra });
    await run({ base, legacy, support, external, built, before, migrate, unchangedLegacy: async () => assert.deepEqual(await treeDigest(legacy), before, 'The Archive Search folder changed.') });
  } finally { await fs.rm(base, { recursive: true, force: true }); }
}
const rows = (file, sql) => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare(sql).all(); } finally { db.close(); } };
// SQLite updates its shared-memory index even for read-only readers, so the old
// catalogue is only ever read through a scratch copy.
async function legacyRows(file, sql) {
  const scratch = await fs.mkdtemp(path.join(path.dirname(path.dirname(path.dirname(file))), 'read-'));
  try {
    for (const suffix of ['', '-wal']) await fs.copyFile(file + suffix, path.join(scratch, 'copy.sqlite3' + suffix)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    return rows(path.join(scratch, 'copy.sqlite3'), sql);
  } finally { await fs.rm(scratch, { recursive: true, force: true }); }
}
const deferred = async (promise, reason) => { await assert.rejects(promise, error => error.name === 'Error' && error.reason === reason && !/\//.test(error.message)); };
const appData = async support => (await (await load()).hasAppData(support));

test('no Archive Search folder and an existing MediaWell folder are left as they are', async () => fixture(async ({ support, migrate }) => {
  assert.deepEqual(await migrate(), { outcome: 'none' });
  assert.equal(await appData(support), false);
  await fs.mkdir(path.join(support, 'browser'), { recursive: true, mode: 0o700 });
  assert.deepEqual(await migrate(), { outcome: 'none' }, 'A Chromium profile is not MediaWell data.');
}, { empty: true }));

test('existing MediaWell data wins and is never merged with Archive Search data', async () => fixture(async ({ support, migrate, unchangedLegacy }) => {
  await fs.mkdir(path.join(support, 'preferences'), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(support, 'preferences/settings.json'), '{"mine":true}', { mode: 0o600 });
  assert.deepEqual(await migrate(), { outcome: 'existing' });
  assert.deepEqual(await fs.readdir(support), ['preferences']);
  assert.equal(await fs.readFile(path.join(support, 'preferences/settings.json'), 'utf8'), '{"mine":true}');
  await unchangedLegacy();
}));

test('a populated Archive Search folder is copied, relocated and committed with the original unchanged', async () => fixture(async ({ legacy, support, external, built, migrate, unchangedLegacy }) => {
  const result = await migrate();
  assert.equal(result.outcome, 'migrated');
  await unchangedLegacy();
  const real = await fs.realpath(support);
  assert.deepEqual((await fs.readdir(support)).sort(), ['data', 'keys', 'migration-archive-search.json', 'preferences', 'research-exports', 'teaching']);
  const receipt = JSON.parse(await fs.readFile(path.join(support, 'migration-archive-search.json'), 'utf8'));
  assert.deepEqual(receipt.notCopied, ['cache', 'models', 'runtime']);
  assert.equal(receipt.credentialEnvelopes, 1);
  assert.equal(receipt.teachingRetargeted, true);
  assert.equal(JSON.stringify(receipt).includes(path.sep + 'Users'), false, 'The receipt names no paths.');
  // Identifiers, hashes, text and vectors are identical; only app-owned paths moved.
  const db = path.join(support, 'data/session-search.sqlite3');
  const old = await legacyRows(path.join(legacy, 'data/session-search.sqlite3'), 'SELECT id, sha256 FROM recordings ORDER BY id');
  assert.deepEqual(rows(db, 'SELECT id, sha256 FROM recordings ORDER BY id'), old);
  const recordings = Object.fromEntries(rows(db, 'SELECT id, path FROM recordings').map(r => [r.id, r.path]));
  assert.equal(recordings.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa, path.join(await fs.realpath(external), 'synthetic-interview.wav'), 'External originals stay external.');
  assert.equal(recordings.cccccccccccccccccccccccccccccccc, path.join(real, 'data/imports/extract-1a2b3c4d/zipped-talk.mp4'));
  const passages = rows(db, 'SELECT id, frame, hex(text_vector) AS t, hex(frame_vector) AS f FROM passages ORDER BY id');
  const vectors = 'SELECT id, recording_id, start, "end", text, hex(text_vector) AS t, hex(frame_vector) AS f, frame_vector IS NULL AS none FROM passages ORDER BY id';
  assert.deepEqual(rows(db, vectors), await legacyRows(path.join(legacy, 'data/session-search.sqlite3'), vectors), 'Passages and vectors are identical to the original.');
  assert.equal(passages.filter(row => row.t.length === 768 * 8).length, 3, 'Every passage keeps its 768-dimension vector.');
  for (const passage of passages.filter(p => p.frame)) {
    assert.ok(passage.frame.startsWith(real + path.sep));
    assert.deepEqual(await fs.readFile(passage.frame), await fs.readFile(built.frame));
  }
  const snapshots = Object.fromEntries(rows(db, 'SELECT id, snapshot FROM research_operations').map(r => [r.id, JSON.parse(r.snapshot)]));
  assert.ok(snapshots['r-current'].chunks.filter(c => c.frame).every(c => c.frame.startsWith(real) && c.frame_stat === null));
  assert.equal(snapshots['r-current'].sources.find(s => s.id === 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').stat.length, 5, 'An external original keeps its identity check.');
  assert.equal(snapshots['r-stale'].scope_fingerprint, '0'.repeat(64), 'A stale snapshot stays stale.');
  assert.equal(rows(db, 'SELECT COUNT(*) AS n FROM research_judgements')[0].n, 2);
  const wal = await fs.lstat(db + '-wal').catch(() => null);
  assert.ok(!wal || wal.size === 0, 'The copied write-ahead log is folded into the catalogue.');
  // The example catalogue points at its own copied seed; the record follows the copy.
  const exampleDb = path.join(support, 'teaching/example/data/session-search.sqlite3');
  assert.equal(rows(exampleDb, 'SELECT path FROM recordings')[0].path, path.join(real, 'teaching/example/inputs/synthetic-harbour-map.png'));
  const state = JSON.parse(await fs.readFile(path.join(support, 'teaching/state.json'), 'utf8'));
  const root = await fs.lstat(path.join(support, 'teaching/example'), { bigint: true });
  assert.deepEqual(state.root, { dev: String(root.dev), ino: String(root.ino) });
  assert.deepEqual(state.tried, ['import', 'models']);
  const { verifyRoot } = await import('../mediawell-teaching-files.mjs');
  assert.ok(await verifyRoot(path.join(support, 'teaching/example'), { id: state.exampleId, root: state.root }), 'The copied example verifies as MediaWell-owned.');
  const { teachingDataRoots } = await import('../mediawell-teaching.mjs');
  assert.deepEqual(teachingDataRoots(support), [path.join(support, 'data')]);
  // Canonical shared settings with their history and shortcut, read by the app's store.
  const { openMediaWellSettings } = await import('../mediawell-settings.mjs');
  const store = await openMediaWellSettings({ support, version: VERSION, watch: false });
  try {
    const view = store.view();
    assert.equal(view.settings.dark, true);
    assert.equal(view.settings.dimensions, 256);
    assert.equal(view.settings.getStartedVisible, false);
    assert.equal(view.keys.refresh, '⌘⌥G');
    assert.ok(view.changes.filter(c => ['dark', 'dimensions', 'getStartedVisible'].includes(c.key)).length >= 3);
  } finally { await store.close(); }
  // The encrypted envelope is copied byte for byte and never decrypted by the copy.
  assert.deepEqual(await fs.readFile(path.join(support, 'keys/remote_token.key')), await fs.readFile(path.join(legacy, 'keys/remote_token.key')));
  const { SafeStorageSlots } = await import('@app-patterns/settings-electron');
  const slot = cipher => new SafeStorageSlots({ dir: path.join(support, 'keys'), root: support, cipher, slots: [{ id: 'remote_token', label: 'Worker credential' }] }).list()[0].status;
  assert.equal(slot(renamedCipher), 'problem', 'A changed native cipher context fails closed, it does not claim the key.');
  assert.equal(slot(legacyCipher), 'connected');
  assert.equal((await migrate()).outcome, 'existing', 'A second start never copies again.');
  await unchangedLegacy();
}));

test('a plaintext worker credential is protected only in the new copy', async () => fixture(async ({ legacy, support, migrate, unchangedLegacy }) => {
  await fs.rm(path.join(legacy, 'keys'), { recursive: true });
  const before = await treeDigest(legacy);
  assert.equal((await migrate()).outcome, 'migrated');
  const { migrateEngineCredentials } = await import('../mediawell-credentials.mjs');
  const { SafeStorageSlots } = await import('@app-patterns/settings-electron');
  const options = { dir: path.join(support, 'keys'), root: support, cipher: renamedCipher, slots: [{ id: 'remote_token', label: 'Worker credential' }] };
  assert.equal(await migrateEngineCredentials(support, new SafeStorageSlots(options), async () => {}, () => new SafeStorageSlots(options)), true);
  assert.equal(JSON.parse(await fs.readFile(path.join(support, 'data/private-desktop-config.json'), 'utf8')).remote_token, undefined);
  assert.equal(JSON.parse(new SafeStorageSlots(options).get('remote_token')).token, 'synthetic-plaintext-token');
  assert.deepEqual(await treeDigest(legacy), before);
  void unchangedLegacy;
}, { plaintext: true }));

test('an interrupted copy is set aside on restart and never deleted', async () => fixture(async ({ support, migrate, unchangedLegacy }) => {
  let copied = 0;
  await assert.rejects(migrate({ step: stage => { if (stage === 'copy' && ++copied === 9) throw new Error('Synthetic crash'); } }), /Synthetic crash/);
  assert.equal(await appData(support), false, 'A partial copy is not MediaWell data.');
  await unchangedLegacy();
  const result = await migrate();
  assert.equal(result.outcome, 'migrated');
  assert.equal(result.receipt.kept.length, 1);
  const kept = path.join(support, result.receipt.kept[0]);
  assert.ok((await fs.readdir(path.join(kept, 'staged'))).length, 'The interrupted copy is kept.');
  await unchangedLegacy();
}));

test('a commit interrupted between folders is completed on restart', async () => fixture(async ({ support, migrate, unchangedLegacy }) => {
  let entries = 0;
  await assert.rejects(migrate({ step: stage => { if (stage === 'commit-entry' && ++entries === 3) throw new Error('Synthetic crash'); } }), /Synthetic crash/);
  assert.deepEqual((await fs.readdir(support)).filter(n => !n.startsWith('.')).sort(), ['data', 'keys']);
  const result = await migrate();
  assert.deepEqual([result.outcome, result.resumed], ['migrated', true]);
  assert.deepEqual((await fs.readdir(support)).sort(), ['data', 'keys', 'migration-archive-search.json', 'preferences', 'research-exports', 'teaching']);
  await unchangedLegacy();
}));

test('a target that appears during an interrupted commit is never overwritten', async () => fixture(async ({ support, migrate, unchangedLegacy }) => {
  await assert.rejects(migrate({ step: stage => { if (stage === 'commit-entry') throw new Error('Synthetic crash'); } }), /Synthetic crash/);
  await fs.mkdir(path.join(support, 'data'), { mode: 0o700 });
  await fs.writeFile(path.join(support, 'data/other.txt'), 'someone else');
  await deferred(migrate(), 'collision');
  assert.equal(await fs.readFile(path.join(support, 'data/other.txt'), 'utf8'), 'someone else');
  assert.ok(await fs.lstat(path.join(support, '.archive-search-migration/commit.json')), 'The staged copy is kept for recovery.');
  await unchangedLegacy();
}));

async function refused(prepare, reason, options) {
  return fixture(async context => {
    await prepare(context);
    const before = await treeDigest(context.legacy);
    await deferred(context.migrate(context.extra), reason);
    assert.deepEqual(await treeDigest(context.legacy), before, 'The Archive Search folder changed.');
    assert.equal(await appData(context.support), false);
    assert.deepEqual((await fs.readdir(context.support).catch(() => [])).filter(name => name.startsWith('.archive-search-migration')), [], 'A refused copy removes only its own staging.');
  }, options);
}

test('links, hard links, special files, unknown entries and loosened permissions refuse the copy', async () => {
  await refused(async ({ legacy }) => fs.symlink('/etc/hosts', path.join(legacy, 'data/transcripts/link.json')), 'link');
  await refused(async ({ legacy }) => fs.link(path.join(legacy, 'research-exports/r-current.md'), path.join(legacy, 'research-exports/second-name.md')), 'hardlink');
  await refused(async ({ legacy }) => fs.writeFile(path.join(legacy, 'notes.txt'), 'mine'), 'unknown');
  await refused(async ({ legacy }) => fs.chmod(path.join(legacy, 'data/desktop-job.json'), 0o666), 'permissions');
  await refused(async ({ legacy }) => fs.chmod(path.join(legacy, 'teaching'), 0o777), 'permissions');
  await refused(async ({ legacy }) => {
    require('node:child_process').execFileSync('/usr/bin/mkfifo', [path.join(legacy, 'data/x.fifo')]);
  }, 'special');
});

test('an open Archive Search, a held engine lock or a running search defers the copy', async () => {
  // An open app holds its singleton lock and answers on its singleton socket.
  // Short and project-owned: socket paths hold 103 bytes whatever TMPDIR is.
  const socketPath = path.join(ROOT, '.build', `mw-o${process.pid}.sock`);
  await fs.rm(socketPath, { force: true });
  const server = require('node:net').createServer(connection => connection.destroy());
  await new Promise(resolve => server.listen(socketPath, resolve));
  try {
    await refused(async ({ legacy }) => {
      await fs.rm(path.join(legacy, 'SingletonLock')); await fs.symlink(`synthetic-host-${process.pid}`, path.join(legacy, 'SingletonLock'));
      await fs.symlink(socketPath, path.join(legacy, 'SingletonSocket'));
    }, 'active');
  } finally { server.close(); await fs.rm(socketPath, { force: true }); }
  await refused(async ({ legacy }) => fs.writeFile(path.join(legacy, 'data/desktop-inference-active.json'), JSON.stringify({ pid: process.pid, count: 1 }), { mode: 0o600 }), 'active');
  let holder;
  try {
    await refused(async ({ legacy }) => {
      holder = spawn(python(), ['-I', '-c', 'import fcntl,sys,time; f=open(sys.argv[1]); fcntl.flock(f, fcntl.LOCK_EX); print("held", flush=True); time.sleep(60)', path.join(legacy, 'data/desktop-controller.lock')], { stdio: ['ignore', 'pipe', 'ignore'] });
      await new Promise(resolve => holder.stdout.once('data', resolve));
    }, 'active');
  } finally { holder?.kill('SIGKILL'); }
});

test('a source that changes while it is copied defers the copy and removes the staging', async () => fixture(async ({ legacy, support, migrate }) => {
  let once = false;
  await deferred(migrate({ step: async stage => { if (stage === 'copied' && !once) { once = true; await fs.appendFile(path.join(legacy, 'data/transcripts/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json'), ' '); } } }), 'changed');
  assert.equal(await appData(support), false);
  assert.deepEqual((await fs.readdir(support)).filter(n => n.startsWith('.')), []);
}));

test('unfinished Get started changes, damaged settings and unreadable catalogues defer the copy', async () => {
  await refused(async ({ legacy }) => {
    const filename = path.join(legacy, 'teaching/state.json');
    const record = JSON.parse(await fs.readFile(filename, 'utf8'));
    await fs.writeFile(filename, JSON.stringify({ ...record, pending: { action: 'remove', id: record.exampleId } }));
  }, 'teaching');
  await refused(async ({ legacy }) => fs.writeFile(path.join(legacy, 'preferences/settings.json'), '{"not":"settings"}'), 'settings');
  await refused(async ({ legacy }) => {
    await fs.rm(path.join(legacy, 'data/session-search.sqlite3-wal'), { force: true });
    await fs.rm(path.join(legacy, 'data/session-search.sqlite3-shm'), { force: true });
    await fs.writeFile(path.join(legacy, 'data/session-search.sqlite3'), Buffer.alloc(8192, 7));
  }, 'catalogue');
});

test('a missing bundled interpreter defers the copy instead of skipping catalogue checks', async () => fixture(async ({ legacy, support, migrate }) => {
  const before = await treeDigest(legacy);
  await deferred(migrate({ python: path.join(support, 'no-such-python') }), 'runtime');
  assert.deepEqual(await treeDigest(legacy), before);
  assert.equal(await appData(support), false);
}));

test('a missing external original does not block the copy and keeps its catalogue entry', async () => fixture(async ({ support, built, migrate, unchangedLegacy }) => {
  await fs.rm(built.original);
  assert.equal((await migrate()).outcome, 'migrated');
  const paths = rows(path.join(support, 'data/session-search.sqlite3'), "SELECT path FROM recordings WHERE id='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'");
  assert.equal(paths[0].path, path.join(await fs.realpath(path.dirname(built.original)), 'synthetic-interview.wav'));
  void unchangedLegacy;
}));

test('the CLI uses MediaWell support and refuses to start beside an unmigrated library', async () => fixture(async ({ base }) => {
  const { cliSupport } = await load();
  await assert.rejects(cliSupport({ MEDIAWELL_SUPPORT: 'relative/support' }, base), /absolute/);
  assert.equal(await cliSupport({ MEDIAWELL_SUPPORT: path.join(base, 'explicit') }, base), path.join(base, 'explicit'));
  const home = path.join(base, 'home'), appSupport = path.join(home, 'Library/Application Support');
  await fs.mkdir(path.join(appSupport, 'Archive Search/preferences'), { recursive: true });
  await assert.rejects(cliSupport({}, home), error => error.code === 'MEDIAWELL_MIGRATION_PENDING');
  await fs.mkdir(path.join(appSupport, 'MediaWell/data'), { recursive: true });
  assert.equal(await cliSupport({}, home), path.join(appSupport, 'MediaWell'));
}, { empty: true }));
