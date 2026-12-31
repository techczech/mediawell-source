'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { buildSync } = require('../../web/node_modules/esbuild');

const built = buildSync({
  entryPoints: [path.resolve(__dirname, '../../web/src/mediawell-browse-previews.ts')],
  bundle: true, write: false, platform: 'node', format: 'cjs',
});
const loaded = { exports: {} };
vm.runInNewContext(built.outputFiles[0].text, { module: loaded, AbortController });
const { PreviewQueue, PreviewRefused } = loaded.exports;

function blockedQueue(t, concurrency) {
  const starts = [], jobs = new Map(), revoked = [];
  const queue = new PreviewQueue({
    fetchImage(key, signal) {
      starts.push(key);
      const job = Promise.withResolvers();
      jobs.set(key, { ...job, signal });
      return job.promise;
    },
    createURL: blob => 'blob:' + blob.size,
    revokeURL: url => revoked.push(url),
  }, concurrency);
  t.after(() => queue.dispose());
  const request = (key, callback = () => {}, priority) => queue.request(key, key, callback, priority);
  async function finish(key, error) {
    const job = jobs.get(key);
    if (error) job.reject(error);
    else job.resolve(new Blob([key]));
    await job.promise.catch(() => {});
  }
  return { queue, starts, jobs, request, finish, revoked };
}

test('the latest picture shares its queued thumbnail and gets the next free slot', async t => {
  const { queue, starts, jobs, request, finish } = blockedQueue(t);
  const results = [];
  for (const key of ['1', '2', '3', '4', '5', '6', 'A', 'B']) {
    request(key, result => { if (key === 'B') results.push(result); });
  }
  const cancelA = request('A', assert.fail, 'selected');
  request('B', result => results.push(result), 'selected');
  const closeSecondView = request('B', assert.fail, 'selected');
  closeSecondView();
  cancelA();
  assert.deepEqual(starts, ['1', '2', '3', '4']);
  assert.equal(queue.queued, 4);
  await finish('1');
  assert.deepEqual(starts, ['1', '2', '3', '4', 'B']);
  const leave = request('B', assert.fail, 'selected');
  leave();
  assert.equal(jobs.get('B').signal.aborted, false);
  await finish('B');
  assert.equal(results.length, 2);
  assert.equal(results[0].state, 'ready');
  assert.equal(results[1], results[0]);
  await finish('2');
  await finish('3');
  assert.deepEqual(starts.slice(5), ['5', '6', 'A']);
  assert.equal(queue.peak, 4);
});

test('selection cancellation and cache hits leave shared thumbnails in their original order', async t => {
  const { queue, starts, request, finish, revoked } = blockedQueue(t, 1);
  request('cached');
  request('first');
  request('A');
  request('B');
  const leaveA = request('A', assert.fail, 'selected');
  leaveA();
  await finish('cached');
  assert.deepEqual(starts, ['cached', 'first']);
  const leaveB = request('B', assert.fail, 'selected');
  let hit;
  request('cached', result => { hit = result; }, 'selected');
  assert.equal(hit.url, 'blob:6');
  await finish('first');
  assert.deepEqual(starts, ['cached', 'first', 'A']);
  leaveB();
  await finish('A');
  await finish('B');
  assert.equal(queue.retained.entries, 4);
  assert.deepEqual(revoked, []);
  queue.dispose();
  assert.equal(revoked.length, 4);
});

test('a new selected job can be cancelled, refused and retried without disturbing other work', async t => {
  const { queue, starts, jobs, request, finish } = blockedQueue(t, 1);
  const refusals = [], results = [];
  queue.onRefused = status => refusals.push(status);
  request('busy');
  request('next');
  request('last');
  request('gone', assert.fail, 'selected')();
  request('new', result => results.push(result), 'selected');
  await finish('busy');
  assert.deepEqual(starts, ['busy', 'new']);
  await finish('new', new PreviewRefused(409, 'Changed since listed'));
  assert.deepEqual(refusals, [409]);
  assert.equal(results[0].refusal, 'Changed since listed');
  assert.equal(queue.peek('new'), null);
  request('new', result => results.push(result), 'selected');
  await finish('next');
  await finish('new');
  assert.equal(results[1].state, 'ready');
  assert.deepEqual(starts, ['busy', 'new', 'next', 'new', 'last']);
  const cancel = request('only', assert.fail, 'selected');
  await finish('last');
  cancel();
  assert.equal(jobs.get('only').signal.aborted, true);
  await finish('only');
  assert.equal(queue.peek('only'), null);
});
