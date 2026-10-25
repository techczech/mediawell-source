'use strict';
// The smoke harness's end-of-run cleanup (finishRoot in tools/smoke-archive-desktop.cjs, the
// function its finally block and --recover call). A private root may be removed only once
// every engine lease in it is proven released. The held case uses a real owned process: a
// labelled stand-in holder (Python) holds desktop-controller.lock with flock, and the real
// lease probe runs the checkout's interpreter with a short injected deadline. A witness
// file is read back while the lease is held, so a deletion cannot hide behind the outcome.
// Every holder is released and proven exited in finally before the fixture is removed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { finishRoot, leasesFree, retainedRoot, identity } = require('../tools/smoke-archive-desktop.cjs');
const { fixture } = require('./fixtures/teaching-fakes.cjs');
const { python, ROOT } = require('./fixtures/legacy-support.cjs');

const HOLD = 'import fcntl,os,sys\nfd=os.open(sys.argv[1],os.O_RDWR|os.O_CREAT,0o600)\nfcntl.flock(fd,fcntl.LOCK_EX)\nprint("held",flush=True)\nsys.stdin.read()\nfcntl.flock(fd,fcntl.LOCK_UN)\nos.close(fd)\n';
const running = child => child.exitCode === null && child.signalCode === null;

// The app's resources layout for the probe: the checkout's interpreter and engine source.
async function app(base) {
  const resources = path.join(base, 'resources');
  await fs.mkdir(path.join(resources, 'runtime/python/bin'), { recursive: true });
  await fs.symlink(path.resolve(python()), path.join(resources, 'runtime/python/bin/python3'));
  await fs.symlink(ROOT, path.join(resources, 'engine'));
  return { resources };
}

// A smoke root as the harness makes it ('m' + two hex digits, private), with a data root,
// a witness file and the given (unheld) lease files.
async function smokeRoot(base, name = 'm01', locks = []) {
  const root = path.join(base, name), data = path.join(root, 'support/data');
  await fs.mkdir(data, { recursive: true, mode: 0o700 });
  const nonce = randomBytes(16).toString('hex');
  await fs.writeFile(path.join(data, 'witness.txt'), nonce, { mode: 0o600 });
  for (const lock of locks) await fs.writeFile(path.join(root, lock), '', { mode: 0o600 });
  return { root, data, owned: await identity(root), witness: () => fss.readFileSync(path.join(data, 'witness.txt'), 'utf8') === nonce };
}

// A labelled stand-in worker holding a lease until released.
async function hold(lockfile) {
  const child = spawn(python(), ['-I', '-B', '-c', HOLD, lockfile], { env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', () => reject(new Error('The holder exited before holding.'))); });
  return { child, release: async () => { if (running(child)) { child.stdin.end(); await exited; } } };
}

// Reads the witness back every 10 ms while `work` runs; returns the result and the misses.
async function watched(witness, work) {
  let misses = 0;
  const timer = setInterval(() => { try { if (!witness()) misses++; } catch { misses++; } }, 10);
  try { return { result: await work(), misses }; } finally { clearInterval(timer); }
}

test('a held lease keeps the private root: nothing is deleted while held, the run fails and names it', async () => fixture(async base => {
  const probe = await app(base), fx = await smokeRoot(base);
  const holder = await hold(path.join(fx.data, 'desktop-controller.lock'));
  try {
    const original = 'engine: the app timed out (last stage engine-ready; killed 1 owned engine group(s)).';
    const { result: outcome, misses } = await watched(fx.witness, () => finishRoot(fx.owned, { ok: false, mode: 'engine', error: original }, () => leasesFree(probe, fx.root, { waitMs: 600 })));
    assert.equal(misses, 0, 'the witness stayed readable throughout');
    assert.equal(running(holder.child), true, 'the lease was still held when cleanup returned');
    assert.equal(fx.witness(), true);
    assert.deepEqual(await identity(fx.root), fx.owned, 'the same folder is still there');
    assert.equal(outcome.ok, false);
    assert.equal(outcome.leasesReleasedBeforeRemoval, false);
    assert.equal(outcome.rootRemoved, false);
    assert.deepEqual(outcome.retainedRoot, { ...fx.owned, unreleased: ['support/data'] });
    assert.match(outcome.cleanupError, /^An engine lease stayed held \(support\/data\)\. The private root was kept for a later --recover: /);
    assert.ok(outcome.cleanupError.endsWith(fx.root));
    assert.equal(outcome.error, `${original} ${outcome.cleanupError}`, 'the original failure comes first, unchanged');
  } finally { await holder.release(); }
}));

test('a lease probe that cannot answer keeps the root (real: no interpreter; labelled fake: the probe throws)', async () => fixture(async base => {
  // Real: a lease file is present and the bundled interpreter is missing, so no "not held" answer.
  const fx = await smokeRoot(base, 'm02', ['support/data/desktop-controller.lock']);
  const outcome = await finishRoot(fx.owned, { ok: true, mode: 'engine', results: [] }, () => leasesFree({ resources: path.join(base, 'missing') }, fx.root, { waitMs: 0 }));
  assert.deepEqual([outcome.ok, outcome.leasesReleasedBeforeRemoval, outcome.rootRemoved], [false, false, false]);
  assert.deepEqual(outcome.retainedRoot, { ...fx.owned, unreleased: ['support/data'] });
  assert.equal(outcome.error, outcome.cleanupError, 'a run that had passed now fails on its cleanup');
  assert.equal(fx.witness(), true);
  // Labelled fake: the probe itself rejects; recorded as unreadable with its message.
  const fake = await smokeRoot(base, 'm03');
  const thrown = await finishRoot(fake.owned, { ok: true, mode: 'engine' }, async () => { throw new Error('synthetic probe failure'); });
  assert.deepEqual([thrown.ok, thrown.leasesReleasedBeforeRemoval, thrown.rootRemoved], [false, false, false]);
  assert.deepEqual(thrown.retainedRoot, { ...fake.owned, unreleased: ['unreadable'], probeError: 'synthetic probe failure' });
  assert.match(thrown.cleanupError, /^An engine lease stayed held \(unreadable: synthetic probe failure\)\./);
  assert.equal(fake.witness(), true);
}));

test('released leases: the root is removed with the proof recorded, and the run outcome is otherwise unchanged', async () => fixture(async base => {
  const probe = await app(base);
  const fx = await smokeRoot(base, 'm04', ['support/data/desktop-controller.lock', 'support/data/ingestion.lock']);
  await fs.mkdir(path.join(fx.root, 'support/teaching/example/data'), { recursive: true });
  await fs.writeFile(path.join(fx.root, 'support/teaching/example/data/desktop-controller.lock'), '');
  const passed = await finishRoot(fx.owned, { ok: true, mode: 'engine', results: [{ ok: true }] }, () => leasesFree(probe, fx.root, { waitMs: 0 }));
  assert.deepEqual(passed, { ok: true, mode: 'engine', results: [{ ok: true }], leasesReleasedBeforeRemoval: true, rootRemoved: true });
  assert.equal(fss.existsSync(fx.root), false);
  // A failed run whose leases are released: removed, and its own error is reported as it was.
  const failed = await smokeRoot(base, 'm05', ['support/data/desktop-controller.lock']);
  const outcome = await finishRoot(failed.owned, { ok: false, mode: 'engine', error: 'engine: no structured result.' }, () => leasesFree(probe, failed.root, { waitMs: 0 }));
  assert.deepEqual(outcome, { ok: false, mode: 'engine', error: 'engine: no structured result.', leasesReleasedBeforeRemoval: true, rootRemoved: true });
  assert.equal(fss.existsSync(failed.root), false);
}));

test('a retained root is removed by a later check only after the worker releases it, and only if it is the same folder', async () => fixture(async base => {
  const probe = await app(base), fx = await smokeRoot(base, 'm06');
  const holder = await hold(path.join(fx.data, 'desktop-controller.lock'));
  try {
    const failed = await finishRoot(fx.owned, { ok: false, mode: 'engine', error: 'engine: timed out.' }, () => leasesFree(probe, fx.root, { waitMs: 300 }));
    const receipt = JSON.parse(JSON.stringify(failed));
    const owned = retainedRoot(receipt, base);
    assert.deepEqual(owned, fx.owned, 'the receipt names exactly the root this run created');
    // A later check while the worker still holds it: kept again.
    const { result: early, misses } = await watched(fx.witness, () => finishRoot(owned, { ok: true, mode: 'recover' }, () => leasesFree(probe, owned.path, { waitMs: 300 })));
    assert.deepEqual([early.ok, early.rootRemoved, misses, fx.witness()], [false, false, 0, true]);
    await holder.release();
    const later = await finishRoot(owned, { ok: true, mode: 'recover' }, () => leasesFree(probe, owned.path, { waitMs: 2000 }));
    assert.deepEqual(later, { ok: true, mode: 'recover', leasesReleasedBeforeRemoval: true, rootRemoved: true });
    assert.equal(fss.existsSync(fx.root), false);
  } finally { await holder.release(); }
  // A folder put in its place since the receipt is not the retained root: nothing deleted.
  const old = await smokeRoot(base, 'm07');
  await fs.rename(old.root, path.join(base, 'm07-moved'));
  await fs.mkdir(old.root, { mode: 0o700 });
  await fs.writeFile(path.join(old.root, 'other.txt'), 'not the fixture');
  const replaced = await finishRoot(old.owned, { ok: true, mode: 'recover' }, () => leasesFree(probe, old.root, { waitMs: 0 }));
  assert.deepEqual([replaced.ok, replaced.leasesReleasedBeforeRemoval, replaced.rootRemoved], [false, true, false]);
  assert.match(replaced.cleanupError, /^The private root is no longer the folder this run created\./);
  assert.equal(await fs.readFile(path.join(old.root, 'other.txt'), 'utf8'), 'not the fixture');
  assert.equal(fss.existsSync(path.join(base, 'm07-moved/support/data/witness.txt')), true);
  // Only a smoke root named in a receipt, directly inside the given .build folder.
  const named = p => ({ retainedRoot: { path: p, dev: '1', ino: '2' } });
  assert.throws(() => retainedRoot({}, base), /names no retained private root/);
  assert.throws(() => retainedRoot(named(path.join(base, 'sub/m08')), base), /not a smoke root/);
  assert.throws(() => retainedRoot(named(path.join(base, 'support')), base), /not a smoke root/);
  assert.throws(() => retainedRoot(named(base), base), /not a smoke root/);
}));
