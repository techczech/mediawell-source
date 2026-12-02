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
    await assert.rejects(replacePrivate(receipt, '{"state":"outer"}'), { code: 'EEXIST' });
    assert.deepEqual(seen, [receipt + '.' + process.pid + '.tmp']);
    assert.equal(await fs.readFile(receipt, 'utf8'), '{"state":"original"}');
    assert.deepEqual(await fs.readdir(directory), ['migration.json']);
  } finally {
    swap.mock.restore();
  }
});
