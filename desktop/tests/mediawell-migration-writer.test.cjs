'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const test = require('node:test');

test('a nested migration receipt write gets its own temporary file', async t => {
  const { replacePrivate } = await import('../mediawell-migration-files.mjs');
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'mw-migration-writer-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const receipt = path.join(directory, 'migration.json');
  await fs.writeFile(receipt, '{"state":"original"}');
  const rename = fs.rename;
  const seen = [];
  const swap = t.mock.method(fs, 'rename', async (from, to) => {
    seen.push(from);
    if (seen.length === 1) {
      assert.equal(await fs.readFile(receipt, 'utf8'), '{"state":"original"}');
      await replacePrivate(receipt, '{"state":"nested"}');
      assert.equal(await fs.readFile(receipt, 'utf8'), '{"state":"nested"}');
    }
    return rename(from, to);
  });
  try {
    await replacePrivate(receipt, '{"state":"outer"}');
    assert.notEqual(seen[0], seen[1]);
    assert.equal(await fs.readFile(receipt, 'utf8'), '{"state":"outer"}');
    assert.deepEqual(await fs.readdir(directory), ['migration.json']);
  } finally {
    swap.mock.restore();
  }
});

test('a refused stage flush leaves the receipt and unrelated temporary bytes intact', async t => {
  const { replacePrivate } = await import('../mediawell-migration-files.mjs');
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'mw-migration-flush-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const receipt = path.join(directory, 'migration.json');
  const original = '{"state":"previous","title":"Příběh"}';
  const abandoned = receipt + '.' + process.pid + '.tmp';
  await fs.writeFile(receipt, original);
  await fs.writeFile(abandoned, 'earlier staged bytes');

  const open = fs.open;
  const failure = Object.assign(new Error('injected disk refusal'), { code: 'ENOSPC' });
  const gate = t.mock.method(fs, 'open', async (file, ...rest) => {
    const handle = await open(file, ...rest);
    if (file.startsWith(receipt + '.') && file.endsWith('.tmp')) {
      handle.sync = async () => { throw failure; };
    }
    return handle;
  });
  try {
    await assert.rejects(replacePrivate(receipt, '{"state":"candidate"}'), failure);
  } finally {
    gate.mock.restore();
  }
  assert.equal(await fs.readFile(receipt, 'utf8'), original);
  assert.equal(await fs.readFile(abandoned, 'utf8'), 'earlier staged bytes');
  assert.deepEqual((await fs.readdir(directory)).sort(), ['migration.json', path.basename(abandoned)].sort());

  await replacePrivate(receipt, '{"state":"retried"}');
  assert.equal(await fs.readFile(receipt, 'utf8'), '{"state":"retried"}');
  assert.equal(await fs.readFile(abandoned, 'utf8'), 'earlier staged bytes');
});
