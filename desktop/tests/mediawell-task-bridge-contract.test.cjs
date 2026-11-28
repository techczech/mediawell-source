'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const contract = require('../mediawell-task-bridge-contract.json');
const { TASK_BRIDGE } = require('../archive-smoke.cjs');

const root = path.resolve(__dirname, '../..');

function assertVerbs(layer, actual, expected) {
  const names = new Set(actual);
  const wanted = new Set(expected);
  const missing = expected.filter(name => !names.has(name));
  const extra = actual.filter(name => !wanted.has(name));
  assert.deepEqual({ missing, extra }, { missing: [], extra: [] }, layer);
}

function preloadTasks(ipcRenderer) {
  let tasks;
  runInNewContext(readFileSync(require.resolve('../archive-preload.cjs'), 'utf8'), {
    process: { argv: [] },
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld(key, bridge) { if (key === 'archiveDesktop') tasks = bridge.tasks; } },
        ipcRenderer,
      };
    },
  });
  assert.ok(tasks, 'Preload: archiveDesktop.tasks is missing');
  return tasks;
}

function installTestingBridge(installTaskIpc, authority) {
  const event = {};
  const handlers = new Map();
  installTaskIpc({
    authority,
    validateMain: received => assert.equal(received, event),
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
  });
  return preloadTasks({
    invoke: (channel, ...args) => handlers.get(channel)(event, ...structuredClone(args)),
  });
}

test('task bridge surfaces and their policies match the contract', async () => {
  const entries = Object.entries(contract);
  for (const [verb, entry] of entries) {
    assert.ok(['shared', 'engine', 'bridge'].includes(entry.surface), `Contract: invalid surface for ${verb}`);
    assert.equal(typeof entry.lockFree, 'boolean', `Contract: classify lockFree for ${verb}`);
    assert.equal(typeof entry.grantRecheck, 'boolean', `Contract: classify grantRecheck for ${verb}`);
    if ('recordPlace' in entry) assert.equal(entry.recordPlace, true, `Contract: classify recordPlace for ${verb}`);
  }
  const engineVerbs = entries.filter(([, entry]) => entry.surface !== 'bridge').map(([verb]) => verb);
  const bridgeVerbs = entries.filter(([, entry]) => entry.surface !== 'engine').map(([verb]) => verb);
  const lockFree = entries.filter(([, entry]) => entry.lockFree).map(([verb]) => verb);
  const grantRecheck = entries.filter(([, entry]) => entry.grantRecheck).map(([verb]) => verb);
  const recordPlace = entries.filter(([, entry]) => entry.recordPlace).map(([verb]) => verb);

  const engine = JSON.parse(execFileSync(path.join(root, '.build/engine-tests/bin/python'), ['-B', '-c', [
    'import json',
    'from rag_worker.task_runner import VERBS, READ_ONLY_VERBS, RECORD_VERBS',
    'print(json.dumps({"verbs": sorted(VERBS), "lockFree": sorted(READ_ONLY_VERBS), "recordPlace": sorted(RECORD_VERBS)}))',
  ].join('\n')], { cwd: root, encoding: 'utf8', timeout: 30_000 }));
  const { createTaskAuthority, installTaskIpc, RECORD_PLACE, STILL_HELD } = await import('../mediawell-tasks.mjs');
  const authority = createTaskAuthority({});
  const channels = [];
  const prefix = 'mediawell:task-';
  installTaskIpc({
    authority, validateMain() {},
    ipcMain: { handle(channel) {
      assert.ok(channel.startsWith(prefix), `Main IPC: unexpected channel ${channel}`);
      channels.push(channel.slice(prefix.length));
    } },
  });

  const tasks = preloadTasks({});

  assertVerbs('Engine VERBS', engine.verbs, engineVerbs);
  assertVerbs('Engine READ_ONLY_VERBS', engine.lockFree, lockFree);
  assertVerbs('Engine RECORD_VERBS', engine.recordPlace, recordPlace);
  assertVerbs('Main IPC', channels, bridgeVerbs);
  assertVerbs('Main STILL_HELD', STILL_HELD, grantRecheck);
  assertVerbs('Main RECORD_PLACE', RECORD_PLACE, recordPlace);
  assertVerbs('Preload archiveDesktop.tasks', Object.keys(tasks), bridgeVerbs);
  assert.ok(TASK_BRIDGE, 'Packaged readiness: expected task verbs are missing');
  assertVerbs('Packaged readiness', TASK_BRIDGE, Object.keys(tasks));
});

test('every preload task verb delivers its arguments through main to the engine', async t => {
  const { createTaskAuthority, installTaskIpc } = await import('../mediawell-tasks.mjs');
  const record = { path: '/fixture/record', device: '1', inode: '2' };
  const folder = { id: 'f'.repeat(32), path: '/fixture/folder', device: '1', inode: '3' };
  const place = { record, folders: [folder], epoch: 7 };
  const recordPlace = { ...place, members: [folder.id] };
  const vaultId = 'fixture';
  const blockerId = 'blocking-vault';
  const nonce = 'fixture-nonce';
  const calls = [];
  const runtime = { async browseControl(route, body) {
    calls.push([route, body]);
    if (route === 'find') return Response.json({ hits: [], vaults: [{ vault_id: vaultId, searched: true }] });
    if (['askRun', 'askSample', 'askRetry'].includes(body.verb)) return Response.json({ asks: false });
    if (body.verb === 'askRebuild') return Response.json({ nonce, needed: false, items: 1, vectors: 2 });
    if (body.verb === 'searchReadiness') return Response.json({
      blocker: { operation: 'task', vaultId: blockerId, runId: 'blocking-run' },
    });
    return Response.json({ state: 'paused' });
  } };
  const vaults = {
    workPlace: async () => place,
    recordPlace: async () => recordPlace,
    stillHeld: () => true,
    vaultName: async id => id,
  };
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'page-xml-'));
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const fixture = Buffer.from('<PcGts>Synthetic file selection</PcGts>');
  const filename = path.join(scratch, 'fixture.xml');
  await fs.writeFile(filename, fixture);
  let choice = { canceled: false, filePaths: [filename] };
  const dialog = {
    showMessageBox: async () => ({ response: 1 }),
    showOpenDialog: async (_, options) => {
      assert.deepEqual(options.properties, ['openFile']);
      assert.deepEqual(options.filters, [{ name: 'PAGE XML', extensions: ['xml'] }]);
      return choice;
    },
  };
  const tasks = installTestingBridge(installTaskIpc, createTaskAuthority({ runtime, vaults, dialog }));
  const spec = { name: 'Fixture task' };
  const changes = { instruction: 'Read the fixture' };
  const entry = { name: 'Fixture gallery' };
  const taskId = 'task-1';
  const runId = 'run-2';
  const itemPath = `${folder.id}/fixture.txt`;
  const paths = [itemPath];
  const offset = 50;
  const reason = 'fixture reason';
  const revision = 'revision-3';
  const kinds = ['text'];
  const tags = ['fixture'];
  const tag = tags[0];
  const scope = { type: 'kind', kinds };
  const model = { source: 'local', id: 'model-4' };
  const candidates = [{ model, instruction: 'Describe this item' }];
  const proposalId = 'proposal-5';
  const action = 'edit';
  const text = 'Fixture correction';
  const taskCall = (verb, args = {}, id = vaultId, target = place) =>
    ['task', { vaultId: id, verb, args, ...target }];
  const recordCall = (verb, args = {}) => taskCall(verb, args, vaultId, recordPlace);
  const cases = {
    archiveItems: [[offset, tag, kinds], taskCall('archiveItems', { offset, tag, kinds })],
    coverage: [[], taskCall('coverage')],
    create: [[spec], taskCall('create', { spec })],
    decidePageXml: [[itemPath, proposalId, 'accept', revision], recordCall('decidePageXml', { path: itemPath, proposalId, action: 'accept', revision })],
    decideProposal: [[taskId, itemPath, proposalId, action, revision, text],
      taskCall('decideProposal', { taskId, path: itemPath, proposalId, action, revision, text })],
    edit: [[taskId, changes], taskCall('edit', { taskId, changes })],
    failureReasons: [[runId], taskCall('failureReasons', { runId })],
    failures: [[runId, offset, reason], taskCall('failures', { runId, offset, reason })],
    get: [[taskId], taskCall('get', { taskId })],
    importPageXml: [[itemPath], taskCall('importPageXml', { path: itemPath, xml: fixture.toString('base64') })],
    itemRecord: [[itemPath], recordCall('itemRecord', { path: itemPath })],
    list: [[], taskCall('list')],
    makeSearchable: [[], taskCall('makeSearchable')],
    models: [['text'], taskCall('models', { kind: 'text' })],
    organisations: [[], recordCall('organisations')],
    outstandingFailures: [[taskId, offset, reason], taskCall('outstandingFailures', { taskId, offset, reason })],
    outstandingReasons: [[taskId], taskCall('outstandingReasons', { taskId })],
    pause: [[runId], taskCall('pause', { runId })],
    reask: [[taskId, itemPath], taskCall('reask', { taskId, path: itemPath })],
    receipt: [[taskId], taskCall('receipt', { taskId })],
    receipts: [[], taskCall('receipts')],
    recordStates: [[paths], recordCall('recordStates', { paths })],
    removeOrganisation: [['gallery-6', revision], recordCall('removeOrganisation', { id: 'gallery-6', revision })],
    retryItems: [[taskId, runId, paths], taskCall('askRetry', { taskId, runId, paths }),
      taskCall('retryItems', { taskId, runId, paths })],
    reviewCount: [[taskId], taskCall('reviewCount', { taskId })],
    reviewItems: [[taskId, offset], taskCall('reviewItems', { taskId, offset })],
    run: [[taskId, runId], taskCall('askRun', { taskId, runId }), taskCall('run', { taskId, runId })],
    runItems: [[runId, offset], taskCall('runItems', { runId, offset })],
    runSummary: [[runId], taskCall('runSummary', { runId })],
    sample: [[taskId, candidates], taskCall('askSample', { taskId, candidates }), taskCall('sample', { taskId, candidates })],
    sampleResults: [[runId], taskCall('sampleResults', { runId })],
    saveOrganisation: [[entry, revision], recordCall('saveOrganisation', { entry, revision })],
    searchCoverage: [[], taskCall('searchCoverage')],
    searchPlan: [[], taskCall('searchPlan')],
    searchReadiness: [[], taskCall('searchReadiness')],
    setCategories: [[itemPath, tags, revision], recordCall('setCategories', { path: itemPath, tags, revision })],
    status: [[runId], taskCall('status', { runId })],
    stop: [[runId], taskCall('stop', { runId })],
    timeRange: [[taskId, scope, model], taskCall('timeRange', { taskId, scope, model })],
  };
  const request = { query: 'fixture', kinds, limit: 3, method: 'words' };
  const special = {
    rebuildIndex: [[vaultId], taskCall('askRebuild'), taskCall('rebuildIndex', { nonce })],
    pauseBlocking: [[vaultId], taskCall('searchReadiness'), taskCall('pause', { runId: 'blocking-run' }, blockerId)],
    find: [[[vaultId], request], ['find', { ...request, vaults: [{ vaultId, ...place }] }]],
    cancelFind: [['closed-search']],
    cancelReviewCount: [['closed-count']],
  };
  const bridgeVerbs = Object.keys(contract).filter(verb => contract[verb].surface !== 'engine');
  assertVerbs('Bridge call expectations', [...Object.keys(cases), ...Object.keys(special)], bridgeVerbs);
  for (const verb of bridgeVerbs) {
    await t.test(verb, async () => {
      const start = calls.length;
      const [args, ...expected] = special[verb] ?? cases[verb];
      await tasks[verb](...(Object.hasOwn(special, verb) ? args : [vaultId, ...args]));
      assert.deepEqual(calls.slice(start), expected);
    });
  }
  const picture = `${folder.id}/fixture.png`;
  const count = calls.length;
  choice = { canceled: true, filePaths: [] };
  assert.deepEqual(await tasks.importPageXml(vaultId, picture), { cancelled: true });
  choice = { canceled: false, filePaths: [filename] };
  await fs.truncate(filename, 1024 * 1024 + 1);
  await assert.rejects(tasks.importPageXml(vaultId, picture), /up to 1 MiB/);
  const link = path.join(scratch, 'link.xml');
  await fs.symlink(filename, link);
  choice = { canceled: false, filePaths: [link] };
  await assert.rejects(tasks.importPageXml(vaultId, picture), /readable local PAGE XML file/);
  await assert.rejects(async () => tasks.importPageXml(vaultId, picture, filename), /Invalid task request/);
  assert.equal(calls.length, count, 'only a file chosen by the native dialog can reach the engine');

});

const startCases = {
  run: { ask: 'askRun', args: ['fixture-task'] },
  sample: { ask: 'askSample', args: ['fixture-task'] },
  retryItems: { ask: 'askRetry', args: ['fixture-task', 'fixture-run', ['fixture-folder/note.txt']] },
};
const runView = { runId: 'fixture-run', state: 'starting' };
const revocationCases = [
  ...Object.keys(startCases).map(verb => ({ verb, during: verb, reply: runView })),
  { verb: 'sampleResults', during: 'sampleResults', reply: { ...runView, candidates: [],
    items: [{ path: 'fixture-folder/note.txt', result: { text: 'Fixture output' } }] } },
  ...Object.entries(startCases).map(([verb, { ask }]) => ({
    verb, during: ask, reply: { preparing: true, runId: runView.runId, view: runView },
  })),
  { verb: 'run', during: 'askRun', reply: { asks: false, view: runView } },
  { verb: 'run', during: 'grantSend', reply: runView, response: 1 },
  { verb: 'sample', during: 'cancelSend', reply: runView, response: 0 },
];

for (const { verb, during, reply, response } of revocationCases) {
  test(`${verb} refuses to return the reply from ${during} after the vault is released`, { timeout: 2000 }, async () => {
    const { createTaskAuthority, installTaskIpc } = await import('../mediawell-tasks.mjs');
    const requested = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const place = { record: { path: '/fixture/record' }, folders: [], epoch: 7 };
    let held = true;
    const runtime = {
      async browseControl(route, body) {
        assert.equal(route, 'task');
        assert.equal(body.vaultId, 'fixture');
        assert.equal(body.epoch, place.epoch);
        if (body.verb === during) {
          requested.resolve();
          await answer.promise;
          return Response.json(reply);
        }
        assert.equal(body.verb, startCases[verb]?.ask);
        return Response.json(response === undefined ? { asks: false } : {
          asks: true, runId: runView.runId, nonce: 'fixture-nonce', taskName: 'Fixture task', items: 1, leftOut: [],
          sends: [{ company: 'Fixture provider', model: 'Fixture model', items: 1, kinds: ['text'] }],
        });
      },
    };
    const vaults = {
      workPlace: async () => held ? place : null,
      stillHeld: (id, epoch) => id === 'fixture' && epoch === place.epoch && held,
    };
    const dialog = { showMessageBox: async () => ({ response }) };
    const tasks = installTestingBridge(installTaskIpc, createTaskAuthority({ runtime, vaults, dialog }));
    const pending = tasks[verb]('fixture', ...(startCases[verb]?.args ?? [runView.runId]));
    await Promise.race([requested.promise, pending.then(() => assert.fail(`No ${during} request`))]);
    held = false;
    answer.resolve();
    await assert.rejects(pending, { name: 'BrowseRefused', message: /vault is not open/ });
  });
}

for (const [response, verb] of [[1, 'grantSend'], [0, 'cancelSend']]) {
  test(`a folder reconnect during the dialog still delivers the ${verb} reply`, async () => {
    const { createTaskAuthority, installTaskIpc } = await import('../mediawell-tasks.mjs');
    const requested = [];
    const folder = { id: '1'.repeat(32), path: '/fixture/folder' };
    const reconnected = { id: '2'.repeat(32), path: '/fixture/reconnected' };
    let place = { record: { path: '/fixture/record' }, folders: [folder], epoch: 7 };
    const vaults = {
      workPlace: async () => place,
      stillHeld: (id, epoch) => id === 'fixture' && epoch === place.epoch,
    };
    const runtime = {
      async browseControl(route, body) {
        assert.equal(route, 'task');
        requested.push(body);
        if (body.verb === 'askRun') return Response.json({
          asks: true, runId: runView.runId, nonce: 'fixture-nonce', taskName: 'Fixture task', items: 1, leftOut: [],
          sends: [{ company: 'Fixture provider', model: 'Fixture model', items: 1, kinds: ['text'] }],
        });
        return Response.json(runView);
      },
    };
    const dialog = { async showMessageBox() {
      place = { ...place, folders: [folder, reconnected], epoch: 8 };
      return { response };
    } };
    const tasks = installTestingBridge(installTaskIpc, createTaskAuthority({ runtime, vaults, dialog }));
    const reply = await tasks.run('fixture', 'fixture-task');
    assert.deepEqual(requested.map(({ verb, epoch, folders }) => [verb, epoch, folders]), [
      ['askRun', 7, [folder]],
      [verb, 8, [folder, reconnected]],
    ]);
    assert.deepEqual(reply, response === 1 ? runView : { ...runView, cancelled: true });
  });
}

test('new searches and screen cancellation abort the matching file-name walk and ignore late replies', { timeout: 2000 }, async () => {
  const { createTaskAuthority, installTaskIpc } = await import('../mediawell-tasks.mjs');
  const started = Array.from({ length: 4 }, () => Promise.withResolvers());
  const requests = [];
  const folder = { id: '1'.repeat(32), path: '/fixture/folder' };
  const place = { record: { path: '/fixture/record' }, folders: [folder], epoch: 7 };
  const vaults = {
    workPlace: async () => place,
    recordPlace: async () => ({ ...place, members: [folder.id] }),
    stillHeld: (id, epoch) => id === 'fixture' && epoch === place.epoch,
  };
  const runtime = {
    async browseControl(route, body, { signal } = {}) {
      assert.equal(route, 'find');
      const answer = Promise.withResolvers();
      const request = { body, signal, answer };
      started[requests.length].resolve(request);
      requests.push(request);
      return answer.promise;
    },
  };
  const tasks = installTestingBridge(installTaskIpc, createTaskAuthority({ runtime, vaults }));
  const ids = ['fixture'], query = 'Canal';
  const old = tasks.find(ids, { query, method: 'names' });
  const oldRequest = await started[0].promise;
  const recent = tasks.find(ids, { query, method: 'names', kinds: ['image'] });
  const recentRequest = await started[1].promise;
  assert.equal(oldRequest.signal.aborted, true);
  assert.equal(recentRequest.signal.aborted, false);
  assert.deepEqual(recentRequest.body.kinds, ['image']);
  const exact = tasks.find(ids, { query, method: 'words' });
  const exactRequest = await started[2].promise;
  assert.equal(recentRequest.signal.aborted, true);
  assert.equal(exactRequest.signal, undefined);

  const hits = [{ vault_id: 'fixture', name: 'Canal.jpg' }];
  const coverage = [{ vault_id: 'fixture', searched: true, names: { checked: 1, matched: 1, incomplete: false } }];
  oldRequest.answer.resolve(Response.json({ hits, vaults: coverage }));
  recentRequest.answer.reject(recentRequest.signal.reason);
  exactRequest.answer.resolve(Response.json({ hits, vaults: [{ vault_id: 'fixture', searched: true }] }));
  assert.deepEqual(await old, { hits: [], vaults: [] });
  assert.deepEqual(await recent, { hits: [], vaults: [] });
  assert.deepEqual(await exact, { hits, vaults: [{ vault_id: 'fixture', searched: true }] });

  const open = tasks.find(ids, { query, method: 'names', searchId: 'open-search' });
  const openRequest = await started[3].promise;
  assert.equal('searchId' in openRequest.body, false, 'the request identifier stays in main');
  await tasks.cancelFind('closed-search');
  assert.equal(openRequest.signal.aborted, false, 'an earlier screen cannot cancel the current search');
  await tasks.cancelFind('open-search');
  assert.equal(openRequest.signal.aborted, true);
  openRequest.answer.resolve(Response.json({ hits, vaults: coverage }));
  assert.deepEqual(await open, { hits: [], vaults: [] });
});
