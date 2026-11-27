'use strict';
// The question about sending one page (a comparison on the sample page, or a run from its chosen
// reading) waits two minutes for the person's answer. After that main tells the engine the question
// has expired, nothing is sent, the screen hears that it timed out, and a late answer does nothing.
// A fake engine and a fake dialog; nothing leaves this process.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const tasks = () => import('../mediawell-tasks.mjs');
const VAULT = 'a'.repeat(32);
const PLACE = { record: { path: '/made-up/record', device: '1', inode: '2' }, folders: [{ id: '1'.repeat(32), path: '/made-up/one', device: '1', inode: '3' }] };
const RUN = 'r'.repeat(32);
const ASKED = { asks: true, runId: RUN, nonce: 'made-up-nonce', taskName: 'Read the letters', items: 1, leftOut: [], readText: true,
  subject: { files: 1, pages: 1, first: { name: 'letter.png', page: null } },
  sends: [{ company: 'Reading desk', destination: 'http://127.0.0.1:8766', model: 'm', modelName: 'Model', instruction: false, source: 'polyscriptor', items: 1, kinds: ['image'] }] };
const EXPIRED = { asks: false, ended: true, expired: true, view: { runId: RUN, state: 'finished', reason: 'The question about sending this page timed out, so nothing was sent. Ask again to see it once more.' } };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function engine(reply) {
  const calls = [];
  const runtime = { state: { status: 'ready' }, async browseControl(_operation, body) {
    calls.push(body.verb);
    const value = reply[body.verb];
    assert.ok(value !== undefined, `unexpected ${body.verb}`);
    return typeof value === 'function' ? value(body) : Response.json(value);
  } };
  return { calls, runtime, vaults: { workPlace: async () => ({ ...PLACE, epoch: 1 }), recordPlace: async () => ({ ...PLACE, epoch: 1 }), opened: () => [], stillHeld: () => true } };
}

const PAGE_ASKS = [
  ['a run from the chosen reading', a => a.run(VAULT, 'task', { sampleRunId: 'b'.repeat(32) }), 'askRun'],
  ['a comparison on the sample page', a => a.sample(VAULT, 'task', [{ model: { source: 'polyscriptor', id: 'm' }, instruction: 'Read' }], { compareRunId: 'b'.repeat(32) }), 'askSample'],
];

for (const [name, ask, verb] of PAGE_ASKS) {
  test(`${name}: an answer after two minutes neither sends nor asks again`, async () => {
    const { createTaskAuthority } = await tasks();
    const { calls, runtime, vaults } = engine({ [verb]: ASKED, expireSend: EXPIRED, grantSend: { runId: RUN, state: 'starting' } });
    let shown = 0, aborted = null, late;
    // This dialog ignores being closed and answers yes long after the deadline: a late click.
    const dialog = { showMessageBox: (_window, options) => {
      shown += 1;
      options.signal?.addEventListener('abort', () => { aborted = true; });
      return new Promise(resolve => { late = () => resolve({ response: 1 }); });
    } };
    const authority = createTaskAuthority({ runtime, vaults, dialog, pollMs: 1, pageAskMs: 30 });
    const answer = await ask(authority);
    assert.equal(answer.timedOut, true);
    assert.equal(answer.cancelled, true);
    assert.equal(answer.runId, RUN);
    assert.equal(aborted, true, 'the question is closed when its time is up');
    late();
    await wait(20);
    assert.deepEqual(calls, [verb, 'expireSend']);
    assert.equal(shown, 1);
    // The one-question latch is free again: asking again is a fresh question.
    const again = engine({ [verb]: ASKED, grantSend: { runId: RUN, state: 'starting' } });
    const fresh = createTaskAuthority({ runtime: again.runtime, vaults, dialog: { showMessageBox: async () => ({ response: 1 }) }, pollMs: 1, pageAskMs: 30 });
    await ask(fresh);
    assert.deepEqual(again.calls, [verb, 'grantSend']);
  });

  test(`${name}: a preparation that never finishes stops after two minutes`, async () => {
    const { createTaskAuthority } = await tasks();
    const { calls, runtime, vaults } = engine({ [verb]: { preparing: true, runId: RUN, view: { runId: RUN, state: 'preparing' } },
      askStatus: { preparing: true, runId: RUN, view: { runId: RUN, state: 'preparing' } }, expireSend: EXPIRED });
    const dialog = { showMessageBox: async () => assert.fail('nothing is asked') };
    const authority = createTaskAuthority({ runtime, vaults, dialog, pollMs: 2, pageAskMs: 30 });
    const answer = await ask(authority);
    assert.equal(answer.timedOut, true);
    assert.equal(calls.at(-1), 'expireSend');
    assert.ok(!calls.includes('grantSend'));
  });

  test(`${name}: a look at the preparation that never returns stops after two minutes, and its late reply asks nothing`, async () => {
    const { createTaskAuthority } = await tasks();
    let reply;
    const { calls, runtime, vaults } = engine({ [verb]: { preparing: true, runId: RUN, view: { runId: RUN, state: 'preparing' } },
      askStatus: () => new Promise(resolve => { reply = () => resolve(Response.json(ASKED)); }), expireSend: EXPIRED });
    const dialog = { showMessageBox: async () => assert.fail('nothing is asked') };
    const authority = createTaskAuthority({ runtime, vaults, dialog, pollMs: 1, pageAskMs: 30 });
    const answer = await ask(authority);
    assert.equal(answer.timedOut, true);
    reply();
    await wait(20);
    assert.deepEqual(calls, [verb, 'askStatus', 'expireSend']);
  });
}

test('an answer in time still sends, and a no still declines', async () => {
  const { createTaskAuthority } = await tasks();
  for (const [response, verb] of [[1, 'grantSend'], [0, 'cancelSend']]) {
    const { calls, runtime, vaults } = engine({ askRun: ASKED, grantSend: { runId: RUN, state: 'starting' }, cancelSend: { runId: RUN, state: 'stopped' } });
    const dialog = { showMessageBox: async () => ({ response }) };
    const authority = createTaskAuthority({ runtime, vaults, dialog, pollMs: 1, pageAskMs: 1000 });
    const answer = await authority.run(VAULT, 'task', { sampleRunId: 'b'.repeat(32) });
    assert.deepEqual(calls, ['askRun', verb]);
    assert.equal(answer.timedOut, undefined);
  }
});

test('a vault closed while the page question is open sends nothing', async () => {
  const { createTaskAuthority } = await tasks();
  let held = true;
  const { calls, runtime, vaults } = engine({ askRun: ASKED, grantSend: { runId: RUN, state: 'starting' } });
  vaults.stillHeld = () => held;
  vaults.workPlace = async () => (held ? { ...PLACE, epoch: 1 } : null);
  const dialog = { showMessageBox: async () => { held = false; return { response: 1 }; } };
  const authority = createTaskAuthority({ runtime, vaults, dialog, pollMs: 1, pageAskMs: 1000 });
  await assert.rejects(authority.run(VAULT, 'task', { sampleRunId: 'b'.repeat(32) }), /not open/);
  assert.deepEqual(calls, ['askRun']);
});

test('a whole run question has no two-minute limit', async () => {
  const { createTaskAuthority } = await tasks();
  const { calls, runtime, vaults } = engine({ askRun: ASKED, grantSend: { runId: RUN, state: 'starting' } });
  const dialog = { showMessageBox: async (_window, options) => { assert.equal(options.signal, undefined); await wait(40); return { response: 1 }; } };
  const authority = createTaskAuthority({ runtime, vaults, dialog, pollMs: 1, pageAskMs: 10 });
  await authority.run(VAULT, 'task');
  assert.deepEqual(calls, ['askRun', 'grantSend']);
});

test('a look at a page preparation that fails at the transport still records the expiry', async () => {
  const { createTaskAuthority } = await tasks();
  const { calls, runtime, vaults } = engine({ askSample: { preparing: true, runId: RUN, pageOnly: true, view: { runId: RUN, state: 'preparing' } },
    askStatus: () => { throw new Error('The engine did not answer in time.'); }, expireSend: EXPIRED });
  const dialog = { showMessageBox: async () => assert.fail('nothing is asked') };
  const authority = createTaskAuthority({ runtime, vaults, dialog, pollMs: 1, pageAskMs: 1000 });
  const answer = await PAGE_ASKS[1][1](authority);
  assert.equal(answer.timedOut, true);
  assert.deepEqual(calls, ['askSample', 'askStatus', 'expireSend']);
});

test('a page run resumed by its run id is timed like any page question', async () => {
  const { createTaskAuthority } = await tasks();
  const { calls, runtime, vaults } = engine({ askRun: { ...ASKED, pageOnly: true }, expireSend: EXPIRED, grantSend: { runId: RUN, state: 'starting' } });
  let late;
  const dialog = { showMessageBox: (_window, options) => {
    assert.ok(options.signal, 'the page question can be closed');
    return new Promise(resolve => { late = () => resolve({ response: 1 }); });
  } };
  const authority = createTaskAuthority({ runtime, vaults, dialog, pollMs: 1, pageAskMs: 30 });
  const answer = await authority.run(VAULT, 'task', RUN);
  assert.equal(answer.timedOut, true);
  late();
  await wait(20);
  assert.deepEqual(calls, ['askRun', 'expireSend']);
});

test('a page run resumed by its run id while it prepares is held to the same limits', async () => {
  const { createTaskAuthority } = await tasks();
  const preparing = { preparing: true, runId: RUN, pageOnly: true, view: { runId: RUN, state: 'preparing' } };
  const { calls, runtime, vaults } = engine({ askRun: preparing, askStatus: preparing, expireSend: EXPIRED });
  const dialog = { showMessageBox: async () => assert.fail('nothing is asked') };
  const authority = createTaskAuthority({ runtime, vaults, dialog, pollMs: 2, pageAskMs: 30 });
  const answer = await authority.run(VAULT, 'task', RUN);
  assert.equal(answer.timedOut, true);
  assert.equal(calls.at(-1), 'expireSend');
});

test('a look that answers with a question just as the time runs out opens no dialog', async () => {
  const { createTaskAuthority } = await tasks();
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;
  try {
    const { calls, runtime, vaults } = engine({ askSample: { preparing: true, runId: RUN, pageOnly: true, view: { runId: RUN, state: 'preparing' } },
      // The reply is decoded after the two minutes have passed.
      askStatus: () => { shift += 1000; return Response.json({ ...ASKED, pageOnly: true }); }, expireSend: EXPIRED });
    const dialog = { showMessageBox: async () => assert.fail('no dialog after the time is up') };
    const authority = createTaskAuthority({ runtime, vaults, dialog, pollMs: 1, pageAskMs: 500 });
    const answer = await PAGE_ASKS[1][1](authority);
    assert.equal(answer.timedOut, true);
    assert.deepEqual(calls, ['askSample', 'askStatus', 'expireSend']);
  } finally { Date.now = realNow; }
});
