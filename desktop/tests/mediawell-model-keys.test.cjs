'use strict';
// Keys and what the engine may be told, the question before a run, and the window's surface. A
// fake engine and a fake keychain, and one test of the real code on a throwaway keychain file.
// Nothing reaches the login keychain, a provider or LM Studio.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const keys = () => import('../mediawell-model-keys.mjs');
const tasks = () => import('../mediawell-tasks.mjs');
const MARKER = 'sk-made-up-marker-7f3a9c';
const VAULT = 'a'.repeat(32);
const PLACE = { record: { path: '/made-up/record', device: '1', inode: '2' }, folders: [{ id: '1'.repeat(32), path: '/made-up/one', device: '1', inode: '3' }] };

function memory() {
  const held = new Map();
  return { held, has: async id => held.has(id), get: async id => held.get(id) ?? null, set: async (id, key) => { held.set(id, key); return true; }, remove: async id => held.delete(id) };
}
const ready = answer => ({ state: { status: 'ready' }, calls: [], async browseControl(operation, body) { this.calls.push([operation, body]); return Response.json({ answer }); } });

test('a key the company accepts goes to the keychain; one it does not is not saved', async () => {
  const { createModelKeys } = await keys();
  const keychain = memory();
  const accepted = ready('accepted');
  const store = createModelKeys({ keychain, runtime: accepted });
  assert.deepEqual(await store.add('openai', MARKER), { ok: true });
  assert.equal(keychain.held.get('openai'), MARKER);
  assert.deepEqual(accepted.calls, [['model-key-check', { provider: 'openai', key: MARKER }]]);
  assert.deepEqual((await store.list()).filter(row => row.key).map(row => row.id), ['openai']);
  assert.equal(JSON.stringify(await store.list()).includes(MARKER), false);

  for (const [answer, words] of [['refused', /did not accept/], ['unknown', /could not be reached/]]) {
    const result = await createModelKeys({ keychain, runtime: ready(answer) }).add('google', MARKER);
    assert.equal(result.ok, false);
    assert.match(result.error, words);
    assert.match(result.error, /Nothing was saved/);
    assert.equal(result.error.includes(MARKER), false);
    assert.equal(keychain.held.has('google'), false);
  }
});

test('a key that is not a key, or a service that is not one, reaches nothing', async () => {
  const { createModelKeys } = await keys();
  const keychain = memory(), runtime = ready('accepted');
  const store = createModelKeys({ keychain, runtime });
  for (const bad of ['short', `${MARKER}\ndelete-keychain`, `${MARKER}" -U`, `${MARKER} x`, 7, null]) assert.equal((await store.add('openai', bad)).ok, false);
  await assert.rejects(store.add('elsewhere', MARKER), /Choose one/);
  await assert.rejects(store.remove('__proto__'), /Choose one/);
  assert.deepEqual(runtime.calls, []);
  assert.equal(keychain.held.size, 0);
});

test('removing a key deletes it, and says so only when it has gone', async () => {
  const { createModelKeys, modelAccess } = await keys();
  const keychain = memory();
  keychain.held.set('openai', MARKER);
  const store = createModelKeys({ keychain, runtime: ready('accepted') });
  const access = modelAccess({ keys: store, vaults: { localOnly: async () => false } });
  assert.deepEqual((await access(VAULT, null)).services, ['openai']);
  assert.deepEqual(await store.remove('openai'), { ok: true });
  assert.equal(keychain.held.has('openai'), false);
  assert.deepEqual(await access(VAULT, null), { localOnly: false, services: [] });
  assert.deepEqual(await access(VAULT, 'openai'), { localOnly: false, services: [] });
  const stuck = { ...memory(), has: async () => true, remove: async () => false };
  assert.equal((await createModelKeys({ keychain: stuck, runtime: ready('accepted') }).remove('openai')).ok, false);
});

test('a Local only vault is given no key, and nor is anything that is not a vault', async () => {
  const { createModelKeys, modelAccess } = await keys();
  const keychain = memory();
  keychain.held.set('openai', MARKER);
  let local = true;
  const access = modelAccess({ keys: createModelKeys({ keychain, runtime: ready('accepted') }), vaults: { localOnly: async () => local } });
  assert.deepEqual(await access(VAULT, 'openai'), { localOnly: true, services: ['openai'] });
  local = false;
  assert.equal((await access(VAULT, 'openai')).key, MARKER);
  for (const vault of [null, undefined, 'not a vault', 7]) assert.equal(JSON.stringify(await access(vault, 'openai')).includes(MARKER), false);
  assert.equal(JSON.stringify(await access(VAULT, 'elsewhere')).includes(MARKER), false);
  assert.equal(JSON.stringify(await access(VAULT, null)).includes(MARKER), false);
  local = true;                                 // and it is judged at each ask
  assert.equal((await access(VAULT, 'openai')).key, undefined);
});

test('the broker needs its credential, takes a small body, and fails closed', async t => {
  const { startSettingsBroker } = await import('../mediawell-settings-broker.mjs');
  const broker = await startSettingsBroker({}, {});
  t.after(() => broker.close());
  const post = (body, headers = { authorization: `Bearer ${broker.token}` }) => fetch(`${broker.origin}/model-access`, { method: 'POST', body, headers });
  const good = JSON.stringify({ vaultId: VAULT, provider: 'openai' });
  assert.equal((await post(good)).status, 503, 'not serving models yet');
  broker.serveModels(async () => ({ localOnly: false, services: ['openai'], key: MARKER }));
  assert.equal((await post(good, {})).status, 403);
  assert.equal((await post(good, { authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await post(good, { authorization: `Bearer ${broker.token}`, origin: 'http://example.test' })).status, 403);
  assert.equal((await post('x'.repeat(4096))).status, 503);
  assert.equal((await post('not json')).status, 503);
  assert.equal((await fetch(`${broker.origin}/model-access`, { headers: { authorization: `Bearer ${broker.token}` } })).status, 403);
  assert.equal((await (await post(good)).json()).key, MARKER);
  broker.serveModels(async () => { throw new Error(MARKER); });
  const failed = await post(good);
  assert.equal(failed.status, 503);
  assert.equal(await failed.text(), '');
});

const canKeychain = process.platform === 'darwin' && require('node:fs').existsSync('/usr/bin/security');
test('the real Keychain code, on a throwaway keychain file: stored, read, removed, and off every argument list', { skip: !canKeychain && 'no security tool' }, async t => {
  const { createKeychain, createModelKeys } = await keys();
  const { spawn } = require('node:child_process');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'multiwell-keychain-'));
  const file = path.join(directory, 'made-up.keychain-db');
  t.after(async () => {
    spawnSync('/usr/bin/security', ['delete-keychain', file]);
    await fs.rm(directory, { recursive: true, force: true });
  });
  assert.equal(spawnSync('/usr/bin/security', ['create-keychain', '-p', 'made-up-password', file]).status, 0);
  const seen = [];
  const keychain = createKeychain({ keychain: file, spawnProcess: (command, args, options) => { seen.push({ command, args }); return spawn(command, args, options); } });
  const store = createModelKeys({ keychain, runtime: ready('accepted') });
  assert.equal(await keychain.get('openai'), null);
  assert.deepEqual(await store.add('openai', MARKER), { ok: true });
  assert.equal(await keychain.get('openai'), MARKER);
  assert.deepEqual((await store.list()).filter(row => row.key).map(row => row.id), ['openai']);
  assert.deepEqual(await store.remove('openai'), { ok: true });
  assert.equal(await keychain.has('openai'), false);
  assert.ok(seen.length > 3);
  for (const { command, args } of seen) {
    assert.equal(command, '/usr/bin/security');
    assert.equal(args.join(' ').includes(MARKER), false, 'a key on an argument list can be read by any process');
    assert.ok(args[0] === '-i' || args.includes(file), 'every call names the throwaway keychain');
  }
  assert.equal(spawnSync('/usr/bin/security', ['list-keychains']).stdout.toString().includes(file), false, 'left out of the search list');
});

function engine({ asked = null, grant = { runId: 'run', state: 'starting' } } = {}) {
  const calls = [];
  const runtime = { state: { status: 'ready' }, async browseControl(operation, body) {
    calls.push(body.verb);
    if (['askRun', 'askSample', 'askRetry'].includes(body.verb)) return Response.json(asked ?? { asks: false });
    if (body.verb === 'grantSend') return Response.json({ ...grant, nonce: body.args.nonce });
    if (body.verb === 'cancelSend') return Response.json({ runId: body.args.runId, state: 'stopped' });
    return Response.json({ runId: 'run', state: 'starting', verb: body.verb });
  } };
  return { calls, runtime, vaults: { workPlace: async () => PLACE, opened: () => [], stillHeld: () => true } };
}
const ASKED = { asks: true, runId: 'run', nonce: 'made-up-nonce', taskName: 'Summarise papers', items: 450, leftOut: [{ reason: 'This item is too long for this model.', items: 2 }, { reason: 'This model cannot read this kind of file.', items: 1 }],
  sends: [{ company: 'OpenAI', model: 'made-up-model', items: 450, kinds: ['document'] }] };

test('a run with nothing to ask about needs no question', async () => {
  const { createTaskAuthority } = await tasks();
  const { calls, runtime, vaults } = engine();
  const dialog = { showMessageBox: async () => assert.fail('nothing to ask') };
  const authority = createTaskAuthority({ runtime, vaults, dialog });
  assert.equal((await authority.run(VAULT, 'task')).verb, 'run');
  assert.equal((await authority.sample(VAULT, 'task')).verb, 'sample');
  assert.deepEqual(calls, ['askRun', 'run', 'askSample', 'sample']);
});

test('the question is main\'s, in the engine\'s own numbers, and only Run in it starts the run', async () => {
  const { createTaskAuthority } = await tasks();
  const shown = [];
  for (const [response, verb] of [[0, 'cancelSend'], [1, 'grantSend']]) {
    const { calls, runtime, vaults } = engine({ asked: ASKED });
    const dialog = { showMessageBox: async (window, options) => { shown.push([window, options]); return { response }; } };
    const result = await createTaskAuthority({ runtime, vaults, dialog, window: 'main window' }).run(VAULT, 'task');
    assert.deepEqual(calls, ['askRun', verb]);
    assert.equal(calls.includes('run'), false, 'the plain verb is not used');
    if (response === 0) assert.equal(result.cancelled, true);
  }
  const [window, options] = shown[0];
  assert.equal(window, 'main window');
  assert.equal(options.message, 'Send 450 documents to OpenAI?');
  assert.deepEqual([options.buttons, options.cancelId, options.defaultId], [['Cancel', 'Run'], 0, 0]);
  for (const words of ['Kinds sent: documents', 'How many: 450 items', 'OpenAI', 'made-up-model', 'Also sent: your instruction', 'Not sent:', 'tags, notes and the record', 'Left out, not sent: 2 items. This item is too long', 'Left out, not sent: 1 item. This model cannot read']) assert.ok(options.detail.includes(words), words);
  assert.equal(JSON.stringify(options).includes(ASKED.nonce), false);
});

test('a rebuild is main\'s question: the window cannot answer it, and No changes nothing', async () => {
  const { createTaskAuthority, rebuildQuestion } = await tasks();
  const asked = { nonce: 'f'.repeat(64), needed: false, items: 3, vectors: 40, time: { measured: false }, cost: 'Search vectors are not kept in the record.' };
  for (const [response, sent] of [[0, ['askRebuild']], [1, ['askRebuild', 'rebuildIndex']]]) {
    const calls = [];
    const runtime = { state: { status: 'ready' }, async browseControl(_operation, body) { calls.push(body); return Response.json(body.verb === 'askRebuild' ? asked : { total: {} }); } };
    let shown;
    const dialog = { showMessageBox: async (_window, options) => { shown = options; return { response }; } };
    await createTaskAuthority({ runtime, vaults: { workPlace: async () => PLACE, vaultName: async () => 'Radio', opened: () => [] }, dialog }).rebuildIndex(VAULT);
    assert.deepEqual(calls.map(call => call.verb), sent);
    assert.equal(JSON.stringify(shown).includes(asked.nonce), false);
    assert.deepEqual([shown.buttons, shown.defaultId, shown.cancelId], [['Keep the index', 'Rebuild'], 0, 0]);
    if (response) assert.equal(calls[1].args.nonce, asked.nonce);
  }
  const words = rebuildQuestion({ ...asked, vaultName: 'Radio' });
  assert.ok(words.message.includes('Radio') && words.detail.includes('healthy') && words.detail.includes('40 search vectors for 3 items'));
  assert.ok(rebuildQuestion({ ...asked, vaultName: 'R', needed: true }).detail.includes('different model'));
  await assert.rejects(createTaskAuthority({ runtime: {}, vaults: {} }).rebuildIndex(VAULT), /not changed/);
  const preload = await fs.readFile(path.join(__dirname, '../archive-preload.cjs'), 'utf8');
  assert.equal(preload.includes('askRebuild'), false, 'the window has no way to the nonce');
});

test('nothing is scheduled in a vault with a rebuild question open, and a tick under way goes first', async () => {
  const { createTaskAuthority } = await tasks();
  const calls = [];
  let finishTick, authority;
  const runtime = { state: { status: 'ready' }, async browseControl(_operation, body) {
    calls.push(body.verb);
    if (calls.length === 1) await new Promise(resolve => { finishTick = resolve; });
    return Response.json(body.verb === 'askRebuild' ? { nonce: 'n', items: 0, vectors: 0, cost: '' } : { started: null });
  } };
  const dialog = { showMessageBox: async () => { await authority.tick(); assert.deepEqual(calls, ['tick', 'askRebuild'], 'no tick while the question is open'); return { response: 0 }; } };
  authority = createTaskAuthority({ runtime, vaults: { workPlace: async () => PLACE, vaultName: async () => 'Radio', opened: () => [VAULT] }, dialog });
  const under = authority.tick();
  await new Promise(resolve => setTimeout(resolve, 5));
  const rebuilding = authority.rebuildIndex(VAULT);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(calls, ['tick'], 'the question waits for the tick');
  finishTick();
  await Promise.all([under, rebuilding]);
  await authority.tick();
  assert.deepEqual(calls, ['tick', 'askRebuild', 'tick']);
});

test('a search names what main can reach, and a vault released while it ran gives nothing', async () => {
  const { createTaskAuthority } = await tasks();
  const OTHER = 'b'.repeat(32);
  let body, released = false;
  const runtime = { state: { status: 'ready' }, async browseControl(operation, sent) {
    assert.equal(operation, 'find');
    body = sent;
    released = true;
    return Response.json({ hits: [{ vault_id: VAULT, text: 'gone' }, { vault_id: OTHER, text: 'kept' }], vaults: [{ vault_id: VAULT, searched: true }, { vault_id: OTHER, searched: true }] });
  } };
  const vaults = { workPlace: async id => (id === 'c'.repeat(32) ? null : { ...PLACE, epoch: 4 }), stillHeld: (id, epoch) => epoch === 4 && !(released && id === VAULT), opened: () => [] };
  const found = await createTaskAuthority({ runtime, vaults }).find([VAULT, OTHER, 'c'.repeat(32)], { query: 'x', method: 'words', path: '/etc' });
  assert.deepEqual(found.hits.map(hit => hit.text), ['kept']);
  assert.deepEqual(found.vaults.map(line => line.searched), [false, true, false]);
  assert.deepEqual(body.vaults.map(vault => vault.vaultId), [VAULT, OTHER]);
  assert.equal(body.path, undefined, 'only a search\'s own fields go on');
  assert.equal(body.method, 'words', 'the method goes on, for the engine to check');
});

test('while a worker prepares the window has its answer, and the question comes up when it knows', async () => {
  const { createTaskAuthority } = await tasks();
  const calls = [];
  let looks = 0;
  const reply = { askRun: { preparing: true, runId: 'run', view: { runId: 'run', state: 'preparing' } },
    askStatus: () => (++looks < 3 ? { preparing: true, runId: 'run', view: {} } : ASKED), grantSend: { runId: 'run', state: 'starting' } };
  const runtime = { state: { status: 'ready' }, async browseControl(_operation, body) {
    calls.push(body.verb);
    const value = reply[body.verb];
    return Response.json(typeof value === 'function' ? value() : value);
  } };
  let question;
  const asked = new Promise(resolve => { question = resolve; });
  const dialog = { showMessageBox: async (_window, options) => { question(options); return { response: 1 }; } };
  const authority = createTaskAuthority({ runtime, vaults: { workPlace: async () => PLACE, opened: () => [], stillHeld: () => true }, dialog, pollMs: 2 });
  assert.deepEqual(await authority.run(VAULT, 'task'), { runId: 'run', state: 'preparing', preparing: true });
  assert.deepEqual(calls, ['askRun']);
  assert.equal((await asked).message, 'Send 450 documents to OpenAI?');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(calls, ['askRun', 'askStatus', 'askStatus', 'askStatus', 'grantSend']);
});

test('a prepared sample page stays in the comparison until the native answer', async () => {
  const { createTaskAuthority } = await tasks();
  const calls = [];
  const reply = {
    askRun: { preparing: true, runId: 'run', view: { runId: 'run', state: 'preparing' } },
    askStatus: ASKED,
    cancelSend: { runId: 'run', state: 'stopped' },
  };
  const runtime = { async browseControl(_operation, { verb }) {
    calls.push(verb);
    assert.ok(Object.hasOwn(reply, verb));
    return Response.json(reply[verb]);
  } };
  let show, answer;
  const shown = new Promise(resolve => { show = resolve; });
  const replyToDialog = new Promise(resolve => { answer = resolve; });
  const dialog = { showMessageBox: async () => { show(); return replyToDialog; } };
  const authority = createTaskAuthority({ runtime, vaults: { workPlace: async () => PLACE, stillHeld: () => true }, dialog, pollMs: 1 });
  let settled = false;
  const page = authority.run(VAULT, 'task', { sampleRunId: 'a'.repeat(32) }).then(result => { settled = true; return result; });
  await shown;
  assert.equal(settled, false);
  answer({ response: 0 });
  assert.deepEqual(await page, { runId: 'run', state: 'stopped', cancelled: true });
  assert.deepEqual(calls, ['askRun', 'askStatus', 'cancelSend']);
});

test('a preparation that ends without a question stops being followed', async () => {
  const { createTaskAuthority } = await tasks();
  const calls = [];
  const runtime = { state: { status: 'ready' }, async browseControl(_operation, body) {
    calls.push(body.verb);
    return Response.json(body.verb === 'askRun' ? { preparing: true, runId: 'run', view: {} } : { ended: true, view: {} });
  } };
  const dialog = { showMessageBox: async () => assert.fail('nothing to ask') };
  await createTaskAuthority({ runtime, vaults: { workPlace: async () => PLACE, opened: () => [], stillHeld: () => true }, dialog, pollMs: 1 }).run(VAULT, 'task');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls, ['askRun', 'askStatus']);
});

test('a question that cannot be put, or is dismissed, sends nothing', async () => {
  const { createTaskAuthority } = await tasks();
  for (const dialog of [null, { showMessageBox: async () => { throw new Error('gone'); } }, { showMessageBox: async () => ({}) }]) {
    const { calls, runtime, vaults } = engine({ asked: ASKED });
    const authority = createTaskAuthority({ runtime, vaults, dialog });
    await authority.run(VAULT, 'task').catch(error => assert.match(error.message, /nothing was sent/));
    assert.deepEqual(calls, ['askRun', 'cancelSend']);
  }
});

test('one question at a time: a page cannot stack them up, and its value is not the answer', async () => {
  const { createTaskAuthority } = await tasks();
  const { calls, runtime, vaults } = engine({ asked: ASKED });
  let answer;
  const dialog = { showMessageBox: () => new Promise(resolve => { answer = resolve; }) };
  const authority = createTaskAuthority({ runtime, vaults, dialog });
  const first = authority.run(VAULT, 'task');
  await new Promise(resolve => setTimeout(resolve, 5));
  await assert.rejects(authority.run(VAULT, 'task', { nonce: 'forged', confirmed: true }), /other run/);
  answer({ response: 0 });
  await first;
  assert.deepEqual(calls, ['askRun', 'cancelSend']);
});

test('the window has no verb that says yes, and no way to a key', async () => {
  const { installTaskIpc } = await tasks();
  const { installModelIpc } = await keys();
  const channels = new Map();
  const ipcMain = { handle: (channel, fn) => channels.set(channel, fn) };
  const seen = [];
  installTaskIpc({ ipcMain, validateMain: event => seen.push(event), authority: { models: (...args) => args } });
  installModelIpc({ ipcMain, validateMain: event => seen.push(event), keys: { add: () => ({ ok: true }), remove: () => ({ ok: true }) }, shelf: () => ({ services: [] }) });
  for (const channel of channels.keys()) assert.doesNotMatch(channel, /askRun|askSample|grant|cancelSend|confirm|nonce|tick|getKey/i, channel);
  assert.ok(channels.has('mediawell:task-models') && channels.has('mediawell:model-shelf') && channels.has('mediawell:model-addKey') && channels.has('mediawell:model-removeKey'));
  assert.throws(() => channels.get('mediawell:task-run')('event', 'a', 'task', 'run-1', 'yes'), /Invalid task request/);   // vault, task, optional run id: a fourth value (a yes) is refused
  assert.throws(() => channels.get('mediawell:model-addKey')('event', 'openai'), /Invalid model request/);
  const preload = await fs.readFile(path.join(__dirname, '../archive-preload.cjs'), 'utf8');
  assert.doesNotMatch(preload, /grantSend|askRun|cancelSend/);
  assert.ok(seen.length >= 2);
});

test('native Read text consent names the pages, data and destination for samples, comparisons, retries and batches', async () => {
  const { createTaskAuthority } = await tasks();
  for (const [caseName, items, instruction, retry, response, origin] of [
    ['sample', 1, true, false, 1, 'https://vision.example.test'],
    ['comparison', 1, false, false, 0, 'http://127.0.0.1:8766'],
    ['retry', 1, false, true, 1, 'https://reader.example.test'],
    ['batch', 3, false, false, 1, 'http://reader.example.test'],
  ]) {
    const destination = origin;
    const asked = { ...ASKED, readText: true, retry, items, leftOut: [],
      subject: { files: 1, pages: items, first: { name: 'Harbour.pdf', page: 2 } },
      sends: [{ company: 'Reading desk', model: 'reader', modelName: 'Harbour reader', items, kinds: ['pdf'], instruction, destination }] };
    const { calls, runtime, vaults } = engine({ asked });
    let shown;
    const dialog = { showMessageBox: async (_window, options) => {
      shown = options;
      return { response };
    } };
    const authority = createTaskAuthority({ runtime, vaults, dialog });
    const sample = caseName === 'sample' || caseName === 'comparison';
    if (sample) await authority.sample(VAULT, 'task', undefined, caseName === 'comparison' ? { compareRunId: 'first' } : undefined);
    else await authority.run(VAULT, 'task');
    assert.deepEqual(calls, [sample ? 'askSample' : 'askRun', response === 1 ? 'grantSend' : 'cancelSend']);
    assert.equal(shown.message, items === 1 ? 'Send page 2 of Harbour.pdf to Reading desk?' : 'Send 3 pages to Reading desk?');
    assert.equal(shown.detail.split('\n')[0],
      `${items === 1 ? 'One picture of this page leaves' : 'Pictures of 3 pages of Harbour.pdf leave'} this Mac for Reading desk (${destination}), to be read by the model Harbour reader.`);
    assert.equal(shown.defaultId, 0);
    assert.equal(shown.cancelId, 0);
    assert.equal(shown.detail.includes('transcription instruction'), instruction);
    assert.equal(shown.detail.includes('may read the page twice'), retry);
    assert.doesNotMatch(shown.detail, /READ-COOP account/);
    assert.equal(shown.detail.includes(items === 1 ? 'The connection is not encrypted: others on the network could see the page.' : 'The connection is not encrypted: others on the network could see the pages.'),
      origin.startsWith('http://'));
    assert.equal(shown.buttons[1], retry ? 'Send again' : items === 1 ? 'Send one page' : 'Send 3 pages');
    assert.equal(JSON.stringify(shown).includes(ASKED.nonce), false);
  }
});

test('each native Transkribus upload confirmation discloses the READ-COOP page charge', async t => {
  const { createTaskAuthority } = await tasks();
  for (const [name, verb, invoke, retry, items] of [
    ['sample', 'askSample', a => a.sample(VAULT, 'task'), false, 1],
    ['comparison', 'askSample', a => a.sample(VAULT, 'task',
      [{ model: { source: 'transkribus', id: 'model' }, instruction: 'Read the page' }], { compareRunId: 'b'.repeat(32) }), false, 1],
    ['batch', 'askRun', a => a.run(VAULT, 'task'), false, 3],
    ['retry', 'askRetry', a => a.retryItems(VAULT, 'task', 'failed-run', ['synthetic.jpg']), false, 1],
    ['Send again', 'askRun', a => a.run(VAULT, 'task', 'waiting-run'), true, 1],
    ['Run on this page', 'askRun', a => a.run(VAULT, 'task', { sampleRunId: 'a'.repeat(32) }), false, 1],
  ]) {
    await t.test(name, async () => {
      const { calls, runtime, vaults } = engine({ asked: { ...ASKED, readText: true, retry, items, leftOut: [],
        sends: [{ company: 'Transkribus · READ-COOP', source: 'transkribus', destination: 'https://api.transkribus.org',
          model: '579509', kinds: ['image'], instruction: false, destinationClasses: ['public'], items }] } });
      const dialog = { async showMessageBox(_window, options) {
        assert.match(options.detail, /on the public internet/);
        assert.match(options.detail, /Transkribus is a paid service\. Each page sent uses credits from your READ-COOP account\./);
        assert.equal(options.detail.includes('may read the page twice'), retry);
        assert.equal(options.buttons[1], retry ? 'Send again' : items === 1 ? 'Send one page' : 'Send 3 pages');
        return { response: 1 };
      } };
      await invoke(createTaskAuthority({ runtime, vaults, dialog }));
      assert.deepEqual(calls, [verb, 'grantSend']);
    });
  }
});

test('native Read text consent discloses OpenRouter routing and the network class', async () => {
  const { sendQuestion } = await tasks();
  const question = { readText: true, items: 1, leftOut: [{ items: 1, reason: 'Already read.' }],
    subject: { files: 1, pages: 1, first: { name: 'Harbour.png', page: null } }, sends: [{
    company: 'OpenRouter', model: 'openai/gpt-4o-mini', items: 1, kinds: ['image'], instruction: true,
    destination: 'https://openrouter.ai', destinationClasses: ['public'], upstreamProvider: null,
  }] };
  const shown = sendQuestion(question);
  assert.equal(shown.message, 'Send Harbour.png to OpenRouter?');
  assert.equal(shown.detail, [
    'One picture of this page leaves this Mac for OpenRouter (https://openrouter.ai), to be read by the model openai/gpt-4o-mini.',
    'The transcription instruction is sent with it.',
    'OpenRouter passes the page on to a provider MultiWell cannot name.',
    'This address is on the public internet.',
    'Nothing else is sent: no file name, no notes, no other page. You are asked again before every send.',
    'Left out: one page. Already read.',
  ].join('\n'));
});

test('a second send of a sampled page says so; a kept sample is named and not sent; buttons stay', async () => {
  const { sendQuestion } = await tasks();
  const again = sendQuestion({ readText: true, items: 1, leftOut: [],
    subject: { files: 1, pages: 1, first: { name: 'Market poster.png', page: null } }, sends: [{
      company: 'Lab server', source: 'polyscriptor', model: 'church-slavonic', modelName: 'Church Slavonic', items: 1, kinds: ['image'],
      instruction: false, destination: 'http://127.0.0.1:8766', destinationClasses: ['loopback'], again: true,
    }] });
  assert.equal(again.message, 'Send Market poster.png to Lab server?');
  assert.equal(again.detail, [
    'One picture of this page leaves this Mac for Lab server (http://127.0.0.1:8766), to be read by the model Church Slavonic.',
    'This page was sent to Lab server previously, for the sample. The run reads it afresh, so it is sent again.',
    'The connection is not encrypted: others on the network could see the page.',
    'This address is on this Mac. MultiWell cannot see what the server does with the page, so it asks as it does for any other server.',
    'Nothing else is sent: no file name, no notes, no other page. You are asked again before every send.',
  ].join('\n'));
  assert.deepEqual([again.buttons, again.defaultId, again.cancelId], [['Cancel', 'Send one page'], 0, 0]);

  const kept = sendQuestion({ readText: true, items: 3, leftOut: [{ reason: 'sample-kept', items: 1, kept: true }],
    subject: { files: 1, pages: 3, first: { name: 'Parish register.pdf', page: 2 } }, sends: [{
      company: 'Transkribus · READ-COOP', source: 'transkribus', model: '579509', modelName: 'Text Titan II', items: 3, kinds: ['pdf'],
      instruction: false, destination: 'https://api.transkribus.org', destinationClasses: ['public'],
    }] });
  assert.equal(kept.message, 'Send 3 pages to Transkribus?');
  assert.equal(kept.detail, [
    'Pictures of 3 pages of Parish register.pdf leave this Mac for READ-COOP (Transkribus), to be read by the model Text Titan II.',
    'This address is on the public internet.',
    'Transkribus is a paid service. Each page sent uses credits from your READ-COOP account.',
    'Nothing else is sent: no file name, no notes, no other page. You are asked again before every send.',
    'Not sent again: one page already read as a sample. Its sample reading goes to Review results.',
  ].join('\n'));
  assert.deepEqual([kept.buttons, kept.defaultId, kept.cancelId], [['Cancel', 'Send 3 pages'], 0, 0]);
  const several = sendQuestion({ readText: true, items: 3, leftOut: [{ reason: 'Already read.', items: 2 }, { reason: 'sample-kept', items: 2, kept: true }],
    subject: { files: 1, pages: 3, first: { name: 'Parish register.pdf', page: 2 } }, sends: [{
      company: 'Transkribus · READ-COOP', source: 'transkribus', model: '579509', items: 3, kinds: ['pdf'], destination: 'https://api.transkribus.org' }] });
  assert.deepEqual(several.detail.split('\n').slice(-2), ['Left out: 2 pages. Already read.',
    'Not sent again: 2 pages already read as samples. Their sample readings go to Review results.']);
});

const { randomUUID } = require('node:crypto');
const { installPolyscriptorIpc, polyscriptorKey } = require('../archive-polyscriptor.cjs');

test('Settings saves a Polyscriptor key for this connection and origin only', async t => {
  const { startSettingsBroker } = await import('../mediawell-settings-broker.mjs');
  const { BrowseRefused, engineJson } = await import('../mediawell-browse.mjs');
  const broker = await startSettingsBroker({}, {});
  t.after(() => broker.close());
  const saved = new Map();
  const keychain = {
    get: async account => saved.get(account) ?? null,
    set: async (account, key) => { saved.set(account, key); return true; },
    remove: async account => saved.delete(account),
  };
  broker.servePolyscriptorKeys(polyscriptorKey(keychain));

  const origin = 'http://127.0.0.1:8766';
  const secret = randomUUID();
  const requestKey = (id, origin, token = broker.token) => fetch(broker.origin + '/polyscriptor-key', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({ id, origin }),
  });
  const routes = [];
  let connection;
  const runtime = { request: async (route, { body }) => {
    routes.push(route);
    if (route.endsWith('/save')) {
      assert.equal(body.key, undefined);
      assert.equal(body.has_key, true);
      assert.equal(Object.hasOwn(body, 'local'), false, 'new connections carry no location flag');
      const reply = await requestKey(body.id, body.origin);
      assert.ok((await reply.json()).key === secret);
      connection = { ...body, models: [] };
      return Response.json(connection);
    }
    if (route.endsWith('/check')) {
      assert.ok(body.key === secret);
      return Response.json({ models: [] });
    }
    if (route.endsWith('/remove')) return Response.json({ connections: [] });
    return Response.json({ connections: connection ? [connection] : [] });
  } };
  let invoke;
  let changed = 0;
  installPolyscriptorIpc({ ipcMain: { handle: (_channel, callback) => { invoke = callback; } }, runtime, keychain, engineJson, BrowseRefused,
    validate: event => assert.equal(event, 'Settings'), changed: () => { changed++; } });
  const draft = { label: 'Reading desk', origin, key: secret };

  await assert.rejects(invoke('other window', 'list'));
  for (const local of [true, false]) {
    await assert.rejects(invoke('Settings', 'check', { ...draft, local }), BrowseRefused);
    await assert.rejects(invoke('Settings', 'save', { ...draft, local }), BrowseRefused);
  }
  const invalidDrafts = [
    [{ origin: origin + '/page' }, "Enter the server's address as http:// or https://, then the host and the port, with nothing after the port. For example: http://127.0.0.1:8766"],
    [{ origin: 'http://192.0.2.1:8766' }, 'An API key is only sent over https://, unless the address is on this Mac. Change the address to https:// or remove the key.'],
    [{ label: ' ' }, 'Give this connection a name of up to 80 characters.'],
    [{ key: 'bad' }, 'This does not look like a Polyscriptor API key. Paste the key again.'],
  ];
  for (const [changes, message] of invalidDrafts) {
    await assert.rejects(invoke('Settings', 'check', { ...draft, ...changes }), { name: 'BrowseRefused', message });
  }
  const setKey = keychain.set;
  keychain.set = async () => false;
  await assert.rejects(invoke('Settings', 'save', draft), {
    name: 'BrowseRefused', message: 'The key could not be saved in the macOS Keychain, so the connection was not saved. Try again.',
  });
  keychain.set = setKey;
  assert.deepEqual(routes, []);
  assert.equal(saved.size, 0);
  await invoke('Settings', 'check', draft);
  assert.equal(saved.size, 0);
  const row = await invoke('Settings', 'save', draft);
  assert.equal(row.key, undefined);
  assert.equal((await requestKey(row.id, origin, 'invalid')).status, 403);
  assert.deepEqual(await (await requestKey(row.id, 'http://127.0.0.1:9999')).json(), { key: null });

  await invoke('Settings', 'remove', { id: row.id });
  assert.equal(saved.size, 0);
  assert.equal(changed, 2);
});

const { createHash } = require('node:crypto');
const credentials = { email: 'reader@example.invalid', password: 'fixture "password" +', modelIds: ['579509'], planConfirmed: true };

test('Settings checks sign-in and model without media; the authenticated broker rotates Keychain refresh material', async t => {
  const { createTranskribus } = await import('../mediawell-transkribus.mjs');
  const { startSettingsBroker } = await import('../mediawell-settings-broker.mjs');
  let item = null, revision = 'fixture-vault-1', calls = [];
  const keychain = {
    async get() { return item; },
    async set(_slot, value) { item = value; return true; },
    async remove() { item = null; },
    async has() { return item !== null; },
  };
  const service = createTranskribus({
    keychain, allowedVault: async vault => vault === 'open' ? revision : null, enabled: true,
    http: async (url, { method, headers, body }) => {
      calls.push(method);
      if (method === 'GET') {
        assert.equal(url, 'https://transkribus.eu/TrpServer/rest/models/text/579509');
        assert.equal(headers.Authorization, 'Bearer synthetic-access-one');
        assert.equal(body, undefined);
        return { status: 200, data: { name: 'Text Titan II', htrId: 579509 } };
      }
      assert.equal(url, 'https://account.readcoop.eu/auth/realms/readcoop/protocol/openid-connect/token');
      assert.equal(headers['Content-Type'], 'application/x-www-form-urlencoded');
      const form = Object.fromEntries(new URLSearchParams(body));
      if (form.grant_type === 'password') {
        assert.deepEqual(form, { client_id: 'processing-api-client', grant_type: 'password',
          username: credentials.email, password: credentials.password });
        return { status: 200, data: { access_token: 'synthetic-access-one', refresh_token: 'synthetic-refresh-one', expires_in: 300 } };
      }
      assert.deepEqual(form, { client_id: 'processing-api-client', grant_type: 'refresh_token', refresh_token: 'synthetic-refresh-one' });
      return { status: 200, data: { access_token: 'synthetic-access-two', refresh_token: 'synthetic-refresh-two', expires_in: 300 } };
    },
  });
  const broker = await startSettingsBroker({}, {});
  t.after(() => broker.close());
  broker.serveTranskribus(service.broker);
  const request = (payload, auth = broker.token) => fetch(broker.origin + '/transkribus', {
    method: 'POST', headers: { Authorization: 'Bearer ' + auth }, body: JSON.stringify(payload),
  });
  await assert.rejects(service.settings('check', { ...credentials, planConfirmed: false }), /Scholar plan/);
  assert.equal(calls.length, 0);
  const checked = await service.settings('check', credentials);
  assert.equal(item, null);
  const { connection } = await service.settings('save', checked.id);
  assert.deepEqual(connection.models, [{ id: '579509', name: 'Text Titan II' }]);
  const saved = () => JSON.parse(Buffer.from(item, 'base64url').toString('utf8'));
  assert.deepEqual(saved(), { ...connection, refresh: 'synthetic-refresh-one' });
  assert.equal((await request({ action: 'catalogue' }, 'other')).status, 403);
  assert.deepEqual(await (await request({ action: 'catalogue' })).json(),
    { connection: { id: connection.id, models: connection.models } });

  const ask = { action: 'access', id: connection.id, vaultId: 'open' };
  assert.deepEqual(await (await request({ ...ask, vaultId: 'locked' })).json(), {});
  assert.deepEqual(await (await request(ask)).json(), { access: 'synthetic-access-one' });
  const stale = { ...ask, rejected: createHash('sha256').update('synthetic-access-one').digest('hex') };
  const pair = await Promise.all([request(stale), request(stale)]);
  for (const reply of pair) assert.deepEqual(await reply.json(), { access: 'synthetic-access-two' });
  assert.deepEqual(calls, ['POST', 'GET', 'POST']);
  assert.deepEqual(saved(), { ...connection, refresh: 'synthetic-refresh-two' });
  revision = null;
  assert.deepEqual(await (await request(ask)).json(), {});
  await service.settings('disconnect');
  assert.equal(item, null);
});

test('live opt-in and model lookup are fail-closed', async () => {
  const { createTranskribus } = await import('../mediawell-transkribus.mjs');
  let calls = 0;
  const keychain = { async get() { return null; }, async set() { assert.fail('Unexpected Keychain write'); } };
  const options = { keychain, allowedVault: async () => null, http: async () => {
    calls++;
    return calls === 1
      ? { status: 200, data: { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 300 } }
      : { status: 404 };
  } };
  const disabled = createTranskribus(options);
  assert.deepEqual(await disabled.settings('list'), { enabled: false, connection: null });
  await assert.rejects(disabled.settings('check', credentials), /access is off/);
  assert.deepEqual(await disabled.broker({ action: 'catalogue' }), { connection: null });
  assert.equal(calls, 0);
  const enabled = createTranskribus({ ...options, enabled: true });
  await assert.rejects(enabled.settings('check', { ...credentials, modelIds: ['579509/page'] }), /model IDs/);
  assert.equal(calls, 0);
  await assert.rejects(enabled.settings('check', credentials), /could not find/);
  assert.equal(calls, 2);
});
