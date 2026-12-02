'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const test = require('node:test');

test('a wrongly shaped inference marker blocks settings and activity-sensitive changes', async t => {
  const support = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'inference-marker-')));
  t.after(() => fs.rm(support, { recursive: true, force: true }));
  const data = path.join(support, 'data');
  await fs.mkdir(data, { mode: 0o700 });
  const { inferenceActive } = await import('../mediawell-teaching-files.mjs');
  const { inferenceChangeProblem } = await import('../mediawell-settings.mjs');
  const marker = path.join(data, 'desktop-inference-active.json');
  assert.equal(inferenceActive(data), false);
  assert.equal(inferenceChangeProblem(support), null);
  const failures = [];
  for (const bytes of ['null', '[]', '{}', '{"pid":"unknown","count":1}', JSON.stringify({ pid: process.pid, count: '1' }), '{']) {
    await fs.writeFile(marker, bytes, { mode: 0o600 });
    if (!inferenceActive(data) || !inferenceChangeProblem(support)?.includes('could not be checked')) failures.push(bytes);
    assert.equal(await fs.readFile(marker, 'utf8'), bytes);
  }
  assert.deepEqual(failures, []);
});
