'use strict';
// Repairs of the Archive Search → MediaWell copy, on synthetic folders under .build only:
// the CLI beside an unfinished commit, the last source check, strict Get started content,
// stale operation records, the commit record's publication and recovery, the bounded
// catalogue helper (real controlled stand-in processes), stale singleton guidance and the
// settings seeding check. After every outcome the old tree is unchanged.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { buildLegacy, treeDigest, python, ROOT } = require('./fixtures/legacy-support.cjs');

const load = () => import('../mediawell-migration.mjs');
const VERSION = '0.3.0-alpha.1';
const STAGING = '.archive-search-migration';

async function fixture(run, options) {
  await fs.mkdir(path.join(ROOT, '.build'), { recursive: true });
  const base = await fs.mkdtemp(path.join(ROOT, '.build/migration-repair-'));
  try {
    const legacy = path.join(base, 'Archive Search'), support = path.join(base, 'MediaWell'), external = path.join(base, 'originals');
    await fs.mkdir(external, { mode: 0o700 });
    const built = await buildLegacy(legacy, external, options);
    if (options?.prepare) await options.prepare(legacy);
    const before = await treeDigest(legacy);
    const { migrateLegacySupport } = await load();
    const migrate = (extra = {}) => migrateLegacySupport({ legacy, support, python: python(), engine: ROOT, version: VERSION, ...extra });
    await run({ base, legacy, support, built, migrate, unchangedLegacy: async () => assert.deepEqual(await treeDigest(legacy), before, 'The Archive Search folder changed.') });
  } finally { await fs.chmod(base, 0o700).catch(() => {}); await fs.rm(base, { recursive: true, force: true }); }
}
const deferred = async (promise, reason) => { await assert.rejects(promise, error => error.reason === reason && !/\//.test(error.message)); };
const appData = async support => (await load()).hasAppData(support);
const listing = async folder => (await fs.readdir(folder).catch(() => [])).sort();
async function nothingCommitted(support) {
  assert.equal(await appData(support), false);
  assert.deepEqual((await listing(support)).filter(name => name.startsWith(STAGING)), [], 'A refused copy removes only its own staging.');
}
const bytesOf = async folder => {
  const out = {};
  const walk = async rel => { for (const e of await fs.readdir(path.join(folder, rel), { withFileTypes: true })) { const r = path.join(rel, e.name); if (e.isDirectory()) await walk(r); else out[r] = (await fs.readFile(path.join(folder, r))).toString('base64'); } };
  await walk('');
  return out;
};
function cli(args, support, home) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(ROOT, 'desktop/mediawell-cli.mjs'), ...args], { env: { PATH: '/usr/bin:/bin', HOME: home, MEDIAWELL_SUPPORT: support, LANG: 'en_GB.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    child.once('exit', code => resolve({ code, out, err }));
  });
}

test('S4: the real CLI refuses beside a half-committed copy; restart finishes it with the original settings and keys', async () => fixture(async ({ base, legacy, support, migrate, unchangedLegacy }) => {
  let entries = 0;
  await assert.rejects(migrate({ step: stage => { if (stage === 'commit-entry' && ++entries === 3) throw new Error('Synthetic crash'); } }), /Synthetic crash/);
  assert.deepEqual((await listing(support)).filter(n => !n.startsWith('.')), ['data', 'keys'], 'data and keys moved, preferences still staged');
  assert.equal(await appData(support), true, 'committed data exists, which the old check accepted');
  const run = await cli(['settings', 'list'], support, base);
  assert.equal(run.code, 1);
  assert.match(run.err, /has not finished bringing over your Archive Search library/);
  assert.equal(await fs.lstat(path.join(support, 'preferences')).catch(() => null), null, 'the CLI created no preferences');
  const { cliSupport } = await load();
  await assert.rejects(cliSupport({ MEDIAWELL_SUPPORT: support }, '/nonexistent-home'), error => error.code === 'MEDIAWELL_MIGRATION_PENDING');
  const result = await migrate();
  assert.deepEqual([result.outcome, result.resumed], ['migrated', true]);
  assert.deepEqual(await listing(support), ['data', 'keys', 'migration-archive-search.json', 'preferences', 'research-exports', 'teaching'], 'no divergent folder');
  assert.deepEqual(await bytesOf(path.join(support, 'preferences')), await bytesOf(path.join(legacy, 'preferences')), 'the original preferences and history');
  assert.deepEqual(await bytesOf(path.join(support, 'keys')), await bytesOf(path.join(legacy, 'keys')), 'the original key envelopes');
  assert.equal((await cli(['settings', 'list'], support, base)).code, 0, 'once finished, the CLI works');
  await unchangedLegacy();
}));

test('S4: a copy still being assembled also refuses the CLI', async () => fixture(async ({ support, migrate }) => {
  let copied = 0;
  await assert.rejects(migrate({ step: stage => { if (stage === 'copy' && ++copied === 5) throw new Error('Synthetic crash'); } }), /Synthetic crash/);
  const { cliSupport } = await load();
  await assert.rejects(cliSupport({ MEDIAWELL_SUPPORT: support }, '/nonexistent-home'), error => error.code === 'MEDIAWELL_MIGRATION_PENDING');
}));

test('S5: a change after the staged transformations is caught by the last check before the commit record', async () => fixture(async ({ legacy, support, migrate }) => {
  await deferred(migrate({ step: async stage => { if (stage === 'validated') await fs.appendFile(path.join(legacy, 'research-exports/r-current.md'), '\nnewer work'); } }), 'changed');
  await nothingCommitted(support);
}));

test('S5: an old engine started after the staged transformations defers the copy', async () => fixture(async ({ legacy, support, migrate, unchangedLegacy }) => {
  // Holding the engine's controller lock changes no file, so only the activity check sees it.
  let holder;
  try {
    await deferred(migrate({ step: async stage => {
      if (stage !== 'validated') return;
      holder = spawn(python(), ['-I', '-c', 'import fcntl,sys,time; f=open(sys.argv[1]); fcntl.flock(f, fcntl.LOCK_EX); print("held", flush=True); time.sleep(60)', path.join(legacy, 'data/desktop-controller.lock')], { stdio: ['ignore', 'pipe', 'ignore'] });
      await new Promise(resolve => holder.stdout.once('data', resolve));
    } }), 'active');
  } finally { holder?.kill('SIGKILL'); }
  await nothingCommitted(support);
  await unchangedLegacy();
}));

test('S5: a recorded commit completes with its snapshot time; the receipt claims no more', async () => fixture(async ({ legacy, support, migrate, unchangedLegacy }) => {
  const before = Date.now();
  await assert.rejects(migrate({ step: stage => { if (stage === 'commit') throw new Error('Synthetic crash'); } }), /Synthetic crash/);
  const result = await migrate();
  assert.equal(result.outcome, 'migrated');
  assert.ok(Date.parse(result.receipt.sourceCheckedAt) >= before);
  assert.equal('originalUnchanged' in result.receipt, false);
  await unchangedLegacy();
  void legacy;
}));

test('S6: unrecognised Get started content refuses the copy before commit; a retry after tidying works', async () => {
  await fixture(async ({ legacy, support, migrate, unchangedLegacy }) => {
    await deferred(migrate(), 'teaching-unknown');
    await nothingCommitted(support);
    await unchangedLegacy();
    await fs.rm(path.join(legacy, 'teaching/example/data/notes.txt'));
    assert.equal((await migrate()).outcome, 'migrated');
  }, { prepare: legacy => fs.writeFile(path.join(legacy, 'teaching/example/data/notes.txt'), 'a user note', { mode: 0o600 }) });
  await fixture(async ({ support, migrate, unchangedLegacy }) => {
    await deferred(migrate(), 'teaching-unknown');
    await nothingCommitted(support);
    await unchangedLegacy();
  }, { prepare: legacy => fs.mkdir(path.join(legacy, 'teaching/other-tool'), { mode: 0o700 }) });
  await fixture(async ({ support, migrate }) => {
    await deferred(migrate(), 'teaching-unknown');
    await nothingCommitted(support);
  }, { prepare: legacy => fs.writeFile(path.join(legacy, 'teaching/example/inputs/synthetic-harbour-map.png'), 'replaced seed', { mode: 0o600 }) });
});

test('S6: unfinished or unreadable operation records defer; a stale search marker is not copied', async () => {
  const write = (file, value) => legacy => fs.writeFile(path.join(legacy, file), value, { mode: 0o600 });
  for (const [prepare, reason] of [
    [write('data/desktop-job.json', JSON.stringify({ state: 'processing' })), 'interrupted-work'],
    [write('data/desktop-model-generation.json', JSON.stringify({ status: 'downloading' })), 'interrupted-work'],
    [write('teaching/example/data/desktop-job.json', JSON.stringify({ state: 'importing' })), 'interrupted-work'],
    [write('data/desktop-job.json', '{not json'), 'settings'],
  ]) await fixture(async ({ support, migrate, unchangedLegacy }) => { await deferred(migrate(), reason); await nothingCommitted(support); await unchangedLegacy(); }, { prepare });
  await fixture(async ({ support, migrate, unchangedLegacy }) => {
    assert.equal((await migrate()).outcome, 'migrated');
    assert.equal(await fs.lstat(path.join(support, 'data/desktop-inference-active.json')).catch(() => null), null);
    assert.equal(JSON.parse(await fs.readFile(path.join(support, 'data/desktop-job.json'), 'utf8')).state, 'paused', 'a paused job is the user\'s and is kept');
    await unchangedLegacy();
  }, { prepare: write('data/desktop-inference-active.json', JSON.stringify({ pid: 999_999, count: 1 })) });
});

test('S8: the commit record is published whole; a damaged one is set aside only while nothing was moved', async () => {
  await fixture(async ({ support, migrate, unchangedLegacy }) => {
    await assert.rejects(migrate({ step: stage => { if (stage === 'commit') throw new Error('Synthetic crash'); } }), /Synthetic crash/);
    assert.deepEqual((await listing(path.join(support, STAGING))).filter(n => n.endsWith('.tmp')), [], 'no temporary record is left once published');
    await fs.writeFile(path.join(support, STAGING, 'commit.json'), '{"format":"mediawell-support-mig');
    const result = await migrate();
    assert.equal(result.outcome, 'migrated');
    assert.equal(result.receipt.kept.length, 1, 'the damaged attempt is kept, never deleted');
    assert.ok((await listing(path.join(support, result.receipt.kept[0], 'staged'))).length);
    await unchangedLegacy();
  });
  await fixture(async ({ support, migrate, unchangedLegacy }) => {
    await assert.rejects(migrate({ step: stage => { if (stage === 'commit-entry') throw new Error('Synthetic crash'); } }), /Synthetic crash/);
    await fs.rename(path.join(support, STAGING, 'staged/data'), path.join(support, 'data'));
    await fs.writeFile(path.join(support, STAGING, 'commit.json'), 'torn');
    await deferred(migrate(), 'commit-damaged');
    assert.ok(await fs.lstat(path.join(support, STAGING, 'staged/keys')), 'nothing is guessed or removed');
    await unchangedLegacy();
  });
  await fixture(async ({ support, migrate }) => {
    // A record that never reached its rename: only the temporary file exists.
    await assert.rejects(migrate({ step: stage => { if (stage === 'commit') throw new Error('Synthetic crash'); } }), /Synthetic crash/);
    const staging = path.join(support, STAGING);
    await fs.rename(path.join(staging, 'commit.json'), path.join(staging, 'commit.json.4242.tmp'));
    const result = await migrate();
    assert.equal(result.outcome, 'migrated');
    assert.equal(result.receipt.kept.length, 1);
  });
});

// Stand-ins for the bundled interpreter: real processes that ignore their arguments.
async function standIn(base, name, body) {
  const file = path.join(base, name);
  await fs.writeFile(file, `#!/bin/sh\necho $$ > "${file}.pid"\n${body}\n`, { mode: 0o700 });
  return file;
}
const gone = async file => { const pid = Number(await fs.readFile(file + '.pid', 'utf8')); try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };

test('T1: the catalogue helper is bounded in time and output, and is killed before the refusal returns', async () => fixture(async ({ base, support, migrate, unchangedLegacy }) => {
  const { HELPER_LIMITS } = await load();
  // A newly written script can take a moment to start on macOS; 2 s is still a short deadline.
  const limits = { ...HELPER_LIMITS, probeMs: 2000, output: 64 * 1024 };
  const stuck = await standIn(base, 'stuck', "trap '' TERM\nexec sleep 600");
  const started = Date.now();
  await deferred(migrate({ python: stuck, limits }), 'slow');
  assert.ok(Date.now() - started < 10_000);
  assert.ok(await gone(stuck), 'the helper was killed and has exited');
  const flood = await standIn(base, 'flood', 'exec yes');
  await deferred(migrate({ python: flood, limits }), 'catalogue');
  assert.ok(await gone(flood));
  const early = await standIn(base, 'early', 'exit 0');
  await deferred(migrate({ python: early, limits }), 'catalogue');
  await nothingCommitted(support);
  await unchangedLegacy();
}));

test('T4: a live process number in a stale singleton lock still defers, with its own guidance; a listening socket is an open app', async () => {
  // Short and project-owned: socket paths hold 103 bytes whatever TMPDIR is.
  const socketPath = path.join(ROOT, '.build', `mw-s${process.pid}.sock`);
  await fs.rm(socketPath, { force: true });
  const server = net.createServer(connection => connection.destroy());
  await new Promise(resolve => server.listen(socketPath, resolve));
  try {
    const lock = legacy => fs.rm(path.join(legacy, 'SingletonLock')).then(() => fs.symlink(`synthetic-host-${process.pid}`, path.join(legacy, 'SingletonLock')));
    await fixture(async ({ support, migrate, unchangedLegacy }) => {
      await assert.rejects(migrate(), error => error.reason === 'stale-singleton' && /quit it normally/.test(error.message));
      await nothingCommitted(support); await unchangedLegacy();
    }, { prepare: lock });
    await fixture(async ({ support, migrate }) => { await deferred(migrate(), 'active'); await nothingCommitted(support); },
      { prepare: async legacy => { await lock(legacy); await fs.symlink(socketPath, path.join(legacy, 'SingletonSocket')); } });
  } finally { server.close(); await fs.rm(socketPath, { force: true }); }
});

test('T5: an engine configuration the shared seeding would refuse defers the copy before commit', async () => fixture(async ({ support, migrate, unchangedLegacy }) => {
  await deferred(migrate(), 'settings');
  await nothingCommitted(support);
  await unchangedLegacy();
}, { settings: false, prepare: legacy => fs.writeFile(path.join(legacy, 'data/private-desktop-config.json'), JSON.stringify({ inference_mode: 'remote', remote_url: 'https://worker.invalid', remote_consent: false }), { mode: 0o600 }) }));

// N4: the copied Get started record and its example folder must agree the way MediaWell's
// start-up reads them. `usable` opens the copy with the real teaching module (recorded fake
// engine) and removes the example: a copied example must stay usable and removable.
async function usable(support, id) {
  const { fakeEngine, settings, start } = require('./fixtures/teaching-fakes.cjs');
  const teaching = await start(support, fakeEngine().runtime, settings());
  assert.equal((await teaching.state()).example, 'open');
  assert.equal(JSON.parse(await fs.readFile(path.join(support, 'teaching/state.json'), 'utf8')).exampleId, id);
  assert.equal((await teaching.change({ action: 'remove' })).example, 'removed');
  assert.equal(await fs.lstat(path.join(support, 'teaching/example')).catch(() => null), null, 'the copied example was removed');
}
const rewrite = (file, change) => async legacy => {
  const filename = path.join(legacy, file);
  await fs.writeFile(filename, JSON.stringify(change(JSON.parse(await fs.readFile(filename, 'utf8')))), { mode: 0o600 });
};

test('N4: a record naming another example than its folder, or a folder identity the copy cannot follow, refuses before commit; a retry after tidying works', async () => {
  const other = 'b'.repeat(32);
  // Mixed restore: the record tracks example e…e, the folder's ownership record says b…b.
  await fixture(async ({ legacy, support, migrate, unchangedLegacy }) => {
    await deferred(migrate(), 'teaching-unknown');
    await nothingCommitted(support);
    await unchangedLegacy();
    // Tidied: without the record, MediaWell adopts the folder by its own ownership record.
    await fs.rm(path.join(legacy, 'teaching/state.json'));
    assert.equal((await migrate()).outcome, 'migrated');
    await usable(support, other);
  }, { prepare: rewrite('teaching/example/owned.json', owned => ({ ...owned, id: other })) });
  // The record names a folder identity that is not the old folder's: the copy cannot follow it.
  await fixture(async ({ support, migrate, unchangedLegacy }) => {
    await deferred(migrate(), 'teaching-unknown');
    await nothingCommitted(support);
    await unchangedLegacy();
  }, { prepare: rewrite('teaching/state.json', record => ({ ...record, root: { dev: '1', ino: '2' } })) });
  // A removal folder of another example beside the tracked one.
  await fixture(async ({ support, migrate, unchangedLegacy }) => {
    await deferred(migrate(), 'teaching-unknown');
    await nothingCommitted(support);
    await unchangedLegacy();
  }, { prepare: async legacy => {
    const removing = path.join(legacy, `teaching/.removing-${other}`);
    await fs.mkdir(removing, { mode: 0o700 });
    await fs.writeFile(path.join(removing, 'owned.json'), JSON.stringify({ format: 'mediawell-teaching-owned/1', id: other, files: [] }), { mode: 0o600 });
  } });
});

test('N4: a tracked example and an untracked one MediaWell adopts both migrate and stay usable and removable', async () => {
  await fixture(async ({ support, migrate, unchangedLegacy }) => {
    const result = await migrate();
    assert.equal(result.outcome, 'migrated');
    assert.equal(result.receipt.teachingRetargeted, true);
    await unchangedLegacy();
    await usable(support, 'e'.repeat(32));
  });
  // No record (never saved, or set aside): the single example folder is adopted.
  await fixture(async ({ support, migrate, unchangedLegacy }) => {
    assert.equal((await migrate()).outcome, 'migrated');
    await unchangedLegacy();
    await usable(support, 'e'.repeat(32));
  }, { prepare: legacy => fs.rm(path.join(legacy, 'teaching/state.json')) });
});

test('S6: both teaching recovery file names migrate with their precise bytes', async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'teaching-recovery-migration-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const legacy = path.join(base, 'Archive Search'), support = path.join(base, 'MediaWell');
  const folder = path.join(legacy, 'teaching');
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const recoveries = {
    'state.damaged-1780000000000.json': '{"legacy recovery":',
    'state.damaged-1780000000000-00112233445566778899aabb.json': '{"current recovery":',
  };
  for (const [name, bytes] of Object.entries(recoveries)) {
    await fs.writeFile(path.join(folder, name), bytes, { mode: 0o600 });
  }
  const before = await treeDigest(legacy);
  const { migrateLegacySupport } = await load();
  assert.equal((await migrateLegacySupport({ legacy, support, version: VERSION })).outcome, 'migrated');
  for (const [name, bytes] of Object.entries(recoveries)) {
    assert.equal(await fs.readFile(path.join(support, 'teaching', name), 'utf8'), bytes);
  }
  assert.deepEqual(await treeDigest(legacy), before);
});

test('S6: a recovery-shaped directory cannot qualify as a saved teaching record', async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'teaching-recovery-migration-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const legacy = path.join(base, 'Archive Search'), support = path.join(base, 'MediaWell');
  const saved = path.join(legacy, 'teaching', 'state.damaged-1780000000000-00112233445566778899aabb.json');
  await fs.mkdir(saved, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(saved, 'generated.txt'), 'not a saved record', { mode: 0o600 });
  const before = await treeDigest(legacy);
  const { migrateLegacySupport } = await load();
  await deferred(migrateLegacySupport({ legacy, support, version: VERSION }), 'teaching-unknown');
  await nothingCommitted(support);
  assert.deepEqual(await treeDigest(legacy), before);
});
