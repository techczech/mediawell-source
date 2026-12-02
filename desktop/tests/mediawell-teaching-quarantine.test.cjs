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
