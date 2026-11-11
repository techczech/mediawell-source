'use strict';
// Preparing exactly what one vault task needs (mediawell-runtime-setup.mjs vaultTaskBinding). The task is read
// through main's real task authority (mediawell-tasks.mjs) over a synthetic engine answer and a synthetic vault
// store, so the grant checks are the shipped ones. No Python, no package, no model and no network: the
// preparation itself is stubbed at its record boundary, as in mediawell-task-preparation-lifecycle.test.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { buildWheel, manifestOf } = require('./fixtures/runtime-wheels.cjs');

const VAULT = 'a'.repeat(32), OTHER = 'b'.repeat(32), TASK = '0123456789abcdef', JOB = 'c'.repeat(32);
const EMBED = { source: 'multiwell', id: 'embedding' };

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mw-vault-prep-'));
  let setup;
  t.after(async () => { await setup?.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const resources = path.join(dir, 'resources'), support = path.join(dir, 'support');
  await fs.mkdir(path.join(resources, 'runtime'), { recursive: true });
  await fs.writeFile(path.join(resources, 'runtime/manifest-runtime.json'), JSON.stringify({ python_version: '3.12.12', python_build: '20251014', python_archive_sha256: 'd'.repeat(64) }));
  const base = await buildWheel(dir, { name: 'mw-fixture-base', module: 'mw_fixture_base' });
  const search = await buildWheel(dir, { name: 'mw-fixture-search', module: 'mw_fixture_search' });
  const manifest = manifestOf({ base: [base], local_search: [search] });

  // The engine's task store for one vault, and what it was asked.
  const tasks = new Map([[TASK, { id: TASK, name: 'Make searchable', version: 1, model: { ...EMBED } }]]);
  const asked = [];
  // The vault store's grants: workPlace gives the place and its epoch; stillHeld is the shipped rule's shape.
  const grants = new Map([[VAULT, 1]]);
  let afterReply = () => {};
  const vaults = {
    workPlace: async id => grants.has(id) ? { epoch: grants.get(id), recordRoot: '/synthetic', folders: [] } : null,
    stillHeld: (id, epoch) => grants.get(id) === epoch,
  };
  const { createTaskAuthority } = await import('../mediawell-tasks.mjs');
  const engine = {
    state: { status: 'ready' },
    browseControl: async (route, body) => {
      asked.push({ route, verb: body.verb, args: body.args, vaultId: body.vaultId });
      const task = tasks.get(body.args.taskId);
      afterReply();
      if (route !== 'task' || body.verb !== 'get' || !task) return new Response(JSON.stringify({ detail: 'This task no longer exists.' }), { status: 404 });
      return new Response(JSON.stringify({ ...task, label: `${task.id}.${task.version}`, instruction: 'synthetic', output: { kind: 'embedding' }, scope: { type: 'vault' } }), { status: 200 });
    },
  };
  const authority = createTaskAuthority({ runtime: engine, vaults });
  // One-shot hooks inside the slow steps after the task was read: measuring, creating and saving the stage, its
  // verification and the activation intent. Each runs once, the way a task edit lands while setup awaits.
  const hooks = {};
  const hook = async name => { const fn = hooks[name]; if (fn) { delete hooks[name]; await fn(); } };

  const { RuntimeEnvironments } = require('../mediawell-runtime-environments.cjs');
  const environments = new RuntimeEnvironments({ resources, support, spawnProcess: () => { throw new Error('No Python or package process in this fixture.'); } });
  const runtime = Object.assign(new EventEmitter(), { state: { status: 'ready' }, epoch: 0, token: 'synthetic-vault-one', resources, environments, selection: { kind: 'bundled-base', groups: ['base'] },
    environmentState: () => ({ kind: 'bundled-base', groups: ['base'], identity: 'base-fixture' }), request: async () => { throw new Error('No catalogue task in this fixture.'); } });
  const { createRuntimeSetup } = await import('../mediawell-runtime-setup.mjs');
  setup = await createRuntimeSetup({ runtime, support, teaching: { guard: work => work(), exclusive: work => work() },
    catalogue: { manifest, models: { embedding: { repo: 'fixture/embedding', revision: 'e'.repeat(40), files: ['model.safetensors'], licence: 'CC0-1.0' } } },
    settings: () => ({ inference_mode: 'local' }), vaultTasks: authority,
    measure: { computer: async () => ({ os: 'darwin', architecture: 'arm64', osVersion: '26.5', pythonAbi: 'cp312', backends: ['cpu', 'mlx'], memoryBytes: 17179869184, memoryPressure: 'normal', libraryAvailable: true }), destination: async () => { await hook('measure'); return { destinationRootId: 'fixture', writable: true, freeBytes: 1e12 }; } } });

  // The preparation at its record boundary: what begin creates, and how many runs were launched.
  const records = new Map();
  let runs = 0, activations = 0;
  const { environmentIdentity } = require('../mediawell-runtime-environments.cjs');
  setup.preparation.create = async args => { await hook('create'); const record = { id: JOB, format: 'x', identity: environmentIdentity(args), state: 'queued', phase: '', groups: args.groups, artifacts: args.artifacts.map(a => ({ ...a })), verified: {} }; records.set(record.id, record); return record; };
  setup.preparation.save = async () => { await hook('save'); };
  setup.preparation.load = async id => { if (!records.has(id)) throw new Error('unknown'); return records.get(id); };
  setup.preparation.list = async () => [];
  // A side effect while the task differs from the one recorded (or is gone) is a stale one.
  let stale = 0;
  const current = id => { const task = tasks.get(TASK), recorded = records.get(id)?.vaultTask; return !!task && !!recorded && task.version === recorded.version; };
  setup.preparation.run = async id => { runs++; if (!current(id)) stale++; };
  environments.staged = async id => { await hook('staged'); return { id, kind: 'staged', identity: records.get(id).identity }; };
  environments.readRecord = async () => null;
  environments.writeRecord = async () => { await hook('intent'); };
  runtime.activateEnvironment = async target => { activations++; if (!current(target.id)) stale++; };

  const call = request => setup.respond(request);
  const inspect = (ref = { vaultId: VAULT, taskId: TASK }) => call({ operation: 'inspect', vaultTask: ref });
  const begin = (plan, acknowledge = plan.acknowledge) => call({ operation: 'begin', plan: plan.plan, review: plan.review, acknowledge });
  return { setup, runtime, tasks, grants, asked, records, call, inspect, begin, hooks, runs: () => runs, activations: () => activations, stale: () => stale, afterReply: fn => { afterReply = fn; }, support };
}

test('a vault task is read by main, its roles come from its model, and its identity is part of the review', async t => {
  const f = await fixture(t);
  const plan = await f.inspect();
  assert.deepEqual(plan.vaultTask, { vaultId: VAULT, taskId: TASK, version: 1, label: `${TASK}.1`, roles: ['embedding'] });
  assert.deepEqual(plan.groups, ['base', 'local_search']);
  assert.equal(plan.canBegin, true);
  assert.ok(plan.acknowledge.includes('prepare-for-task'), 'consent to prepare for this task is asked for');
  assert.equal(plan.packages.downloadBytes, plan.packages.components.reduce((n, c) => n + c.bytes, 0), 'exact package bytes come from the plan');
  assert.ok(!JSON.stringify(plan).includes(f.support) && !('runtimeBinding' in plan.vaultTask), 'no path and no engine capability reaches the renderer');
  assert.deepEqual(f.asked, [{ route: 'task', verb: 'get', args: { taskId: TASK }, vaultId: VAULT }], 'the task is read through the vault task verb, under the vault grant');
  // Generation follows the model too; a model MultiWell does not prepare is refused.
  f.tasks.set(TASK, { ...f.tasks.get(TASK), model: { source: 'multiwell', id: 'generation' } });
  assert.deepEqual((await f.inspect()).vaultTask.roles, ['generation']);
  f.tasks.set(TASK, { ...f.tasks.get(TASK), model: { source: 'lmstudio', id: 'qwen-vl-7b' } });
  assert.equal((await f.inspect()).refused.code, 'taskRoles');
});

test('an unknown vault or task is refused, and a malformed reference never reaches the engine', async t => {
  const f = await fixture(t);
  assert.equal((await f.inspect({ vaultId: OTHER, taskId: TASK })).refused.code, 'vaultTask', 'a vault without a grant');
  assert.equal((await f.inspect({ vaultId: VAULT, taskId: 'fedcba9876543210' })).refused.code, 'vaultTask', 'a task the vault does not hold');
  const before = f.asked.length;
  for (const vaultTask of [{ vaultId: '../x', taskId: TASK }, { vaultId: VAULT, taskId: '../task' }, { vaultId: VAULT }, { vaultId: VAULT, taskId: TASK, label: 'x' }, [VAULT, TASK], 'x'])
    await assert.rejects(f.call({ operation: 'inspect', vaultTask }), TypeError, JSON.stringify(vaultTask));
  assert.equal(f.asked.length, before);
  assert.equal(f.records.size, 0);
});

test('the renderer cannot supply roles for a vault task', async t => {
  const f = await fixture(t);
  await assert.rejects(f.call({ operation: 'inspect', vaultTask: { vaultId: VAULT, taskId: TASK }, roles: ['generation'] }), TypeError);
  await assert.rejects(f.call({ operation: 'inspect', vaultTask: { vaultId: VAULT, taskId: TASK }, roles: ['embedding'] }), TypeError, 'not even the right ones');
  await assert.rejects(f.call({ operation: 'inspect', vaultTask: { vaultId: VAULT, taskId: TASK }, taskOperationId: 'f'.repeat(32) }), TypeError);
  await assert.rejects(f.call({ operation: 'inspect', vaultTask: { vaultId: VAULT, taskId: TASK, roles: ['generation'] } }), TypeError);
  await assert.rejects(f.call({ operation: 'inspect' }), TypeError, 'neither roles nor a task');
  assert.equal(f.asked.length, 0);
  // The roles come only from the task the engine holds.
  assert.deepEqual((await f.inspect()).vaultTask.roles, ['embedding']);
});

test('nothing begins without the acknowledgement, consent to prepare for this task included', async t => {
  const f = await fixture(t);
  const plan = await f.inspect();
  assert.equal((await f.begin(plan, [])).refused.code, 'acknowledge');
  assert.equal((await f.begin(plan, plan.acknowledge.filter(code => code !== 'prepare-for-task'))).refused.code, 'acknowledge');
  assert.equal((await f.begin(plan, plan.acknowledge.filter(code => code === 'prepare-for-task'))).refused.code, 'acknowledge');
  assert.equal(f.records.size, 0); assert.equal(f.runs(), 0);
  const progress = await f.begin(plan);
  assert.equal(progress.job, JOB);
  assert.deepEqual(progress.vaultTask, { vaultId: VAULT, taskId: TASK, version: 1, label: `${TASK}.1`, roles: ['embedding'] });
  assert.equal(f.records.get(JOB).vaultTask.version, 1);
  assert.equal(f.runs(), 1);
});

test('a new task version invalidates the review before begin, resume and activation', async t => {
  const f = await fixture(t);
  const plan = await f.inspect();
  f.tasks.get(TASK).version = 2;
  const refused = await f.begin(plan);
  assert.equal(refused.refused.code, 'planChanged');
  assert.equal(refused.refused.plan.vaultTask.version, 2, 'the fresh plan is of the new version');
  assert.notEqual(refused.refused.plan.review, plan.review);
  assert.equal(f.records.size, 0); assert.equal(f.runs(), 0);
  // Reviewed again, it begins; a later version stops resume and activation.
  await f.begin(refused.refused.plan);
  assert.equal(f.runs(), 1);
  f.tasks.get(TASK).version = 3;
  f.records.get(JOB).state = 'paused';
  assert.equal((await f.call({ operation: 'resume', job: JOB })).refused.code, 'taskChanged');
  assert.equal(f.runs(), 1);
  f.records.get(JOB).state = 'verified';
  assert.equal((await f.call({ operation: 'activate', job: JOB })).refused.code, 'taskChanged');
  assert.equal(f.activations(), 0);
  // The same version again: activation goes ahead.
  f.tasks.get(TASK).version = 2;
  assert.equal(f.records.get(JOB).state, 'verified');
  await f.call({ operation: 'activate', job: JOB });
  assert.equal(f.activations(), 1);
});

test('a revoked vault grant is refused at review, at begin, while the task is read, and before activation', async t => {
  const f = await fixture(t);
  const plan = await f.inspect();
  f.grants.delete(VAULT);
  assert.equal((await f.begin(plan)).refused.code, 'vaultTask');
  assert.equal((await f.inspect()).refused.code, 'vaultTask');
  // The vault is opened again (a new grant): the earlier review still names the same task, so it may begin.
  f.grants.set(VAULT, 2);
  const again = await f.inspect();
  // Released while the engine answered: main's own check after the reply refuses it.
  f.afterReply(() => { f.grants.set(VAULT, 3); });
  assert.equal((await f.begin(again)).refused.code, 'vaultTask');
  f.afterReply(() => {});
  assert.equal(f.records.size, 0); assert.equal(f.runs(), 0);
  const fresh = await f.inspect();
  await f.begin(fresh);
  f.records.get(JOB).state = 'verified';
  f.grants.delete(VAULT);
  assert.equal((await f.call({ operation: 'activate', job: JOB })).refused.code, 'vaultTask');
  f.records.get(JOB).state = 'paused';
  assert.equal((await f.call({ operation: 'resume', job: JOB })).refused.code, 'vaultTask');
  assert.equal(f.activations(), 0); assert.equal(f.runs(), 1);
});

test('the window names only a vault and a task, and main\'s task read is not a window verb', async () => {
  const preload = await fs.readFile(path.join(__dirname, '../archive-preload.cjs'), 'utf8');
  assert.match(preload, /inspectVaultTask: \(vaultId, taskId\) => ipcRenderer\.invoke\('mediawell:runtime-setup', \{ operation: 'inspect', vaultTask: \{ vaultId, taskId \} \}\)/);
  const { installTaskIpc } = await import('../mediawell-tasks.mjs');
  const channels = installTaskIpc({ ipcMain: { handle() {} }, validateMain() {}, authority: {} });
  assert.ok(channels.length > 0 && !channels.some(channel => /prepar/i.test(channel)));
});

// A task edit goes through the engine's own task route, which does not wait for runtime setup. Whatever slow step it
// lands in after the task was read, the last read before the side effect sees it, and nothing launches or switches.
const edit = f => () => { const task = f.tasks.get(TASK); f.tasks.set(TASK, { ...task, version: task.version + 1, model: { source: 'multiwell', id: 'generation' } }); };
const remove = f => () => { f.tasks.delete(TASK); };
for (const [step, change, code] of [['measure', edit, 'taskChanged'], ['create', edit, 'taskChanged'], ['save', edit, 'taskChanged'], ['save', remove, 'vaultTask']])
  test(`begin: a task ${change === edit ? 'edited' : 'deleted'} during ${step} launches nothing`, async t => {
    const f = await fixture(t);
    const plan = await f.inspect();
    f.hooks[step] = change(f);
    assert.equal((await f.begin(plan)).refused?.code, code);
    assert.equal(f.runs(), 0);
    if (f.records.has(JOB)) assert.equal(f.records.get(JOB).state, 'paused', 'a created stage is kept, paused');
  });

test('resume: a task edited while the queued state is saved launches nothing', async t => {
  const f = await fixture(t);
  await f.begin(await f.inspect());
  f.records.get(JOB).state = 'paused';
  f.hooks.save = edit(f);
  assert.equal((await f.call({ operation: 'resume', job: JOB })).refused?.code, 'taskChanged');
  assert.equal(f.runs(), 1);
  assert.equal(f.records.get(JOB).state, 'paused');
});

for (const [step, change, code] of [['staged', edit, 'taskChanged'], ['intent', edit, 'taskChanged'], ['intent', remove, 'vaultTask']])
  test(`activate: a task ${change === edit ? 'edited' : 'deleted'} during ${step === 'staged' ? 'verification of the prepared runtime' : 'the activation intent write'} switches nothing`, async t => {
    const f = await fixture(t);
    await f.begin(await f.inspect());
    f.records.get(JOB).state = 'verified';
    f.hooks[step] = change(f);
    assert.equal((await f.call({ operation: 'activate', job: JOB })).refused?.code, code);
    assert.equal(f.activations(), 0);
  });

// The fence compares and acts in one continuation. An edit queued from the comparison itself (the recorded binding is
// serialised there) lands in the very next microtask: it must find the side effect already done with the reviewed
// task, never the side effect still to come with the changed one.
const atComparison = (f, binding) => Object.defineProperty(binding, 'toJSON', { enumerable: false, configurable: true, value() {
  delete binding.toJSON; queueMicrotask(edit(f)); return { ...binding };
} });
test('begin: an edit queued at the fence\'s comparison never meets a stale launch', async t => {
  const f = await fixture(t);
  const plan = await f.inspect();
  // The stage is saved once with the binding begin will fence on; arm it then.
  f.hooks.save = () => { atComparison(f, f.records.get(JOB).vaultTask); };
  await f.begin(plan);
  assert.equal(f.stale(), 0);
});
test('resume: an edit queued at the fence\'s comparison never meets a stale launch', async t => {
  const f = await fixture(t);
  await f.begin(await f.inspect());
  f.records.get(JOB).state = 'paused';
  // The first comparison is resume's early check; the second is the fence right before launch.
  f.hooks.save = () => { atComparison(f, f.records.get(JOB).vaultTask); };
  await f.call({ operation: 'resume', job: JOB });
  assert.equal(f.stale(), 0);
});
test('activate: an edit queued at the fence\'s comparison never meets a stale switch', async t => {
  const f = await fixture(t);
  await f.begin(await f.inspect());
  f.records.get(JOB).state = 'verified';
  f.hooks.intent = () => { atComparison(f, f.records.get(JOB).vaultTask); };
  await f.call({ operation: 'activate', job: JOB });
  assert.equal(f.stale(), 0);
});
