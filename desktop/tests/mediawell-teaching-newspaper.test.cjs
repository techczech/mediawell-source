'use strict';
// The second bundled example (old newspaper photographs): its bundled files, and its
// place in the one-example-at-a-time lifecycle. Same recorded fake engine as the
// teaching tests (labelled as such); synthetic folders under .build only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { assets, seed, newspaperAssets, newspaperManifest, newspaperSeed, fixture, fakeEngine, settings, startBoth, tree } = require('./fixtures/teaching-fakes.cjs');

test('the bundled newspaper example is what its manifest says and is credited', async () => {
  const { files, credit, licence } = newspaperManifest;
  const photos = files.filter(file => file.role === 'photograph'), pages = files.filter(file => file.role === 'full page');
  assert.equal(photos.length, 37);
  assert.ok(pages.length >= 6);
  let total = 0;
  for (const file of files) {
    const bytes = await fs.readFile(path.join(newspaperAssets, file.name));
    assert.equal(bytes.length, file.size, file.name); assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256, file.name);
    total += bytes.length;
  }
  assert.ok(total < 20 * 1024 * 1024, 'under the 20 MB cap: ' + total);
  for (const file of [...photos, ...pages]) for (const key of ['title', 'date', 'language', 'issue_uri', 'rights_code']) assert.ok(file[key], file.name + ' ' + key);
  assert.ok(photos.every(file => file.rights_code === 'PDM-1.0'));
  assert.deepEqual([...new Set(pages.map(file => file.language))].sort(), ['de', 'et', 'fi', 'pl', 'ru', 'sr']);
  assert.ok(pages.some(file => file.title === 'Polska Zbrojna' && file.date === '1939-09-03'));
  assert.equal(credit, 'Photographs from Europeana Newspapers, via the biglam/europeana-newspaper-photographs dataset on Hugging Face (https://huggingface.co/datasets/biglam/europeana-newspaper-photographs). Public Domain Mark 1.0 as stated by the providing libraries.');
  assert.match(licence, /^Public Domain Mark 1\.0/); assert.ok(!/^CC0/.test(licence));
  assert.ok(files.some(file => file.role === 'credits'));
  const folder = (await fs.readdir(newspaperAssets)).sort();
  assert.deepEqual(folder, [...files.map(file => file.name), 'README.md', 'manifest-newspaper-example.json'].sort());
});

test('the example vaults open one at a time, each opens and removes cleanly, and the choice survives a restart', async () => fixture(async support => {
  const { runtime } = fakeEngine({}, newspaperSeed), visibility = settings();
  runtime.setSeed(newspaperSeed);
  let teaching = await startBoth(support, runtime, visibility);
  assert.equal((await teaching.state()).kind, null);
  const opened = await teaching.change({ action: 'open', kind: 'newspaper' });
  assert.equal(opened.kind, 'newspaper'); assert.equal(opened.project, 'example');
  const example = path.join(support, 'teaching/example');
  assert.deepEqual((await fs.readdir(path.join(example, 'inputs'))).sort(), newspaperSeed.map(file => file.name).sort());
  assert.deepEqual(runtime.catalogues.get(path.join(example, 'data')).map(row => row.sha256).sort(), newspaperSeed.map(file => file.sha256).sort());
  // The other example is refused while this one is held; asking for the same one is a no-op.
  await assert.rejects(teaching.change({ action: 'open', kind: 'teaching' }), /Remove the open example vault/);
  assert.equal((await teaching.change({ action: 'open', kind: 'newspaper' })).kind, 'newspaper');
  // Restart: still the newspaper example, with its own folder as the project.
  teaching = await startBoth(support, runtime, visibility);
  assert.deepEqual(teaching.initialProject, { data: path.join(example, 'data'), importRoot: path.join(example, 'inputs') });
  assert.equal((await teaching.state()).kind, 'newspaper');
  const removed = await teaching.change({ action: 'remove' });
  assert.equal(removed.kind, null); assert.equal(removed.example, 'removed');
  assert.deepEqual(await tree(path.join(support, 'teaching')), ['state.json'], 'the newspaper copies and engine data are gone');
  // The teaching example opens afterwards and is the default when no kind is named.
  runtime.setSeed(seed);
  const teachingOpened = await teaching.change({ action: 'open' });
  assert.equal(teachingOpened.kind, 'teaching');
  assert.deepEqual((await fs.readdir(path.join(example, 'inputs'))).sort(), seed.map(file => file.name).sort());
  await teaching.change({ action: 'remove' });
  runtime.setSeed(newspaperSeed);
  assert.equal((await teaching.change({ action: 'open', kind: 'newspaper' })).kind, 'newspaper', 'and the newspaper example opens again');
}));

test('a kind is only accepted on open and only a known one', async () => fixture(async support => {
  const { runtime } = fakeEngine({}, newspaperSeed), visibility = settings();
  const teaching = await startBoth(support, runtime, visibility);
  for (const bad of [{ action: 'open', kind: 'other' }, { action: 'remove', kind: 'newspaper' }, { action: 'open', kind: 3 }, { action: 'hide', kind: 'teaching' }]) await assert.rejects(teaching.change(bad), TypeError);
  // Only the teaching example's folder is known when the shell offers one folder: the other is refused as incomplete.
  const { openTeaching } = await import('../mediawell-teaching.mjs');
  const single = await openTeaching({ support, assets, runtime, visibility });
  await assert.rejects(single.change({ action: 'open', kind: 'newspaper' }), /incomplete/);
}));

test('an interrupted newspaper Open leaves nothing behind after restart', async () => fixture(async support => {
  const { runtime } = fakeEngine({}, newspaperSeed), visibility = settings();
  runtime.setSeed(newspaperSeed);
  runtime.importMode = 'stuck';
  const teaching = await startBoth(support, runtime, visibility, { limits: { drain: 1000, check: 1000, import: 400 } });
  await assert.rejects(teaching.change({ action: 'open', kind: 'newspaper' }));
  runtime.importMode = 'complete'; runtime.job = 'idle';
  const again = await startBoth(support, runtime, visibility);
  assert.equal((await again.state()).project, 'library');
  assert.equal((await again.change({ action: 'open', kind: 'newspaper' })).kind, 'newspaper', 'Open works again after the failed attempt');
}));
