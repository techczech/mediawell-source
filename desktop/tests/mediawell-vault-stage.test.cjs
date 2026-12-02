'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const test = require('node:test');

test('the vault writer preserves a pre-existing stage if exclusive creation refuses it', async t => {
  const support = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'vault-stage-')));
  t.after(() => fs.rm(support, { recursive: true, force: true }));
  const { registerKeptVault, keptVaultExists } = await import('../mediawell-vaults.mjs');
  const folder = path.join(support, 'files');
  const record = path.join(support, 'record');
  const store = path.join(support, 'vaults/vaults.json');
  for (const dir of [folder, record]) await fs.mkdir(dir, { mode: 0o700 });
  const register = (id, name) => registerKeptVault(support, { id, name, folder, record, volumeOf: async () => null });
  await register('a'.repeat(32), 'Generated earlier vault');
  const previous = await fs.readFile(store);
  const contents = 'another generated stage';
  const open = fs.open;
  let occupied;
  const fault = t.mock.method(fs, 'open', async (file, flags, mode) => {
    if (flags === 'wx' && path.basename(file).startsWith('.vaults-')) {
      occupied = file;
      await fs.writeFile(file, contents, { mode: 0o600, flag: 'wx' });
    }
    return open(file, flags, mode);
  });
  try {
    await assert.rejects(register('b'.repeat(32), 'Generated later vault'), /vault could not be saved/);
  } finally { fault.mock.restore(); }
  assert.ok(occupied);
  assert.deepEqual(await fs.readFile(store), previous);
  assert.equal(await fs.readFile(occupied, 'utf8'), contents);
  await register('b'.repeat(32), 'Generated later vault');
  assert.equal(await keptVaultExists(support, 'b'.repeat(32)), true);
  assert.equal(await fs.readFile(occupied, 'utf8'), contents);
});
