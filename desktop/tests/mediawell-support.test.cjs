'use strict';
// The support folder check that runs before Chromium's profile path, the instance lock
// or any folder is created. Synthetic entries under .build only; another owner is
// simulated through the uid argument (labelled), as a test cannot create one.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { prepareSupport } = require('../mediawell-support.cjs');

const ROOT = path.resolve(__dirname, '../..');
async function base(t) {
  await fs.mkdir(path.join(ROOT, '.build'), { recursive: true });
  const dir = await fs.mkdtemp(path.join(ROOT, '.build/support-check-'));
  t.after(async () => { await fs.chmod(dir, 0o700).catch(() => {}); await fs.rm(dir, { recursive: true, force: true }); });
  return dir;
}
const state = async file => { const s = await fs.lstat(file).catch(() => null); return s && { mode: s.mode, link: s.isSymbolicLink() ? await fs.readlink(file) : null, entries: s.isDirectory() && !s.isSymbolicLink() ? await fs.readdir(file) : null, bytes: s.isFile() ? await fs.readFile(file, 'utf8') : null }; };

test('an absent support folder is created private; an existing private one is used as is', async t => {
  const dir = await base(t), support = path.join(dir, 'MediaWell');
  assert.deepEqual(prepareSupport(support), { ok: true, created: true });
  assert.equal((await fs.stat(support)).mode & 0o777, 0o700);
  await fs.writeFile(path.join(support, 'keep.txt'), 'mine');
  assert.deepEqual(prepareSupport(support), { ok: true, created: false });
  assert.deepEqual(await fs.readdir(support), ['keep.txt']);
});

test('a file, a link to the old folder, a shared folder or another owner refuse with nothing written', async t => {
  const dir = await base(t), support = path.join(dir, 'MediaWell'), legacy = path.join(dir, 'Archive Search');
  await fs.mkdir(legacy, { mode: 0o700 });
  await fs.writeFile(path.join(legacy, 'data.txt'), 'old');
  for (const [label, make] of [
    ['file', () => fs.writeFile(support, 'not a folder', { mode: 0o600 })],
    ['link', () => fs.symlink(legacy, support)],
    ['shared', async () => { await fs.mkdir(support, { mode: 0o700 }); await fs.chmod(support, 0o775); }],
  ]) {
    await make();
    const before = [await state(support), await state(legacy)];
    assert.deepEqual(prepareSupport(support), { ok: false }, label);
    assert.deepEqual([await state(support), await state(legacy)], before, `${label}: nothing changed`);
    await fs.rm(support, { recursive: true, force: true });
  }
  await fs.mkdir(support, { mode: 0o700 });
  assert.deepEqual(prepareSupport(support, { uid: process.getuid() + 1 }), { ok: false }, 'another owner');
});

test('a parent that is a link, a relative path or a missing parent refuses without creating anything', async t => {
  const dir = await base(t), real = path.join(dir, 'real'), linked = path.join(dir, 'linked');
  await fs.mkdir(real, { mode: 0o700 });
  await fs.symlink(real, linked);
  assert.deepEqual(prepareSupport(path.join(linked, 'MediaWell')), { ok: false });
  assert.deepEqual(await fs.readdir(real), []);
  assert.deepEqual(prepareSupport('relative/MediaWell'), { ok: false });
  assert.deepEqual(prepareSupport(path.join(dir, 'missing/MediaWell')), { ok: false });
  assert.equal(await fs.lstat(path.join(dir, 'missing')).catch(() => null), null);
});

test('a browser entry inside a valid support folder that is a link to the old folder, a file or a shared folder refuses; nothing is written through it', async t => {
  const dir = await base(t), support = path.join(dir, 'MediaWell'), legacy = path.join(dir, 'Archive Search'), browser = path.join(support, 'browser');
  await fs.mkdir(legacy, { mode: 0o700 });
  await fs.writeFile(path.join(legacy, 'data.txt'), 'old');
  await fs.mkdir(support, { mode: 0o700 });
  for (const [label, make] of [
    ['link to the old folder', () => fs.symlink(legacy, browser)],
    ['file', () => fs.writeFile(browser, 'not a folder', { mode: 0o600 })],
    ['shared folder', async () => { await fs.mkdir(browser, { mode: 0o700 }); await fs.chmod(browser, 0o777); }],
  ]) {
    await make();
    const before = [await state(support), await state(browser), await state(legacy)];
    assert.deepEqual(prepareSupport(support), { ok: false }, label);
    assert.deepEqual([await state(support), await state(browser), await state(legacy)], before, `${label}: nothing changed`);
    await fs.rm(browser, { recursive: true, force: true });
  }
  await fs.mkdir(browser, { mode: 0o700 });
  assert.deepEqual(prepareSupport(support, { uid: process.getuid() + 1 }), { ok: false }, 'another owner (simulated)');
});

test('an absent browser folder and an existing private profile are both accepted unchanged', async t => {
  const dir = await base(t), support = path.join(dir, 'MediaWell'), browser = path.join(support, 'browser');
  assert.deepEqual(prepareSupport(support), { ok: true, created: true });
  assert.equal(await fs.lstat(browser).catch(() => null), null, 'the check creates no profile folder');
  await fs.mkdir(browser, { mode: 0o700 });
  await fs.writeFile(path.join(browser, 'Local State'), '{}', { mode: 0o600 });
  const before = await state(browser);
  assert.deepEqual(prepareSupport(support), { ok: true, created: false });
  assert.deepEqual(await state(browser), before);
});
