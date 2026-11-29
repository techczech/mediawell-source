'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

const tasks = () => import('../mediawell-tasks.mjs');
const VAULT = 'a'.repeat(32);
const SAMPLE = 'b'.repeat(32);
const RUN = 'c'.repeat(32);
const PLACE = { record: { path: '/made-up/record', device: '1', inode: '2' },
  folders: [{ id: '1'.repeat(32), path: '/made-up/one', device: '1', inode: '3' }] };
const ASKED = { asks: true, pageOnly: true, runId: RUN, nonce: 'made-up-nonce', taskName: 'Read the letters',
  items: 1, leftOut: [], readText: true, subject: { files: 1, pages: 1, first: { name: 'letter.png', page: null } },
  sends: [{ company: 'Reading desk', destination: 'http://127.0.0.1:8766', model: 'm', modelName: 'Model',
    instruction: false, source: 'polyscriptor', items: 1, kinds: ['image'] }] };
const PREPARING = { preparing: true, pageOnly: true, runId: RUN, view: { runId: RUN, state: 'preparing' } };
const ENDED = { ended: true, view: { runId: RUN, state: 'stopped',
  reason: 'The question about sending this page timed out, so nothing was sent.' } };
const STARTED = { runId: RUN, state: 'starting' };
const PAGE_MS = 80;
const page = authority => authority.run(VAULT, 'task', { sampleRunId: SAMPLE });
const caseOf = (name, fn) => test(name, { timeout: 3200 }, fn);

function engine(reply) {
  const calls = [];
  const runtime = { async browseControl(_operation, body, { signal }) {
    calls.push([body.verb, body.args, signal]);
    const value = reply[body.verb];
    assert.ok(value !== undefined, `unexpected ${body.verb}`);
    return Response.json(typeof value === 'function' ? await value(body, signal) : value);
  } };
  const vaults = { workPlace: async () => ({ ...PLACE, epoch: 1 }), stillHeld: () => true };
  return { calls, runtime, vaults, verbs: () => calls.map(([verb]) => verb) };
}

async function authorityFor(fake, showMessageBox, options = {}) {
  const { createTaskAuthority } = await tasks();
  return createTaskAuthority({ ...fake, dialog: { showMessageBox }, pollMs: 2,
    pageAskMs: PAGE_MS, prepareMs: PAGE_MS, endQuestionMs: 50, ...options });
}

function holdingDialog() {
  const { promise: answer, resolve: click } = Promise.withResolvers();
  const { promise: opened, resolve: shown } = Promise.withResolvers();
  return { opened, click, show: (_window, options) => { shown(options.signal); return answer; } };
}

function assertTimedOut(result) {
  assert.equal(result.timedOut, true);
  assert.equal(result.cancelled, true);
  assert.equal(result.runId, RUN);
}

caseOf('deadline aborts the dialog, drops a late Yes, and frees the same authority', async () => {
  const fake = engine({ askRun: ASKED, endQuestion: ENDED, grantSend: STARTED });
  const dialog = holdingDialog();
  let openings = 0;
  const authority = await authorityFor(fake, (...args) => ++openings === 1 ? dialog.show(...args) : { response: 1 });
  const answer = page(authority);
  const signal = await dialog.opened;
  assertTimedOut(await answer);
  assert.equal(signal.aborted, true);
  dialog.click({ response: 1 });
  await wait(5);
  assert.deepEqual(fake.verbs(), ['askRun', 'endQuestion']);
  assert.deepEqual(fake.calls[1][1], { runId: RUN, cause: 'answer' });
  assert.equal((await page(authority)).state, 'starting');
  assert.deepEqual(fake.verbs(), ['askRun', 'endQuestion', 'askRun', 'grantSend']);
});

caseOf('page answer gets a fresh limit after preparation', async () => {
  const limit = 200;
  const fake = engine({ askRun: { ...PREPARING, pageOnly: true },
    askStatus: async () => { await wait(limit * 0.8); return ASKED; }, grantSend: STARTED });
  const authority = await authorityFor(fake, async (_window, { signal }) => {
    assert.ok(signal, 'a page dialog has its own deadline');
    await wait(limit * 0.5);
    return { response: 1 };
  }, { pageAskMs: limit, prepareMs: limit });
  assert.equal((await page(authority)).state, 'starting');
  assert.deepEqual(fake.verbs(), ['askRun', 'askStatus', 'grantSend']);
});

caseOf('wall clock rollback and jump forward do not move the page deadline', async () => {
  for (const shift of [-3_600_000, 3_600_000]) {
    const original = Date.now;
    const fake = engine({ askRun: ASKED, endQuestion: ENDED, grantSend: STARTED });
    const dialog = holdingDialog();
    let opened;
    const authority = await authorityFor(fake, (...args) => {
      opened = performance.now();
      Date.now = () => original() + shift;
      return dialog.show(...args);
    });
    try {
      const answer = page(authority);
      const signal = await dialog.opened;
      assertTimedOut(await answer);
      const elapsed = performance.now() - opened;
      assert.ok(elapsed >= PAGE_MS - 4 && elapsed <= PAGE_MS + 400, `elapsed ${elapsed}ms`);
      assert.equal(signal.aborted, true);
      dialog.click({ response: 1 });
      assert.deepEqual(fake.verbs(), ['askRun', 'endQuestion']);
    } finally { Date.now = original; }
  }
});

caseOf('continuous preparation times out without a dialog and releases the latch', async t => {
  let reply = PREPARING;
  const fake = engine({ askRun: () => reply, askStatus: PREPARING, endQuestion: ENDED, grantSend: STARTED });
  t.after(() => { fake.vaults.stillHeld = () => false; });
  const authority = await authorityFor(fake, () => assert.fail('no dialog during preparation'));
  assertTimedOut(await page(authority));
  assert.ok(fake.verbs().includes('askStatus'));
  assert.deepEqual(fake.calls.at(-1).slice(0, 2), ['endQuestion', { runId: RUN, cause: 'preparation' }]);
  reply = { asks: false, view: STARTED };
  assert.equal((await page(authority)).state, 'starting');
});

caseOf('a hanging status call is aborted and its late question discarded', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const fake = engine({ askRun: PREPARING, askStatus: () => promise, endQuestion: ENDED, grantSend: STARTED });
  let shown = 0;
  const authority = await authorityFor(fake, () => { shown += 1; return { response: 1 }; });
  const result = await page(authority);
  assertTimedOut(result);
  assert.equal(fake.calls[1][2].aborted, true);
  resolve(ASKED);
  await wait(5);
  assert.equal(shown, 0);
  assert.deepEqual(fake.verbs(), ['askRun', 'askStatus', 'endQuestion']);
});

caseOf('failure or a hang in endQuestion still returns the timed-out result', async t => {
  for (const endQuestion of [() => { throw new Error('transport refused'); }, () => new Promise(() => {})]) {
    const fake = engine({ askRun: PREPARING, askStatus: PREPARING, endQuestion });
    t.after(() => { fake.vaults.stillHeld = () => false; });
    const authority = await authorityFor(fake, () => assert.fail('no dialog during preparation'));
    const start = performance.now();
    assertTimedOut(await page(authority));
    assert.ok(performance.now() - start < PAGE_MS + 50 + 400);
    assert.equal(fake.verbs().at(-1), 'endQuestion');
  }
});

caseOf('Resume by run id times the page dialog in follow', async () => {
  const fake = engine({ askRun: PREPARING, askStatus: ASKED, endQuestion: ENDED, grantSend: STARTED });
  const dialog = holdingDialog();
  const authority = await authorityFor(fake, dialog.show);
  assert.equal((await authority.run(VAULT, 'task', RUN)).preparing, true);
  const signal = await Promise.race([dialog.opened, wait(600).then(() => assert.fail('follow did not open the dialog'))]);
  const until = performance.now() + 600;
  while (!fake.verbs().includes('endQuestion') && performance.now() < until) await wait(5);
  assert.ok(signal?.aborted);
  dialog.click({ response: 1 });
  await wait(5);
  assert.deepEqual(fake.verbs(), ['askRun', 'askStatus', 'endQuestion']);
});

caseOf('a different open question expires the wait without blaming preparation', async () => {
  const { promise: ended, resolve: settle } = Promise.withResolvers();
  const { pageOnly, ...whole } = ASKED;
  const fake = engine({
    askRun: body => body.args.runId === RUN ? PREPARING : { ...whole, runId: SAMPLE },
    endQuestion: body => { settle(body.args); return ENDED; },
    grantSend: STARTED,
  });
  const dialog = holdingDialog();
  const authority = await authorityFor(fake, dialog.show);
  assert.equal((await authority.run(VAULT, 'task', RUN)).preparing, true);
  const other = authority.run(VAULT, 'other-task');
  await dialog.opened;
  const closing = await ended;
  dialog.click({ response: 1 });
  assert.equal((await other).state, 'starting', 'the other question can still be answered');
  assert.deepEqual(closing, { runId: RUN, cause: 'busy' });
  assert.deepEqual(fake.verbs(), ['askRun', 'askRun', 'endQuestion', 'grantSend']);
});

caseOf('Resume of a known job opens no dialog or answer timer', async () => {
  const fake = engine({ askRun: PREPARING, askStatus: { asks: false, pageOnly: true, view: STARTED }, endQuestion: ENDED });
  const authority = await authorityFor(fake, () => assert.fail('known job requires no dialog'));
  assert.equal((await page(authority)).state, 'starting');
  await wait(PAGE_MS * 2);
  assert.deepEqual(fake.verbs(), ['askRun', 'askStatus']);
});

caseOf('whole-run dialog has no signal and accepts a Yes after the page limit', async () => {
  const { pageOnly, ...whole } = ASKED;
  const fake = engine({ askRun: whole, grantSend: STARTED, endQuestion: ENDED });
  const authority = await authorityFor(fake, async (_window, options) => {
    assert.equal(options.signal, undefined);
    await wait(3 * PAGE_MS);
    return { response: 1 };
  });
  assert.equal((await authority.run(VAULT, 'task')).state, 'starting');
  assert.deepEqual(fake.verbs(), ['askRun', 'grantSend']);
});

caseOf('suspend aborts an open page dialog and ends that question', async () => {
  const fake = engine({ askRun: ASKED, endQuestion: ENDED, grantSend: STARTED });
  const dialog = holdingDialog();
  const powerMonitor = new EventEmitter();
  const authority = await authorityFor(fake, dialog.show, { powerMonitor, pageAskMs: 10_000 });
  const answer = page(authority);
  const signal = await dialog.opened;
  powerMonitor.emit('suspend');
  assertTimedOut(await answer);
  assert.equal(signal.aborted, true);
  assert.equal(powerMonitor.listenerCount('suspend'), 0);
  dialog.click({ response: 1 });
  assert.deepEqual(fake.verbs(), ['askRun', 'endQuestion']);
});

caseOf('a vault closed during a question grants nothing, and No still declines', async () => {
  const fake = engine({ askRun: ASKED, cancelSend: ENDED.view, grantSend: STARTED });
  let held = true;
  fake.vaults.stillHeld = () => held;
  fake.vaults.workPlace = async () => held ? { ...PLACE, epoch: 1 } : null;
  const closed = await authorityFor(fake, () => { held = false; return { response: 1 }; });
  await assert.rejects(page(closed), /not open/);
  assert.deepEqual(fake.verbs(), ['askRun']);
  held = true;
  const declined = await authorityFor(fake, () => ({ response: 0 }));
  assert.equal((await page(declined)).cancelled, true);
  assert.deepEqual(fake.verbs(), ['askRun', 'askRun', 'cancelSend']);
});
