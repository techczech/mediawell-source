// Synthetic files only; exercise real verification I/O and its bounded scheduling.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { verifyTree } = require('../mediawell-runtime-environments.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiwell-startup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = {};
  for (let i = 0; i < 12; i++) {
    const name = `module_${i}.py`, text = `VALUE = ${i}\n`;
    await fs.writeFile(path.join(root, name), text);
    files[name] = { bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') };
  }
  return { root, files };
}

test('verification overlaps at most four file checks and reports completed files without paths', async t => {
  const { root, files } = await fixture(t), progress = [];
  const original = fs.lstat;
  let active = 0, peak = 0;
  fs.lstat = async (...args) => {
    active++; peak = Math.max(peak, active);
    try { await new Promise(resolve => setImmediate(resolve)); return await original(...args); }
    finally { active--; }
  };
  try {
    assert.equal(await verifyTree(root, files, { full: true, onProgress: p => progress.push(p) }), null);
    assert.ok(peak > 1 && peak <= 4, `file I/O peak was ${peak}`);
    assert.equal(active, 0);
    assert.deepEqual(progress[0], { checked: 0, total: 12 });
    assert.deepEqual(progress.at(-1), { checked: 12, total: 12 });
  } finally { fs.lstat = original; }
});

test('concurrent verification still refuses same-size tampering, missing files, extras and links', async t => {
  const { root, files } = await fixture(t);
  const name = path.join(root, 'module_0.py');
  await fs.writeFile(name, 'VALUE = 9\n');
  assert.equal(await verifyTree(root, files, { full: true }), 'changed');
  await fs.writeFile(name, 'VALUE = 0\n');
  await fs.unlink(name);
  assert.equal(await verifyTree(root, files), 'missing');
  await fs.symlink(path.join(root, 'module_1.py'), name);
  assert.equal(await verifyTree(root, files), 'link');
  await fs.unlink(name); await fs.writeFile(name, 'VALUE = 0\n');
  await fs.writeFile(path.join(root, 'unknown.py'), '');
  assert.equal(await verifyTree(root, files), 'extra');
});

test('a refused batch drains all outstanding checks before returning', async t => {
  const { root, files } = await fixture(t);
  files['module_0.py'].bytes++;
  const original = fs.lstat;
  let active = 0;
  fs.lstat = async (...args) => {
    active++;
    try { await new Promise(resolve => setImmediate(resolve)); return await original(...args); }
    finally { active--; }
  };
  try {
    assert.equal(await verifyTree(root, files), 'changed');
    assert.equal(active, 0);
  } finally { fs.lstat = original; }
});


test('an earlier changed file keeps its refusal reason before a later link', async t => {
  const { root, files } = await fixture(t);
  files['module_0.py'].bytes++;
  await fs.unlink(path.join(root, 'module_1.py'));
  await fs.symlink(path.join(root, 'module_2.py'), path.join(root, 'module_1.py'));
  assert.equal(await verifyTree(root, files), 'changed');
});
