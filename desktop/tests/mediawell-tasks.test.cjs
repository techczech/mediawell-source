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
  const vaults = { workPlace: async id => (id in places ? places[id] : PLACE), opened: () => opened, stillHeld: () => true };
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


test('review decisions carry the shown revision and fail before engine access for an untrusted frame', async () => {
  const {createTaskAuthority, installTaskIpc}=await tasks();
  const {calls,runtime,vaults}=fixture();
  const authority=createTaskAuthority({runtime,vaults});
  await authority.decideProposal('a','task','folder/picture.jpg','proposal','accept','shown-revision');
  assert.deepEqual(calls[0][1].args,{taskId:'task',path:'folder/picture.jpg',proposalId:'proposal',action:'accept',revision:'shown-revision'});
  const handlers=new Map();
  installTaskIpc({ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},validateMain:()=>{throw Error('Untrusted frame');},authority});
  assert.throws(()=>handlers.get('mediawell:task-decideProposal')({},'a','task','folder/picture.jpg','proposal','accept','shown-revision'),/Untrusted frame/);
  assert.equal(calls.length,1);
});

for (const verb of ['archiveItems', 'reviewItems', 'searchReadiness', 'itemRecord', 'recordStates']) {
  for (const during of ['reply', 'decode']) {
    test(`${verb} refuses revocation during ${during}`, async () => {
      const { createTaskAuthority } = await tasks();
      let held = true, release;
      const gate = new Promise(resolve => { release = resolve; });
      const runtime = { async browseControl() {
        if (during === 'reply') await gate;
        return new Response(new ReadableStream({ async start(controller) {
          if (during === 'decode') await gate;
          controller.enqueue(new TextEncoder().encode('{"items":[{"path":"synthetic/private.txt"}]}'));
          controller.close();
        } }));
      } };
      const vaults = { workPlace: async () => ({ ...PLACE, epoch: 7 }), stillHeld: (id, epoch) => id === 'a' && epoch === 7 && held };
      const authority = createTaskAuthority({runtime, vaults});
      const values = { reviewItems: ['task'], itemRecord: ['1'.repeat(32) + '/Canal-01.jpg'], recordStates: [['1'.repeat(32) + '/Canal-01.jpg']] }[verb] ?? [];
      const pending = authority[verb]('a', ...values);
      await new Promise(resolve => setImmediate(resolve));
      held = false; release();
      await assert.rejects(pending, /vault|folder|access/i);
    });
  }
}

test('record reads carry typed cursor and mutations keep their existing completion semantics', async () => {
  const { createTaskAuthority } = await tasks();
  const {calls, runtime, vaults} = fixture();
  vaults.stillHeld = () => true;
  const authority = createTaskAuthority({runtime, vaults});
  const cursor = {record: 0, proposal: 20, path: 'synthetic/a.txt', revision: 'a'.repeat(64)};
  await authority.reviewItems('a', 'task', cursor);
  assert.deepEqual(calls[0][1].args, {taskId:'task', offset:cursor});
  vaults.stillHeld = () => false;
  assert.deepEqual(await authority.decideProposal('a','task','synthetic/a.txt','p','reject','revision'), {ok:true});
});

test('search readiness carries only the checked vault and accepts no arguments', async () => {
  const { createTaskAuthority, installTaskIpc } = await tasks();
  const { calls, runtime, vaults } = fixture();
  const authority = createTaskAuthority({ runtime, vaults });
  const handlers = new Map();
  installTaskIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, validateMain: event => { assert.equal(event, 'trusted'); }, authority });
  await handlers.get('mediawell:task-searchReadiness')('trusted', 'a');
  assert.deepEqual(calls[0], ['task', { vaultId: 'a', verb: 'searchReadiness', args: {}, ...PLACE }]);
  assert.throws(() => handlers.get('mediawell:task-searchReadiness')('untrusted', 'a'));
  assert.throws(() => handlers.get('mediawell:task-searchReadiness')('trusted', 'a', { path: '/untrusted' }), /Invalid task request/);
  assert.equal(calls.length, 1);
});

test('Files record reads carry only a vault path and accept no extra arguments', async () => {
  const { createTaskAuthority, installTaskIpc } = await tasks();
  const { calls, runtime, vaults } = fixture();
  const authority = createTaskAuthority({ runtime, vaults });
  const handlers = new Map();
  installTaskIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, validateMain: event => { if (event !== 'trusted') throw Error('Untrusted frame'); }, authority });
  const path = '1'.repeat(32) + '/Canal-01.jpg';
  await handlers.get('mediawell:task-itemRecord')('trusted', 'a', path);
  await handlers.get('mediawell:task-recordStates')('trusted', 'a', [path]);
  assert.deepEqual(calls.map(([, body]) => [body.verb, body.args]), [['itemRecord', { path }], ['recordStates', { paths: [path] }]]);
  assert.throws(() => handlers.get('mediawell:task-itemRecord')('trusted', 'a', path, '/Users/someone'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-recordStates')('trusted', 'a', [path], 'more'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-itemRecord')('untrusted', 'a', path), /Untrusted frame/);
  assert.equal(calls.length, 2);
});

test('the preload exposes the Files record reads as task verbs', async () => {
  const preload = await require('node:fs/promises').readFile(require('node:path').join(__dirname, '../archive-preload.cjs'), 'utf8');
  assert.match(preload, /'itemRecord', 'recordStates'/);
});
