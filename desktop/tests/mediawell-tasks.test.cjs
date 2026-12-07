'use strict';
// The way to tasks from main: the window names a vault, main adds where it is, the tick is main's.
// A fake engine and a fake vault store. The runner's own tests are tests/test_task_runner.py.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const tasks = () => import('../mediawell-tasks.mjs');
const MEMBERS = ['1'.repeat(32), '2'.repeat(32)];
const PLACE = { record: { path: '/made-up/record', device: '1', inode: '2' }, folders: [{ id: '1'.repeat(32), path: '/made-up/one', device: '1', inode: '3' }] };

function fixture({ started = {}, places = {}, opened = ['a', 'b'] } = {}) {
  const calls = [];
  const runtime = { state: { status: 'ready' }, async browseControl(operation, body) {
    calls.push([operation, body]);
    if (body.verb === 'tick') return Response.json({ started: started[body.vaultId] ?? null });
    return Response.json({ ok: true });
  } };
  const vaults = { workPlace: async id => (id in places ? places[id] : PLACE), recordPlace: async id => (id in places ? places[id] && { ...places[id], members: MEMBERS } : { ...PLACE, members: MEMBERS }), opened: () => opened, stillHeld: () => true };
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
  authority.startSchedule();
  await new Promise(resolve => setTimeout(resolve, 30));
  authority.stopSchedule();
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
  assert.throws(() => handlers.get('mediawell:task-run')('event', 'a', 'task', 'run', 'more'), /Invalid task request/);
});

test('the schedule keeps ticking after the window stops a run', async t => {
  const { createTaskAuthority, installTaskIpc } = await tasks();
  const { calls, runtime, vaults } = fixture({ opened: ['a'] });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const authority = createTaskAuthority({ runtime, vaults, every: 5 });
  t.after(() => authority.stopSchedule());
  const handlers = new Map();
  installTaskIpc({ authority, validateMain: event => assert.equal(event, 'trusted'),
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) } });
  const advance = async () => {
    t.mock.timers.tick(5);
    await new Promise(resolve => setImmediate(resolve));
  };
  authority.startSchedule();
  await advance();
  assert.deepEqual(await handlers.get('mediawell:task-stop')('trusted', 'a', 'run'), { ok: true });
  await advance();
  assert.deepEqual(calls.map(([, { verb, args }]) => [verb, args]), [
    ['tick', { idleSeconds: 0 }], ['stop', { runId: 'run' }], ['tick', { idleSeconds: 0 }],
  ]);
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

for (const verb of ['archiveItems', 'reviewItems', 'searchReadiness', 'itemRecord', 'recordStates', 'runItems', 'runSummary', 'receipt', 'receipts', 'status']) {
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
      const vaults = { workPlace: async () => ({ ...PLACE, epoch: 7 }), recordPlace: async () => ({ ...PLACE, epoch: 7, members: MEMBERS }), stillHeld: (id, epoch) => id === 'a' && epoch === 7 && held };
      const authority = createTaskAuthority({runtime, vaults});
      const values = { reviewItems: ['task'], itemRecord: ['1'.repeat(32) + '/Canal-01.jpg'], recordStates: [['1'.repeat(32) + '/Canal-01.jpg']], runItems: ['run'], runSummary: ['run'], receipt: ['task'], status: ['run'] }[verb] ?? [];
      const pending = authority[verb]('a', ...values);
      await new Promise(resolve => setImmediate(resolve));
      held = false; release();
      await assert.rejects(pending, /vault|folder|access/i);
    });
  }
}

test('preload sends one batch receipt request through the main authority', async () => {
  const { createTaskAuthority, installTaskIpc } = await tasks();
  const { runtime, vaults } = fixture();
  const requests = [];
  const batch = { receipts: { a: { taskId: 'a' }, b: { taskId: 'b' } } };
  runtime.browseControl = async (route, body) => { requests.push([route, body]); return Response.json(batch); };
  const handlers = new Map();
  installTaskIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    validateMain: event => assert.equal(event, 'trusted'), authority: createTaskAuthority({ runtime, vaults }) });
  const modules = require('node:fs').readFileSync(require.resolve('../archive-preload.cjs'), 'utf8');
  let bridge;
  require('node:vm').runInNewContext(modules, { process: { argv: [] }, require: name => {
    assert.equal(name, 'electron');
    return { contextBridge: { exposeInMainWorld: (key, value) => { if (key === 'archiveDesktop') bridge = value; } },
      ipcRenderer: { invoke: (channel, ...args) => handlers.get(channel)('trusted', ...args) } };
  } });
  assert.deepEqual(await bridge.tasks.receipts('a'), batch);
  assert.deepEqual(requests, [['task', { vaultId: 'a', verb: 'receipts', args: {}, ...PLACE }]]);
  assert.throws(() => handlers.get('mediawell:task-receipts')('trusted', 'a', 'task'), /Invalid task request/);
});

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

test('Files record reads carry a vault path and an optional positive PDF page', async () => {
  const { createTaskAuthority, installTaskIpc } = await tasks();
  const { calls, runtime, vaults } = fixture();
  const authority = createTaskAuthority({ runtime, vaults });
  const handlers = new Map();
  installTaskIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, validateMain: event => { if (event !== 'trusted') throw Error('Untrusted frame'); }, authority });
  const path = '1'.repeat(32) + '/Canal-01.jpg';
  const pdf = '1'.repeat(32) + '/Canal.pdf';
  await handlers.get('mediawell:task-itemRecord')('trusted', 'a', path);
  await handlers.get('mediawell:task-itemRecord')('trusted', 'a', pdf, 3);
  await handlers.get('mediawell:task-recordStates')('trusted', 'a', [path]);
  assert.deepEqual(calls.map(([, body]) => [body.verb, body.args]), [['itemRecord', { path }], ['itemRecord', { path: pdf, page: 3 }], ['recordStates', { paths: [path] }]]);
  assert.throws(() => handlers.get('mediawell:task-itemRecord')('trusted', 'a', path, '/Users/someone'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-itemRecord')('trusted', 'a', pdf, 0), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-itemRecord')('trusted', 'a', pdf, 3, 'more'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-recordStates')('trusted', 'a', [path], 'more'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-itemRecord')('untrusted', 'a', path), /Untrusted frame/);
  assert.equal(calls.length, 3);
});

test('a record read goes with the stored folders from main, so an away folder keeps its records; other verbs do not', async () => {
  const { createTaskAuthority } = await tasks();
  const awayPlace = { ...PLACE, folders: [], members: MEMBERS };
  const { calls, runtime, vaults } = fixture({ places: {} });
  vaults.workPlace = async () => null;            // every folder away: no work can be placed
  vaults.recordPlace = async () => awayPlace;     // the record folder is here
  const authority = createTaskAuthority({ runtime, vaults });
  const path = '2'.repeat(32) + '/Canal-01.jpg';
  await authority.itemRecord('a', path);
  await authority.recordStates('a', [path]);
  assert.deepEqual(calls.map(([, body]) => body), [
    { vaultId: 'a', verb: 'itemRecord', args: { path }, ...awayPlace },
    { vaultId: 'a', verb: 'recordStates', args: { paths: [path] }, ...awayPlace }]);
  await assert.rejects(authority.list('a'), /not open/);
  assert.equal(calls.length, 2, 'a verb that needs the folders sends nothing');
});

// Ticket 06: the job holding the worker, named across vaults, and paused only through its own open vault.
const BLOCKER = { operation: 'task', vaultId: 'b', runId: 'run-b', taskName: 'Read scanned text', state: 'processing', phase: 'task', completed: 18, queued: 120, updatedAt: '2026-11-10T10:42:00Z', path: '/made-up/private.pdf' };
function blocked({ blocker = BLOCKER, places = {}, names = { a: 'My pics', b: 'Research archive' } } = {}) {
  const calls = [];
  const runtime = { async browseControl(operation, body) {
    calls.push([operation, body]);
    if (body.verb === 'searchReadiness' || body.verb === 'searchPlan') return Response.json({ blocked: 'busy', blocker, queueable: true });
    if (body.verb === 'pause') return Response.json({ runId: body.args.runId, state: 'running', taskId: 'secret-task', reason: null });
    return Response.json({ ok: true });
  } };
  const vaults = { workPlace: async id => (id in places ? places[id] : PLACE), opened: () => ['a', 'b'], stillHeld: () => true,
    vaultName: async id => { if (!(id in names)) throw new Error('Unknown vault'); return names[id]; } };
  return { calls, runtime, vaults };
}

test('readiness and plan name the blocking vault, and show another vault only its allowed fields', async () => {
  const { createTaskAuthority } = await tasks();
  const { runtime, vaults } = blocked();
  const authority = createTaskAuthority({ runtime, vaults });
  for (const verb of ['searchReadiness', 'searchPlan']) {
    const { blocker } = await authority[verb]('a');
    assert.deepEqual(blocker, { operation: 'task', vaultId: 'b', taskName: 'Read scanned text', state: 'processing', phase: 'task', completed: 18, queued: 120, updatedAt: '2026-11-10T10:42:00Z', vaultName: 'Research archive' });
  }
  const own = await authority.searchReadiness('b');
  assert.equal(own.blocker.runId, 'run-b', 'its own vault sees the run, to show it');
  assert.equal(own.blocker.vaultName, 'Research archive');
  assert.equal('path' in own.blocker, false);
});

test('an unreadable blocking vault is called another vault; no blocker passes through untouched', async () => {
  const { createTaskAuthority } = await tasks();
  const gone = blocked({ names: { a: 'My pics' } });
  assert.equal((await createTaskAuthority(gone).searchReadiness('a')).blocker.vaultName, 'another vault');
  const idle = blocked({ blocker: null });
  assert.equal((await createTaskAuthority(idle).searchReadiness('a')).blocker, null);
  const download = blocked({ blocker: { operation: 'download', model: 'embedding', taskName: 'Recording search', vaultId: null, runId: null, state: 'idle', completed: 0, queued: 0, updatedAt: null } });
  const shown = (await createTaskAuthority(download).searchReadiness('a')).blocker;
  assert.equal(shown.taskName, 'Recording search');
  assert.equal('vaultName' in shown, false);
});

test('pauseBlocking pauses the run main read, through the blocking vault, and answers only its state', async () => {
  const { createTaskAuthority } = await tasks();
  const { calls, runtime, vaults } = blocked();
  const answer = await createTaskAuthority({ runtime, vaults }).pauseBlocking('a');
  assert.deepEqual(answer, { paused: true, vaultName: 'Research archive', state: 'running' });
  assert.deepEqual(calls.map(([, body]) => [body.vaultId, body.verb, body.args]), [['a', 'searchReadiness', {}], ['b', 'pause', { runId: 'run-b' }]]);
});

test('pauseBlocking refuses a closed vault, extra arguments, and work that is not a vault task', async () => {
  const { createTaskAuthority, installTaskIpc } = await tasks();
  const closed = blocked({ places: { b: null } });
  await assert.rejects(createTaskAuthority(closed).pauseBlocking('a'), /^.*Open Research archive to pause its work\./);
  assert.deepEqual(closed.calls.map(([, body]) => body.verb), ['searchReadiness'], 'nothing reaches the closed vault');
  const unnamed = blocked({ places: { b: null }, names: { a: 'My pics' } });
  await assert.rejects(createTaskAuthority(unnamed).pauseBlocking('a'), /Open another vault to pause its work/);
  const extra = blocked();
  const authority = createTaskAuthority(extra);
  await assert.rejects(authority.pauseBlocking('a', 'run-chosen-by-window'), /Invalid task request/);
  await assert.rejects(authority.pauseBlocking('a', { runId: 'run-b', vaultId: 'b' }), /Invalid task request/);
  assert.deepEqual(extra.calls, []);
  const handlers = new Map();
  installTaskIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, validateMain: () => {}, authority });
  assert.throws(() => handlers.get('mediawell:task-pauseBlocking')('trusted', 'a', 'run-b'), /Invalid task request/);
  assert.deepEqual(extra.calls, []);
  for (const blocker of [{ ...BLOCKER, operation: 'import', runId: null, vaultId: null }, { ...BLOCKER, operation: 'download' }, { ...BLOCKER, runId: undefined }, null]) {
    const other = blocked({ blocker });
    await assert.rejects(createTaskAuthority(other).pauseBlocking('a'), blocker ? /not a task in a vault/ : /nothing was paused/);
    assert.deepEqual(other.calls.map(([, body]) => body.verb), ['searchReadiness']);
  }
  const away = blocked({ places: { a: null } });
  await assert.rejects(createTaskAuthority(away).pauseBlocking('a'), /not open/);
  assert.deepEqual(away.calls, []);
});

// Review finding 1: the asking vault's grant is checked again after main's own name lookup, before anything returns
// or is paused. The name lookup is held open while the asking vault is closed.
function revokedDuringName() {
  const fix = blocked();
  let held = true, release;
  const gate = new Promise(resolve => { release = resolve; });
  fix.vaults.workPlace = async id => ({ ...PLACE, epoch: id === 'a' ? 7 : 9 });
  fix.vaults.stillHeld = (id, epoch) => (id !== 'a' || held) && epoch === (id === 'a' ? 7 : 9);
  fix.vaults.vaultName = async id => { await gate; return id === 'b' ? 'Research archive' : 'My pics'; };
  return { ...fix, revoke() { held = false; release(); } };
}
for (const verb of ['searchReadiness', 'searchPlan']) {
  test(`${verb} refuses when the asking vault closes during the vault-name lookup`, async () => {
    const { createTaskAuthority } = await tasks();
    const fix = revokedDuringName();
    const pending = createTaskAuthority(fix)[verb]('a');
    await new Promise(resolve => setTimeout(resolve, 5));
    fix.revoke();
    await assert.rejects(pending, /not open/);
  });
}
test('pauseBlocking sends no pause when the asking vault closes during the vault-name lookup', async () => {
  const { createTaskAuthority } = await tasks();
  const fix = revokedDuringName();
  const pending = createTaskAuthority(fix).pauseBlocking('a');
  await new Promise(resolve => setTimeout(resolve, 5));
  fix.revoke();
  await assert.rejects(pending, /not open/);
  assert.deepEqual(fix.calls.map(([, body]) => body.verb), ['searchReadiness'], 'nothing reached the blocking vault');
});

test('a run\'s items and summary are window verbs that carry only the run and a page, and refuse anything more', async () => {
  const { createTaskAuthority, installTaskIpc } = await tasks();
  const { calls, runtime, vaults } = fixture();
  const authority = createTaskAuthority({ runtime, vaults });
  const handlers = new Map();
  const channels = installTaskIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, validateMain: () => {}, authority });
  assert.ok(channels.includes('mediawell:task-runItems') && channels.includes('mediawell:task-runSummary'));
  await handlers.get('mediawell:task-runItems')('trusted', 'a', 'run', 200);
  await handlers.get('mediawell:task-runSummary')('trusted', 'a', 'run');
  assert.deepEqual(calls.map(([, body]) => [body.verb, body.args]), [['runItems', { runId: 'run', offset: 200 }], ['runSummary', { runId: 'run' }]]);
  assert.throws(() => handlers.get('mediawell:task-runItems')('trusted', 'a', 'run', 0, 'more'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-runSummary')('trusted', 'a', 'run', { vaultId: 'b' }), /Invalid task request/);
  assert.equal(calls.length, 2, 'a refused call reaches no engine');
  const preload = require('node:fs').readFileSync(require('node:path').join(__dirname, '../archive-preload.cjs'), 'utf8');
  assert.match(preload, /'runItems', 'runSummary'/);
});

test('a task\'s receipt is a window verb that carries only the task, is fenced to the grant, and refuses anything more', async () => {
  const { createTaskAuthority, installTaskIpc, STILL_HELD } = await tasks();
  const { calls, runtime, vaults } = fixture();
  const authority = createTaskAuthority({ runtime, vaults });
  const handlers = new Map();
  const channels = installTaskIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, validateMain: () => {}, authority });
  assert.ok(channels.includes('mediawell:task-receipt') && STILL_HELD.includes('receipt'));
  await handlers.get('mediawell:task-receipt')('trusted', 'a', 'task');
  assert.deepEqual(calls.map(([operation, body]) => [operation, body.vaultId, body.verb, body.args, body.record, body.members]), [['task', 'a', 'receipt', { taskId: 'task' }, PLACE.record, undefined]]);
  assert.throws(() => handlers.get('mediawell:task-receipt')('trusted', 'a', 'task', 'more'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-receipt')('trusted'), /Invalid task request/);
  assert.equal(calls.length, 1, 'a refused call reaches no engine');
  const preload = require('node:fs').readFileSync(require('node:path').join(__dirname, '../archive-preload.cjs'), 'utf8');
  assert.match(preload, /'receipt'/);
});

const ITEM = '1'.repeat(32) + '/Canal-01.jpg';
const ENTRY = { type: 'gallery', name: 'Canals and bridges', filter: { category: 'Waterways', kinds: ['image'] }, layout: 'gallery' };

function organisationFixture() {
  const calls = [];
  const runtime = { async browseControl(operation, body) { calls.push([operation, body]); return Response.json({ ok: true }); } };
  const vaults = { workPlace: async () => PLACE, recordPlace: async () => ({ ...PLACE, members: MEMBERS }), stillHeld: () => true, opened: () => ['a'] };
  return { calls, runtime, vaults };
}

function installed({ installTaskIpc }, authority, validateMain = event => { if (event !== 'trusted') throw Error('Untrusted frame'); }) {
  const handlers = new Map();
  const channels = installTaskIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, validateMain, authority });
  return { handlers, channels };
}

test('extra arguments and an untrusted frame are refused before the engine is asked', async () => {
  const module = await tasks();
  const { calls, runtime, vaults } = organisationFixture();
  const { handlers } = installed(module, module.createTaskAuthority({ runtime, vaults }));
  assert.throws(() => handlers.get('mediawell:task-organisations')('trusted', 'a', '/Users/someone'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-saveOrganisation')('trusted', 'a', ENTRY, null, 'more'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-removeOrganisation')('trusted', 'a', 'id', 'rev', 'more'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-setCategories')('trusted', 'a', ITEM, [], null, '/etc'), /Invalid task request/);
  assert.throws(() => handlers.get('mediawell:task-saveOrganisation')('untrusted', 'a', ENTRY, null), /Untrusted frame/);
  assert.equal(calls.length, 0);
});

test('a gallery of an away folder stays reachable; a closed vault sends nothing', async () => {
  const module = await tasks();
  const { calls, runtime, vaults } = organisationFixture();
  vaults.workPlace = async () => null;                                      // every folder away
  vaults.recordPlace = async () => ({ ...PLACE, folders: [], members: MEMBERS });
  const authority = module.createTaskAuthority({ runtime, vaults });
  await authority.organisations('a');
  await authority.saveOrganisation('a', ENTRY, null);
  assert.deepEqual(calls.map(([, body]) => body.folders), [[], []]);
  vaults.recordPlace = async () => null;
  await assert.rejects(authority.organisations('a'), /not open/);
  await assert.rejects(authority.setCategories('a', ITEM, ['x'], null), /not open/);
  assert.equal(calls.length, 2);
});

for (const during of ['reply', 'decode']) {
  test(`organisations refuses revocation during ${during}; a save keeps its committed answer`, async () => {
    const { createTaskAuthority, STILL_HELD } = await tasks();
    assert.ok(STILL_HELD.includes('organisations'));
    for (const verb of ['saveOrganisation', 'removeOrganisation', 'setCategories']) assert.ok(!STILL_HELD.includes(verb), verb);
    let held = true, release;
    const gate = new Promise(resolve => { release = resolve; });
    const runtime = { async browseControl() {
      if (during === 'reply') await gate;
      return new Response(new ReadableStream({ async start(controller) {
        if (during === 'decode') await gate;
        controller.enqueue(new TextEncoder().encode('{"entries":[{"name":"synthetic"}],"revision":null}'));
        controller.close();
      } }));
    } };
    const vaults = { workPlace: async () => ({ ...PLACE, epoch: 7 }), recordPlace: async () => ({ ...PLACE, epoch: 7, members: MEMBERS }), stillHeld: (id, epoch) => id === 'a' && epoch === 7 && held };
    const authority = createTaskAuthority({ runtime, vaults });
    const pending = authority.organisations('a');
    await new Promise(resolve => setImmediate(resolve));
    held = false; release();
    await assert.rejects(pending, /not open/);
    assert.deepEqual(await authority.saveOrganisation('a', ENTRY, null), { entries: [{ name: 'synthetic' }], revision: null });
  });
}

test('selection reads withhold locked vaults and the CLI shares the grant check', async () => {
  const module = await tasks();
  const { vaults } = organisationFixture();
  const saved = { id: '1'.repeat(16), type: 'selection', items: [{ path: ITEM }] };
  let locked = false, held = true, writes = 0;
  vaults.selectionLocked = async () => locked;
  vaults.stillHeld = () => held;
  const authority = module.createTaskAuthority({
    vaults,
    runtime: { async browseControl(_operation, { verb }) {
      if (verb !== 'organisations') writes++;
      return Response.json({ entries: [ENTRY, saved], revision: 'r'.repeat(64) });
    } },
  });
  assert.deepEqual((await authority.listSelections('a')).entries, [saved]);
  locked = true;
  assert.deepEqual((await authority.organisations('a')).entries, [ENTRY]);
  await assert.rejects(authority.listSelections('a'), /locked/);
  await assert.rejects(authority.saveOrganisation('a', saved, null), /locked/);
  await assert.rejects(authority.removeOrganisation('a', saved.id, null), /locked/);
  locked = false;
  held = false;
  await assert.rejects(authority.listSelections('a'), /vault/i);
  await assert.rejects(authority.saveOrganisation('a', saved, null), /vault/i);
  assert.equal(writes, 0);
});
