'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { start, fakeEngine, settings } = require('./fixtures/teaching-fakes.cjs');

test('a repeated recovery timestamp preserves both damaged teaching records', async t => {
  const support = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'mw-teaching-quarantine-')));
  t.after(() => fs.rm(support, { recursive: true, force: true }));
  const folder = path.join(support, 'teaching');
  await fs.mkdir(folder, { mode: 0o700 });
  const clock = 1780000000000;
  const time = t.mock.method(Date, 'now', () => clock);
  const prior = path.join(folder, 'state.damaged-' + clock + '.json');
  await fs.writeFile(prior, 'earlier saved recovery');
  const originals = ['{"damaged current":', '{"second damaged":'];
  try {
    for (const bytes of originals) {
      await fs.writeFile(path.join(folder, 'state.json'), bytes);
      const teaching = await start(support, fakeEngine().runtime, settings());
      assert.equal((await teaching.state()).project, 'library');
    }
    assert.equal(await fs.readFile(prior, 'utf8'), 'earlier saved recovery');
    const saved = (await fs.readdir(folder)).filter(name => name.startsWith('state.damaged-'));
    const contents = await Promise.all(saved.map(name => fs.readFile(path.join(folder, name), 'utf8')));
    assert.deepEqual(contents.sort(), ['earlier saved recovery', ...originals].sort());
  } finally { time.mock.restore(); }
});

test('the teaching record is preserved if quarantine itself fails', async t => {
  const support = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'mw-teaching-quarantine-')));
  t.after(() => fs.rm(support, { recursive: true, force: true }));
  const folder = path.join(support, 'teaching');
  const file = path.join(folder, 'state.json');
  const damaged = '{"cannot archive":';
  await fs.mkdir(folder, { mode: 0o700 });
  await fs.writeFile(file, damaged);
  const rename = fs.rename;
  const refused = Object.assign(new Error('injected quarantine failure'), { code: 'EACCES' });
  const gate = t.mock.method(fs, 'rename', async (from, to) => {
    if (from === file && path.basename(to).startsWith('state.damaged-')) throw refused;
    return rename(from, to);
  });
  try {
    await assert.rejects(start(support, fakeEngine().runtime, settings()), refused);
    assert.equal(await fs.readFile(file, 'utf8'), damaged);
  } finally {
    gate.mock.restore();
  }
  const ready = await start(support, fakeEngine().runtime, settings());
  assert.equal((await ready.state()).project, 'library');
  await ready.change({ action: 'tried', chapter: 'research' });
  const saved = (await fs.readdir(folder)).find(name => name.startsWith('state.damaged-'));
  assert.equal(await fs.readFile(path.join(folder, saved), 'utf8'), damaged);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).tried, ['research']);
});

test('an exclusive teaching state write never cleans a different writer\'s stage', async t => {
  const support = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'mw-teaching-stage-')));
  t.after(() => fs.rm(support, { recursive: true, force: true }));
  const file = path.join(support, 'teaching/state.json');
  const active = await start(support, fakeEngine().runtime, settings());
  await active.change({ action: 'tried', chapter: 'import' });
  const previous = await fs.readFile(file);
  const original = fs.open;
  const filled = 'generated owner bytes';
  let occupied;
  const seam = t.mock.method(fs, 'open', async (filename, flags, mode) => {
    if (flags === 'wx' && path.basename(filename).startsWith('.state-')) {
      occupied = filename;
      await fs.writeFile(filename, filled, { flag: 'wx', mode: 0o600 });
    }
    return original(filename, flags, mode);
  });
  try {
    await assert.rejects(active.change({ action: 'tried', chapter: 'research' }), { code: 'EEXIST' });
  } finally { seam.mock.restore(); }
  assert.ok(occupied);
  assert.deepEqual(await fs.readFile(file), previous);
  assert.equal(await fs.readFile(occupied, 'utf8'), filled);
  await active.change({ action: 'tried', chapter: 'research' });
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).tried, ['import', 'research']);
  assert.equal(await fs.readFile(occupied, 'utf8'), filled);
});
