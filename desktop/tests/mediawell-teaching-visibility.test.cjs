'use strict';
// Get started button visibility at its two remaining edges: Hide/Show while an
// interrupted Open still holds its recovery marker, and a lifecycle visibility retry
// racing a later explicit Settings choice. The lifecycle module, Settings adapter and
// SettingsStore are the real ones; the engine is a recorded fake (labelled as such).
// Synthetic fixtures under .build only; no CLI process is launched.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { chmodSync } = require('node:fs');
const path = require('node:path');
const { fixture, fakeEngine, settings, start, snapshot, tree } = require('./fixtures/teaching-fakes.cjs');
const VERSION = '0.2.0';
const load = () => import('../mediawell-teaching.mjs');

// A fresh Open that cannot finish or roll back, through the real module: either the
// switch back refuses before the example engine stops, or the final commit save fails
// (a transient fault of the private records folder, restored afterwards).
async function interruptedOpen(support, how) {
  const { runtime } = fakeEngine(), visibility = settings();
  const folder = path.join(support, 'teaching');
  if (how === 'leave-refused') {
    runtime.importMode = 'reject';
    const realSwitch = runtime.switchProject;
    let switches = 0;
    runtime.switchProject = async project => {
      if (++switches === 2) { runtime.engine = true; throw new Error('The engine could not be stopped.'); }
      return realSwitch(project);
    };
  }
  let recordings = 0;
  if (how === 'commit-save-failed') {
    const request = runtime.request;
    runtime.request = async (route, options) => {
      if (route === '/api/recordings' && ++recordings === 2) chmodSync(folder, 0o500);
      return request(route, options);
    };
  }
  const teaching = await start(support, runtime, visibility);
  await teaching.change({ action: 'tried', chapter: 'research' }, { agent: 'unit-agent' });
  await assert.rejects(teaching.change({ action: 'open' }), how);
  await fs.chmod(folder, 0o700);
  return { teaching, visibility };
}

test('Hide and Show refuse while an interrupted Open keeps its recovery marker; restart then recovers without loss', async () => fixture(async support => {
  const { MESSAGES, NOTICES, teachingDataRoots } = await load();
  const { inferenceChangeProblem } = await import('../mediawell-settings.mjs');
  for (const how of ['leave-refused', 'commit-save-failed']) {
    const where = path.join(support, how); await fs.mkdir(where, { mode: 0o700 });
    const file = path.join(where, 'teaching/state.json'), example = path.join(where, 'teaching/example');
    const { teaching, visibility } = await interruptedOpen(where, how);
    const bytes = await fs.readFile(file), record = JSON.parse(bytes);
    assert.deepEqual({ ...record.pending, id: 'x' }, { action: 'open', id: 'x', kind: 'teaching' }, how + ': the marker persists for recovery');
    assert.equal(record.example, 'absent'); assert.equal(record.rootName, 'example'); assert.equal(record.exampleId, record.pending.id);
    const seedBytes = await snapshot(example), roots = teachingDataRoots(where);
    assert.ok(roots.includes(path.join(example, 'data')), how + ': the guard checks the example root while pending');
    assert.equal(inferenceChangeProblem(where), null, how + ': the Settings guard can read the pending record');
    // Every visibility request refuses, including same-value no-ops and agent requests.
    for (const [action, agent] of [['hide', null], ['show', null], ['hide', 'unit-agent'], ['show', 'unit-agent']]) {
      await assert.rejects(teaching.change({ action }, { agent }), error => error.message === MESSAGES.busy, how + ' ' + action);
    }
    assert.deepEqual(visibility.writes, [], how + ': no Settings write');
    assert.deepEqual(await fs.readFile(file), bytes, how + ': the record is byte-identical');
    assert.deepEqual(await snapshot(example), seedBytes, how + ': seed copies untouched');
    assert.deepEqual(teachingDataRoots(where), roots);
    assert.equal(inferenceChangeProblem(where), null);
    assert.equal((await teaching.state()).hidden, false);
    // Restart: the never-committed copy is rolled back; chapters and events are kept.
    const restarted = await start(where, fakeEngine().runtime, visibility);
    assert.deepEqual(restarted.initialProject, { data: path.join(where, 'data'), importRoot: null });
    const state = await restarted.state();
    assert.equal(state.notice, NOTICES.openInterrupted, how);
    assert.deepEqual([state.example, state.project, state.tried], ['absent', 'library', ['research']]);
    const recovered = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(recovered.events.slice(0, record.events.length), record.events, how + ': lifecycle events retained');
    assert.equal(recovered.events.at(-1).action, 'open-interrupted');
    assert.deepEqual(await tree(path.join(where, 'teaching')), ['state.json'], how + ': no damaged record set aside, no copy left');
    assert.equal((await restarted.change({ action: 'hide' })).hidden, true, how + ': Hide works once recovered');
  }
}));

// Real shared Settings: the app's own store (not watching, so its view is stale), a
// second real SettingsStore writer for the explicit choice, and the settings file.
async function realSettings(support) {
  await fs.chmod(support, 0o700);
  const { openMediaWellSettings, getStartedVisibility, settingsOptions } = await import('../mediawell-settings.mjs');
  const { SettingsStore } = await import('@app-patterns/settings/node');
  const store = await openMediaWellSettings({ support, version: VERSION, watch: false });
  const file = path.join(support, 'preferences/settings.json');
  const explicit = async (...values) => {
    const other = new SettingsStore({ ...settingsOptions(support, VERSION), watch: false, who: { kind: 'agent', name: 'later-agent' } });
    try { await other.ready; for (const value of values) assert.equal((await other.set('getStartedVisible', value)).ok, true); }
    finally { await other.close(); }
  };
  const newest = async () => JSON.parse(await fs.readFile(file, 'utf8')).changes.find(change => change.key === 'getStartedVisible');
  return { store, visibility: getStartedVisibility(store, support, VERSION), getStartedVisibility, file, explicit, newest };
}
// Remove commits while Settings cannot be written: the durable intent is {want:false}.
async function failedRemove(support, real, agent, wrap = v => v) {
  const { NOTICES } = await load();
  const teaching = await start(support, fakeEngine().runtime, wrap(real.visibility));
  await teaching.change({ action: 'open' }, { agent });
  await fs.chmod(path.join(support, 'preferences'), 0o500);
  try {
    const removed = await teaching.change({ action: 'remove' }, { agent });
    assert.equal(removed.hidden, false); assert.equal(removed.notice, NOTICES.visibility);
  } finally { await fs.chmod(path.join(support, 'preferences'), 0o700); }
  assert.equal(JSON.parse(await fs.readFile(path.join(support, 'teaching/state.json'), 'utf8')).visibility.want, false);
  return teaching;
}
// The retry runs in state(); bytes() is the settings file just after the explicit choice.
async function assertLaterChoiceStands(support, real, teaching, bytes, label) {
  const state = await teaching.state(), later = await real.newest();
  assert.deepEqual([later.to, later.who], [true, { kind: 'agent', name: 'later-agent' }], label);
  assert.equal(state.hidden, false, label + ': the later explicit Show stands');
  assert.equal(state.notice, undefined, label + ': the superseded retry is not reported as pending');
  assert.deepEqual(await fs.readFile(real.file), bytes(), label + ': no lifecycle visibility write landed');
  assert.equal(JSON.parse(await fs.readFile(path.join(support, 'teaching/state.json'), 'utf8')).visibility, null, label + ': intent dropped');
  assert.equal(real.visibility.latest(), String(later.id), label + ': the app store adopted the authoritative Settings');
  assert.equal(real.visibility.get(), true);
  assert.equal((await teaching.state()).hidden, false, label + ': a further read does not retry');
  assert.deepEqual(await fs.readFile(real.file), bytes());
}

test('a later explicit choice by a second Settings writer survives a stale lifecycle visibility retry', async () => fixture(async support => {
  for (const agent of [null, 'unit-agent']) {
    const where = path.join(support, agent ?? 'app'); await fs.mkdir(where, { mode: 0o700 });
    const real = await realSettings(where);
    try {
      const teaching = await failedRemove(where, real, agent);
      // Two toggles by another real store; the app's view still shows the old history.
      await real.explicit(false, true);
      const bytes = await fs.readFile(real.file);
      assert.notEqual(real.visibility.latest(), String((await real.newest()).id), 'the app view is stale');
      await assertLaterChoiceStands(where, real, teaching, () => bytes, String(agent));
    } finally { await real.store.close(); }
  }
}));

test('an explicit choice landing between the retry decision and its guarded write still wins', async () => fixture(async support => {
  for (const agent of [null, 'unit-agent']) {
    const where = path.join(support, agent ?? 'app'); await fs.mkdir(where, { mode: 0o700 });
    const real = await realSettings(where);
    let armed = false, bytes = null;
    // The second writer runs as the retry calls Settings, before the store's lock.
    const wrap = visibility => ({ ...visibility, set: async (...args) => {
      if (armed) { armed = false; await real.explicit(false, true); bytes = await fs.readFile(real.file); }
      return visibility.set(...args);
    } });
    try {
      const teaching = await failedRemove(where, real, agent, wrap);
      armed = true;
      await assertLaterChoiceStands(where, real, teaching, () => bytes, 'race ' + agent);
      assert.equal(armed, false, 'the retry reached Settings');
    } finally { await real.store.close(); }
  }
}));

test('guarded retries keep the no-op, the original agent and unrelated queued Settings writes', async () => fixture(async support => {
  const real = await realSettings(support);
  try {
    // An explicit choice equal to the intent: the retry writes nothing and settles.
    let teaching = await failedRemove(support, real, 'unit-agent');
    await real.explicit(false);
    let bytes = await fs.readFile(real.file);
    let state = await teaching.state();
    assert.equal(state.hidden, true); assert.equal(state.notice, undefined);
    assert.deepEqual(await fs.readFile(real.file), bytes, 'same-value retry adds no history');
    // Nothing changed since the failure: the retry lands with the original agent.
    await real.explicit(true);
    teaching = await failedRemove(support, real, 'unit-agent');
    state = await teaching.state();
    assert.equal(state.hidden, true);
    assert.deepEqual((await real.newest()).who, { kind: 'agent', name: 'unit-agent' });
    // An explicit change made before Remove, unseen by the app's stale view, does not
    // turn Remove's own hide into a superseded write.
    await teaching.change({ action: 'open' });
    await real.explicit(false, true);
    assert.notEqual(real.visibility.latest(), String((await real.newest()).id), 'the app view is stale');
    state = await teaching.change({ action: 'remove' });
    assert.equal(state.hidden, true, 'Remove hides the button');
    assert.deepEqual((await real.newest()).who, { kind: 'you' });
    // The guard belongs to its own operation: an unrelated write queued with a
    // superseded or a current guarded write is never judged by it, and vice versa.
    const stale = 'stale-change-id';
    let [guarded, dark] = await Promise.all([real.visibility.set(true, null, stale), real.store.set('dark', true)]);
    assert.equal(guarded.code, 'superseded'); assert.equal(dark.ok, true);
    [dark, guarded] = await Promise.all([real.store.set('dark', false), real.visibility.set(true, null, stale)]);
    assert.equal(dark.ok, true); assert.equal(guarded.code, 'superseded');
    [guarded, dark] = await Promise.all([real.visibility.set(true, 'unit-agent', real.visibility.latest()), real.store.set('dark', true)]);
    assert.equal(guarded.ok, true); assert.equal(dark.ok, true);
    assert.equal(real.visibility.get(), true);
    bytes = await fs.readFile(real.file);
    guarded = await real.visibility.set(true, null, stale);
    assert.equal(guarded.ok, true, 'a same-value write is a no-op, not a superseded refusal');
    assert.deepEqual(await fs.readFile(real.file), bytes);
    // An explicit Hide or Show stays unguarded.
    assert.equal((await real.visibility.set(false, null)).ok, true);
    assert.equal(real.visibility.get(), false);
  } finally { await real.store.close(); }
}));
