'use strict';
// Ticket 05 in main: failed items by reason, and a retry of an explicit selection, asked about like Run.
// A fake engine, a fake vault store and a fake dialog. The engine's own checks are tests/test_failure_recovery.py.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const tasks = () => import('../mediawell-tasks.mjs');
const PLACE = { record: { path: '/made-up/record', device: '1', inode: '2' }, folders: [{ id: '1'.repeat(32), path: '/made-up/one', device: '1', inode: '3' }] };
const ITEM = n => `${'1'.repeat(32)}/Picture-${n}.jpg`;

/** `asks` is what the engine answers to askRetry. */
function fixture({ asks = { asks: false }, held = () => true, answer = null } = {}) {
  const calls = [], shown = [];
  const runtime = { state: { status: 'ready' }, async browseControl(operation, body) {
    calls.push([body.verb, body.args]);
    if (body.verb === 'askRetry') return Response.json(asks);
    if (body.verb === 'retryItems' || body.verb === 'grantSend') return Response.json({ runId: 'retry-1', state: 'starting' });
    if (body.verb === 'cancelSend') return Response.json({ runId: 'retry-1', state: 'stopped' });
    if (body.verb === 'failures') return Response.json({ failures: [{ path: ITEM(1), kind: 'image', reason: null }] });
    if (body.verb === 'failureReasons') return Response.json([{ reason: null, count: 1 }]);
    return Response.json({ ok: true });
  } };
  const vaults = { workPlace: async () => ({ ...PLACE, epoch: 3 }), recordPlace: async () => null, opened: () => ['a'], stillHeld: held };
  const dialog = answer === null ? null : { showMessageBox: async (_window, question) => { shown.push(question); return { response: answer }; } };
  return { calls, shown, runtime, vaults, dialog };
}

test('a retry is checked in main before anything reaches the engine', async () => {
  const { createTaskAuthority } = await tasks();
  const fix = fixture();
  const authority = createTaskAuthority(fix);
  const many = Array.from({ length: 513 }, (_, n) => ITEM(n));
  for (const values of [[], ['task'], ['task', 'run'], ['task', 'run', []], ['task', 'run', many], ['task', 'run', [ITEM(1), ITEM(1)]],
    ['task', 'run', ITEM(1)], ['task', 'run', [7]], ['task', 'run', ['']], ['task', 'run', ['x'.repeat(4097)]], ['', 'run', [ITEM(1)]], ['task', 7, [ITEM(1)]],
    ['task', 'run', [ITEM(1)], 'more']]) {
    await assert.rejects(authority.retryItems('a', ...values), /Invalid task request/, JSON.stringify(values).slice(0, 80));
  }
  assert.deepEqual(fix.calls, []);
  const most = Array.from({ length: 512 }, (_, n) => ITEM(n));
  await authority.retryItems('a', 'task', 'run', most);
  assert.deepEqual(fix.calls.map(([verb]) => verb), ['askRetry', 'retryItems']);
  assert.equal(fix.calls[1][1].paths.length, 512);
});

test('a retry on this Mac asks nothing and runs exactly the named items', async () => {
  const { createTaskAuthority } = await tasks();
  const fix = fixture({ answer: 1 });
  const view = await createTaskAuthority(fix).retryItems('a', 'task', 'run', [ITEM(2), ITEM(1)]);
  assert.deepEqual(view, { runId: 'retry-1', state: 'starting' });
  assert.deepEqual(fix.calls, [['askRetry', { taskId: 'task', runId: 'run', paths: [ITEM(2), ITEM(1)] }], ['retryItems', { taskId: 'task', runId: 'run', paths: [ITEM(2), ITEM(1)] }]]);
  assert.deepEqual(fix.shown, [], 'no question');
});

const ASKED = { asks: true, runId: 'retry-1', nonce: 'n'.repeat(64), taskName: 'Describe pictures', items: 2, leftOut: [], sends: [{ company: 'OpenAI', model: 'made-up-model', items: 2, kinds: ['image'] }] };

test('a retry that sends is asked about in main, and only a yes grants it', async () => {
  const { createTaskAuthority, sendQuestion } = await tasks();
  const yes = fixture({ asks: ASKED, answer: 1 });
  assert.deepEqual(await createTaskAuthority(yes).retryItems('a', 'task', 'run', [ITEM(1), ITEM(2)]), { runId: 'retry-1', state: 'starting' });
  assert.deepEqual(yes.shown, [sendQuestion(ASKED)]);
  assert.deepEqual(yes.calls.map(([verb, args]) => [verb, args]), [['askRetry', { taskId: 'task', runId: 'run', paths: [ITEM(1), ITEM(2)] }], ['grantSend', { runId: 'retry-1', nonce: ASKED.nonce }]]);
  assert.ok(!yes.calls.some(([verb]) => verb === 'retryItems'), 'the granted run is launched by the grant, not by a second retry');
  const no = fixture({ asks: ASKED, answer: 0 });
  const answer = await createTaskAuthority(no).retryItems('a', 'task', 'run', [ITEM(1), ITEM(2)]);
  assert.equal(answer.cancelled, true);
  assert.deepEqual(no.calls.map(([verb]) => verb), ['askRetry', 'cancelSend']);
  assert.equal(JSON.stringify(answer).includes(ASKED.nonce), false, 'the nonce stays in main');
  const unasked = fixture({ asks: ASKED });
  await assert.rejects(createTaskAuthority(unasked).retryItems('a', 'task', 'run', [ITEM(1)]), /could not ask you/);
  assert.deepEqual(unasked.calls.map(([verb]) => verb), ['askRetry', 'cancelSend']);
});

test('a retry being prepared answers at once; main asks when the engine knows', async () => {
  const { createTaskAuthority } = await tasks();
  const fix = fixture({ asks: { preparing: true, runId: 'retry-1', view: { runId: 'retry-1', state: 'preparing' } }, answer: 1 });
  const authority = createTaskAuthority({ ...fix, pollMs: 5 });
  assert.deepEqual(await authority.retryItems('a', 'task', 'run', [ITEM(1)]), { runId: 'retry-1', state: 'preparing', preparing: true });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(fix.calls.some(([verb, args]) => verb === 'askStatus' && args.runId === 'retry-1'));
});

for (const verb of ['failures', 'failureReasons', 'outstandingFailures', 'outstandingReasons']) {
  test(`${verb} names items, so it is refused when the vault's access changed while the engine answered`, async () => {
    const { createTaskAuthority } = await tasks();
    let held = true;
    const fix = fixture({ held: (id, epoch) => id === 'a' && epoch === 3 && held });
    const authority = createTaskAuthority(fix);
    await authority[verb]('a', 'run');
    held = false;
    await assert.rejects(authority[verb]('a', 'run'), /not open/);
  });
}

test('the reason filter goes as given, and null is the rows with no reason', async () => {
  const { createTaskAuthority } = await tasks();
  const fix = fixture();
  const authority = createTaskAuthority(fix);
  await authority.failures('a', 'run', 0, 'The model could not read this one.');
  await authority.failures('a', 'run', 200, null);
  await authority.failures('a', 'run');
  assert.deepEqual(fix.calls.map(([, args]) => args), [{ runId: 'run', offset: 0, reason: 'The model could not read this one.' }, { runId: 'run', offset: 200, reason: null }, { runId: 'run' }]);
});

test('the window reaches the new verbs from the main frame only, with their arity', async () => {
  const { createTaskAuthority, installTaskIpc } = await tasks();
  const fix = fixture();
  const handlers = new Map();
  const channels = installTaskIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, validateMain: event => { if (event !== 'trusted') throw Error('Untrusted frame'); }, authority: createTaskAuthority(fix) });
  for (const verb of ['failureReasons', 'retryItems']) assert.ok(channels.includes(`mediawell:task-${verb}`));
  assert.equal(channels.includes('mediawell:task-askRetry'), false, 'the question step is main\'s own');
  assert.throws(() => handlers.get('mediawell:task-retryItems')('untrusted', 'a', 'task', 'run', [ITEM(1)]), /Untrusted frame/);
  assert.throws(() => handlers.get('mediawell:task-retryItems')('trusted', 'a', 'task', 'run', [ITEM(1)], 'more'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-failureReasons')('trusted', 'a', 'run', 'more'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-failures')('trusted', 'a', 'run', 0, null, 'more'), /Invalid task request/);
  assert.deepEqual(fix.calls, []);
  await handlers.get('mediawell:task-retryItems')('trusted', 'a', 'task', 'run', [ITEM(1)]);
  await handlers.get('mediawell:task-failureReasons')('trusted', 'a', 'run');
  assert.deepEqual(fix.calls.map(([verb]) => verb), ['askRetry', 'retryItems', 'failureReasons']);
});

test('the preload exposes the failure reasons and the retry as task verbs', async () => {
  const preload = await fs.readFile(path.join(__dirname, '../archive-preload.cjs'), 'utf8');
  assert.match(preload, /'failures', 'failureReasons', 'retryItems', 'outstandingFailures', 'outstandingReasons'/);
});

test('the window treats exactly the engine\'s catch-alls, and no reason, as cause not reported', async () => {
  const ts = require('../../web/node_modules/typescript');
  const source = await fs.readFile(path.join(__dirname, '../../web/src/tasks-api.ts'), 'utf8');
  const api = { exports: {} };
  new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(api.exports);
  const { unreported, causeWords, UNKNOWN_REASON, GENERIC_REASON } = api.exports;
  const runner = await fs.readFile(path.join(__dirname, '../../rag_worker/task_execution.py'), 'utf8');
  assert.equal(runner.match(/^UNKNOWN_FAILURE = '(.*)'$/m)?.[1], UNKNOWN_REASON, 'the same sentence as the engine writes');
  for (const reason of [null, '', GENERIC_REASON, UNKNOWN_REASON]) assert.equal(unreported(reason), true);
  assert.equal(unreported('This Mac ran out of memory on this item. Close other apps, then run the task again for it.'), false);
  assert.equal(causeWords([{ path: 'a', reason: UNKNOWN_REASON }, { path: 'b', reason: null }], 2), 'Cause not reported.');
});

test('a retry of the task\'s outstanding failures names no run; any other run id is refused in main', async () => {
  const { createTaskAuthority, retryArgs } = await tasks();
  assert.deepEqual(retryArgs('task', null, [ITEM(1)]), { taskId: 'task', runId: null, paths: [ITEM(1)] });
  const fix = fixture();
  const authority = createTaskAuthority(fix);
  for (const run of [undefined, 7, '', ['run']]) await assert.rejects(authority.retryItems('a', 'task', run, [ITEM(1)]), /Invalid task request/);
  assert.deepEqual(fix.calls, []);
  await authority.retryItems('a', 'task', null, [ITEM(1)]);
  assert.deepEqual(fix.calls, [['askRetry', { taskId: 'task', runId: null, paths: [ITEM(1)] }], ['retryItems', { taskId: 'task', runId: null, paths: [ITEM(1)] }]]);
});

test('Run asks about the whole scope; Resume names its run, and is asked about the same way', async () => {
  const { createTaskAuthority, installTaskIpc } = await tasks();
  const fix = fixture();
  const authority = createTaskAuthority(fix);
  await authority.run('a', 'task');
  await authority.run('a', 'task', 'retry-1');
  assert.deepEqual(fix.calls, [['askRun', { taskId: 'task' }], ['run', { taskId: 'task' }], ['askRun', { taskId: 'task', runId: 'retry-1' }], ['run', { taskId: 'task', runId: 'retry-1' }]]);
  const asked = fixture({ answer: 0 });
  asked.runtime.browseControl = async (operation, body) => { asked.calls.push([body.verb, body.args]); return Response.json(body.verb === 'askRun' ? ASKED : { runId: 'retry-1', state: 'paused' }); };
  assert.equal((await createTaskAuthority(asked).run('a', 'task', 'retry-1')).cancelled, true);
  assert.deepEqual(asked.calls.map(([verb]) => verb), ['askRun', 'cancelSend'], 'no yes, no resume');
  const handlers = new Map();
  installTaskIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, validateMain: () => {}, authority });
  assert.throws(() => handlers.get('mediawell:task-run')('trusted', 'a', 'task', 'retry-1', 'more'), /Invalid task request/);
});

test('Run on this page names only the comparison sample, through the same checked Run request', async () => {
  const { createTaskAuthority, installTaskIpc } = await tasks();
  const fix = fixture();
  const handlers = new Map();
  installTaskIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    validateMain: () => {}, authority: createTaskAuthority(fix) });
  const run = handlers.get('mediawell:task-run');
  const sampleRunId = 'a'.repeat(32);
  for (const invalid of [{ sampleRunId, nonce: 'yes' }, { sampleRunId: 'not a sample id' }, { grant: true }, null]) {
    assert.throws(() => run('trusted', 'a', 'task', invalid), /Invalid task request/);
  }
  assert.deepEqual(fix.calls, []);
  await run('trusted', 'a', 'task', { sampleRunId });
  assert.deepEqual(fix.calls, [
    ['askRun', { taskId: 'task', sampleRunId }],
    ['run', { taskId: 'task', sampleRunId }],
  ]);
});

// The vault is released while the Send question is open. A yes sends nothing: the grant is gone before the engine is
// asked. A no cannot reach the engine either, so the run stays asking, and the next Run asks again with a new nonce.
for (const [answer, said] of [[1, 'Send'], [0, 'Cancel']]) {
  test(`releasing the vault during the Send question, then ${said}, sends nothing`, async () => {
    const { createTaskAuthority } = await tasks();
    const fix = fixture({ answer: 0 });
    let open = true;
    fix.vaults.workPlace = async () => (open ? { ...PLACE, epoch: 3 } : null);
    fix.vaults.stillHeld = () => open;
    fix.dialog.showMessageBox = async () => { open = false; return { response: answer }; };
    fix.runtime.browseControl = async (operation, body) => { fix.calls.push([body.verb, body.args]); return Response.json(body.verb === 'askRun' ? ASKED : { runId: 'retry-1', state: 'starting' }); };
    await assert.rejects(createTaskAuthority(fix).run('a', 'task'), /This vault is not open/);
    assert.deepEqual(fix.calls.map(([verb]) => verb), ['askRun'], 'no grant, no cancel, no run reached the engine');
  });
}

test('the worklist counts and opens the task\'s outstanding failures, not only the last run\'s', async () => {
  const ts = require('../../web/node_modules/typescript');
  const source = await fs.readFile(path.join(__dirname, '../../web/src/tasks-api.ts'), 'utf8');
  const api = { exports: {} };
  new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(api.exports);
  const line = items => ({ items, recorded: 0, fields: {}, waiting: 0 });
  // A retry of 2 of 65 did both: its own run failed none, 63 of the first run still stand.
  const retry = { runId: 'retry-1', taskId: 'describe-pictures', mode: 'run', state: 'finished', reason: null, review: true, total: 2, done: 2, skipped: 0, failed: 0, remaining: 0, sent: null, createdAt: '2026-11-11', finishedAt: '2026-11-11T12:00:00Z' };
  const task = { id: 'describe-pictures', name: 'Describe pictures', instruction: 'x', scope: { type: 'kind', kinds: ['image'] }, schedule: 'manual', review: false, created_at: '2026-11-04', version: 1,
    model: { source: 'multiwell', id: 'generation' }, output: { kind: 'description', field: 'description' }, lastRun: retry, outstandingFailed: 63 };
  const view = api.exports.workView({ cover: { kinds: { image: line(65) }, unreadable_records: 0 }, searched: null, tasks: [task], models: [{ id: 'generation', name: 'G', size_bytes: 1, status: 'ready' }], offered: [], plan: null });
  assert.equal(view.lines[0].counts.failed, 63);
  const row = view.outcomes.find(entry => entry.id === 'starter:describe');
  assert.match(row.status, /63 failed/);
  assert.deepEqual(row.actions.map(action => [action.do, action.label, action.taskId, action.runId]), [['failures', 'See 63 failures', 'describe-pictures', undefined]]);
  assert.deepEqual(view.attention.map(item => [item.kind, item.failed, item.text, item.action.runId]), [['failed', 63, 'Describe pictures: 63 pictures failed and have not been done since.', undefined]]);
  const done = api.exports.workView({ cover: { kinds: { image: line(65) }, unreadable_records: 0 }, searched: null, tasks: [{ ...task, outstandingFailed: 0 }], models: [{ id: 'generation', name: 'G', size_bytes: 1, status: 'ready' }], offered: [], plan: null });
  assert.equal(done.attention.length, 0, 'none left to see');
});
