'use strict';
// The packaged-resource comparison with real Mach-O files: copies (APFS clones) of the
// staged FFmpeg tools, re-signed ad hoc here as electron-builder does. Synthetic trees
// under .build only; the staged runtime itself is only read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { compareResources } = require('../tools/package-integrity.cjs');
const { nativeIdentity } = require('../mediawell-native-identity.cjs');

const ROOT = path.resolve(__dirname, '../..');
const BIN = path.join(ROOT, 'desktop/resources/runtime/bin');
const sha = file => createHash('sha256').update(fss.readFileSync(file)).digest('hex');
const patterns = ['**/*', '!**/__pycache__/**', '!**/*.pyc', '!**/.DS_Store'];
const available = fss.existsSync(path.join(BIN, 'ffprobe')) && fss.existsSync(path.join(BIN, 'ffmpeg'));

async function trees(t) {
  await fs.mkdir(path.join(ROOT, '.build'), { recursive: true });
  const base = await fs.mkdtemp(path.join(ROOT, '.build/package-integrity-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const staged = path.join(base, 'staged'), packaged = path.join(base, 'packaged');
  for (const root of [staged, packaged]) {
    await fs.mkdir(path.join(root, 'bin'), { recursive: true });
    await fs.mkdir(path.join(root, 'python/lib/__pycache__'), { recursive: true });
    for (const name of ['ffmpeg', 'ffprobe']) execFileSync('/bin/cp', ['-c', path.join(BIN, name), path.join(root, 'bin', name)]);
    await fs.writeFile(path.join(root, 'python/lib/site.py'), 'print("synthetic")\n');
    await fs.symlink('site.py', path.join(root, 'python/lib/alias.py'));
  }
  await fs.writeFile(path.join(staged, 'python/lib/__pycache__/site.cpython-312.pyc'), 'filtered by the builder');
  const manifest = {};
  for (const rel of ['bin/ffmpeg', 'bin/ffprobe', 'python/lib/site.py']) manifest[rel] = sha(path.join(staged, rel));
  // As electron-builder does, with its own identifier and requirements: a new signature
  // (re-signing with identical parameters reproduces the same bytes).
  const resign = rel => execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'uk.org.mediawell.integrity-test', '--requirements', '=designated => cdhash H"' + '0'.repeat(40) + '"', path.join(packaged, rel)], { stdio: 'pipe' });
  const compare = () => compareResources({ packaged, staged, patterns, manifest });
  return { staged, packaged, manifest, resign, compare };
}

test('a genuine ad-hoc re-signing passes; identical outside the signature, different inside it', { skip: !available && 'staged runtime absent' }, async t => {
  const { packaged, staged, resign, compare } = await trees(t);
  resign('bin/ffprobe');
  assert.notEqual(sha(path.join(packaged, 'bin/ffprobe')), sha(path.join(staged, 'bin/ffprobe')), 'the re-signed file differs byte for byte');
  const result = await compare();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.resigned, 1);
  assert.ok(nativeIdentity(await fs.readFile(path.join(packaged, 'bin/ffprobe'))).native);
});

test('an omitted file, an extra file and a filtered file are judged by the builder filter in both directions', { skip: !available && 'staged runtime absent' }, async t => {
  const { packaged, compare } = await trees(t);
  assert.equal((await compare()).ok, true, 'the filtered .pyc is not required');
  await fs.rm(path.join(packaged, 'python/lib/site.py'));
  const missing = await compare();
  assert.equal(missing.ok, false); assert.deepEqual(missing.missing, ['python/lib/site.py']);
  await fs.writeFile(path.join(packaged, 'python/lib/site.py'), 'print("synthetic")\n');
  await fs.writeFile(path.join(packaged, 'bin/extra'), 'not staged');
  const extra = await compare();
  assert.equal(extra.ok, false); assert.deepEqual(extra.extra, ['bin/extra']);
});

test('a replaced executable fails even though both are signed Mach-O files', { skip: !available && 'staged runtime absent' }, async t => {
  const { packaged, resign, compare } = await trees(t);
  execFileSync('/bin/cp', ['-c', path.join(packaged, 'bin/ffmpeg'), path.join(packaged, 'bin/ffprobe.new')]);
  await fs.rename(path.join(packaged, 'bin/ffprobe.new'), path.join(packaged, 'bin/ffprobe'));
  resign('bin/ffprobe');
  const result = await compare();
  assert.equal(result.ok, false); assert.deepEqual(result.differing, ['bin/ffprobe']);
});

test('a changed payload byte fails after re-signing', { skip: !available && 'staged runtime absent' }, async t => {
  const { packaged, resign, compare } = await trees(t);
  const file = path.join(packaged, 'bin/ffprobe');
  const bytes = await fs.readFile(file);
  bytes[0x8000] ^= 0xff;
  await fs.writeFile(file, bytes);
  resign('bin/ffprobe');
  const result = await compare();
  assert.equal(result.ok, false); assert.deepEqual(result.differing, ['bin/ffprobe']);
});

test('bytes appended after a re-signed tool\'s signature fail', { skip: !available && 'staged runtime absent' }, async t => {
  const { packaged, resign, compare } = await trees(t);
  resign('bin/ffprobe');
  const file = path.join(packaged, 'bin/ffprobe');
  await fs.writeFile(file, Buffer.concat([await fs.readFile(file), Buffer.alloc(4096, 0x90)]));
  const result = await compare();
  assert.equal(result.ok, false); assert.deepEqual(result.differing, ['bin/ffprobe']);
});

test('an aliased tool and a link with another target fail', { skip: !available && 'staged runtime absent' }, async t => {
  const { packaged, compare } = await trees(t);
  await fs.rm(path.join(packaged, 'bin/ffprobe'));
  await fs.symlink('ffmpeg', path.join(packaged, 'bin/ffprobe'));
  assert.deepEqual((await compare()).differing, ['bin/ffprobe']);
  await fs.rm(path.join(packaged, 'bin/ffprobe'));
  execFileSync('/bin/cp', ['-c', path.join(BIN, 'ffprobe'), path.join(packaged, 'bin/ffprobe')]);
  await fs.rm(path.join(packaged, 'python/lib/alias.py'));
  await fs.symlink('../../bin/ffmpeg', path.join(packaged, 'python/lib/alias.py'));
  assert.deepEqual((await compare()).differing, ['python/lib/alias.py']);
});

test('a staged file that no longer matches the runtime manifest fails', { skip: !available && 'staged runtime absent' }, async t => {
  const { staged, packaged, manifest, compare } = await trees(t);
  for (const root of [staged, packaged]) await fs.writeFile(path.join(root, 'python/lib/site.py'), 'print("changed")\n');
  const result = await compare();
  assert.equal(result.ok, false); assert.deepEqual(result.manifestMismatch, ['python/lib/site.py']);
  void manifest;
});
