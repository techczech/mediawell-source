'use strict';
// The way to tasks from main: the window names a vault, main adds where it is, the tick is main's.
// A fake engine and a fake vault store. The runner's own tests are tests/test_task_runner.py.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const tasks = () => import('../mediawell-tasks.mjs');
const PLACE = { record: { path: '/made-up/record', device: '1', inode: '2' }, folders: [{ id: '1'.repeat(32), path: '/made-up/one', device: '1', inode: '3' }] };

function fixture({ started = {}, places = {}, opened = ['a', 'b'] } = {}) {
  const calls = [];
  const runtime = { state: { status: 'ready' }, async browseControl(operation, body) {
    calls.push([operation, body]);
    if (body.verb === 'tick') return Response.json({ started: started[body.vaultId] ?? null });
    return Response.json({ ok: true });
  } };
  const vaults = { workPlace: async id => (id in places ? places[id] : PLACE), opened: () => opened };
  return { calls, runtime, vaults };
}

test('a verb carries the vault and where main says it is; the window supplies neither path', async () => {
  const { createTaskAuthority } = await tasks();
  const { calls, runtime, vaults } = fixture();
  const authority = createTaskAuthority({ runtime, vaults });
  await authority.edit('a', 'task', { instruction: 'Again' });
  await authority.failures('a', 'run');
  assert.deepEqual(calls[0], ['task', { vaultId: 'a', verb: 'edit', args: { taskId: 'task', changes: { instruction: 'Again' } }, ...PLACE }]);
  assert.deepEqual(calls[1][1].args, { runId: 'run' });
});

test('a vault that is closed or has lost its record folder sends nothing', async () => {
  const { createTaskAuthority } = await tasks();
  const { calls, runtime, vaults } = fixture({ places: { a: null } });
  await assert.rejects(createTaskAuthority({ runtime, vaults }).run('a', 'task'), /not open/);
  assert.deepEqual(calls, []);
});

test('a tick starts at most one job, gives idle time, and survives a vault that fails', async () => {
  const { createTaskAuthority } = await tasks();
  const { calls, runtime, vaults } = fixture({ started: { b: 'run' }, opened: ['a', 'b', 'c'] });
  const fail = { ...vaults, workPlace: async id => { if (id === 'a') throw new Error('no'); return PLACE; } };
  await createTaskAuthority({ runtime, vaults: fail, idleSeconds: () => 400 }).tick();
  assert.deepEqual(calls.map(([, body]) => [body.vaultId, body.args]), [['b', { idleSeconds: 400 }]]);
});

test('a tick does nothing until the engine is ready, and the timer stops', async () => {
  const { createTaskAuthority } = await tasks();
  const { calls, runtime, vaults } = fixture();
  runtime.state.status = 'starting';
  const authority = createTaskAuthority({ runtime, vaults, every: 5 });
  await authority.tick();
  assert.deepEqual(calls, []);
  runtime.state.status = 'ready';
  authority.start();
  await new Promise(resolve => setTimeout(resolve, 30));
  authority.stop();
  const seen = calls.length;
  assert.ok(seen > 0);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(calls.length <= seen + 2, 'a call already on its way may land; none start after stop');
});

test('the window has every verb but the tick, each checked as the main frame', async () => {
  const { installTaskIpc } = await tasks();
  const handlers = new Map();
  const seen = [];
  const channels = installTaskIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, validateMain: event => seen.push(event), authority: { run: (...args) => args } });
  assert.equal(channels.includes('mediawell:task-tick'), false);
  assert.deepEqual(await handlers.get('mediawell:task-run')('event', 'a', 'task'), ['a', 'task']);
  assert.deepEqual(seen, ['event']);
  assert.throws(() => handlers.get('mediawell:task-run')('event', 'a', 'task', 'more'), /Invalid task request/);
});
