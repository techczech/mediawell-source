'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const test = require('node:test');

test('first settings seeding leaves a different owner\'s staging file intact', async t => {
  const support = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'mw-settings-stage-')));
  t.after(() => fs.rm(support, { recursive: true, force: true }));
  const data = path.join(support, 'data');
  await fs.mkdir(data, { mode: 0o700 });
  const legacy = path.join(data, 'private-desktop-config.json');
  const bytes = '{"inference_mode": "local"}\n';
  await fs.writeFile(legacy, bytes, { mode: 0o600 });
  const { openMediaWellSettings } = await import('../mediawell-settings.mjs');
  const openSettings = () => openMediaWellSettings({ support, version: 'test', watch: false });
  const open = fs.open;
  const prior = 'generated pre-existing stage';
  let occupied;
  const seam = t.mock.method(fs, 'open', async (file, flags, mode) => {
    if (flags === 'wx' && path.basename(file).startsWith('.mediawell-migration-')) {
      occupied = file;
      await fs.writeFile(file, prior, { flag: 'wx', mode: 0o600 });
    }
    return open(file, flags, mode);
  });
  try {
    await assert.rejects(openSettings(), { code: 'EEXIST' });
  } finally { seam.mock.restore(); }
  assert.ok(occupied);
  await assert.rejects(fs.stat(path.join(support, 'preferences/settings.json')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(occupied, 'utf8'), prior);
  const settings = await openSettings();
  await settings.close();
  assert.equal(await fs.readFile(occupied, 'utf8'), prior);
  assert.equal(await fs.readFile(legacy, 'utf8'), bytes);
});
