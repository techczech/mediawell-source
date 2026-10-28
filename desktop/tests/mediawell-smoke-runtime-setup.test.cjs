'use strict';
// The hidden packaged check of processing setup (archive-smoke.cjs, mediawell-smoke-
// runtime-setup.cjs): its expectations match what the shipped preload exposes, its parity
// and wait rules fail on the defects they exist to catch, and the offline control is real.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const smoke = require('../archive-smoke.cjs');
const setup = require('../mediawell-smoke-runtime-setup.cjs');
const tool = require('../tools/smoke-archive-desktop.cjs');

// What archive-preload.cjs exposes, captured through a stand-in for the electron module.
function exposed() {
  let captured;
  const load = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'electron') return { contextBridge: { exposeInMainWorld: (_name, api) => { captured = api; } }, ipcRenderer: { invoke() {}, on() {}, removeListener() {} } };
    return load.call(this, request, ...rest);
  };
  const file = path.join(__dirname, '../archive-preload.cjs');
  delete require.cache[file];
  try { require(file); } finally { Module._load = load; delete require.cache[file]; }
  return captured;
}

test('the smoke bridge expectations are exactly what the preload exposes', () => {
  const api = exposed();
  assert.deepEqual(Object.keys(api).sort(), smoke.BRIDGE, 'a bridge name was added or removed without the hidden check');
  assert.deepEqual(Object.keys(api.runtimeSetup).sort(), smoke.SETUP_BRIDGE);
  assert.ok(smoke.BRIDGE.includes('runtimeSetup'), 'the earlier exact list omitted the processing setup bridge');
});

test('every hidden mode the app accepts has a launcher entry, and only two fetch from the network', () => {
  for (const mode of ['bootstrap', 'engine', 'recovery', 'journeys', 'restart', 'migration', 'migrated-engine', 'models', 'runtime-setup', 'runtime-setup-restart']) assert.ok(smoke.MODES.includes(mode), mode);
  assert.deepEqual(tool.NETWORK_MODES, ['runtime-setup', 'models']);
  assert.equal(tool.offline('runtime-setup'), false);
  for (const mode of ['bootstrap', 'engine', 'recovery', 'journeys', 'restart', 'migration', 'migrated-engine', 'runtime-setup-restart', 'refusal', 'support-refusal']) assert.equal(tool.offline(mode), true, mode);
  assert.ok(tool.RUNTIME_MODES.includes('runtime-setup') && tool.RUNTIME_MODES.includes('runtime-setup-restart'));
});

test('the offline profile denies outside addresses and DNS and allows loopback', () => {
  const probe = `import socket\nserver = socket.socket(); server.bind(("127.0.0.1", 0)); server.listen(1)\nsocket.create_connection(server.getsockname(), timeout=3).close()\ntry:\n    socket.create_connection(("93.184.216.34", 443), timeout=3)\nexcept OSError:\n    print("denied")\nelse:\n    raise SystemExit("reachable")\n`;
  const out = execFileSync('/usr/bin/sandbox-exec', ['-p', smoke.NETWORK_PROFILE, '/usr/bin/python3', '-c', probe], { encoding: 'utf8', timeout: 30_000 });
  assert.match(out, /denied/);
});

const plan = (over = {}) => ({
  plan: 'a'.repeat(32), review: 'b'.repeat(64), state: 'planned', canBegin: true, nothingToPrepare: false, alreadyActive: false, groups: ['base', 'local_search'],
  active: { kind: 'bundled-base', groups: ['base'] }, roles: { embedding: {} }, acknowledge: ['memory-unqualified'],
  packages: { count: 52, downloadBytes: 10, reusedBytes: 0, installedBytes: { exact: null } }, totals: { networkBytes: 10 }, models: { embedding: { state: 'absent' } }, reasons: [{ severity: 'warning', code: 'memory-unqualified' }], ...over,
});

test('plan parity: handles differ by design, every decision fact must match', () => {
  setup.assertPlanParity(plan(), plan({ plan: 'c'.repeat(32) }), 'same');
  assert.throws(() => setup.assertPlanParity(plan(), plan({ review: 'd'.repeat(64) }), 'review'), /different plan facts/);
  assert.throws(() => setup.assertPlanParity(plan(), plan({ canBegin: false }), 'begin'), /different plan facts/);
  assert.throws(() => setup.assertPlanParity(plan(), plan({ acknowledge: [] }), 'ack'), /different plan facts/);
  assert.throws(() => setup.assertPlanParity(plan(), plan({ packages: { count: 51, downloadBytes: 10, reusedBytes: 0, installedBytes: { exact: null } } }), 'count'), /different plan facts/);
  assert.throws(() => setup.assertPlanParity(plan({ plan: '../x' }), plan(), 'handle'), /opaque/);
});

const job = (state, verified = 0) => ({ job: 'j1', state, groups: ['base'], packages: { verified, total: 3 } });
const view = (jobs, over = {}) => ({ active: { kind: 'bundled-base', groups: ['base'] }, running: null, pendingActivation: false, jobs, ...over });

test('state parity ignores timestamps but not progress, jobs or the active runtime', () => {
  setup.assertStateParity(view([job('paused', 1)]), view([{ ...job('paused', 1), updatedAt: 'x' }]), 'same');
  assert.throws(() => setup.assertStateParity(view([job('paused', 1)]), view([job('paused', 2)]), 'progress'), /different setup states/);
  assert.throws(() => setup.assertStateParity(view([]), view([job('queued')]), 'jobs'), /different setup states/);
  assert.throws(() => setup.assertStateParity(view([]), view([], { active: { kind: 'staged', groups: ['base'] } }), 'active'), /different setup states/);
});

test('waiting for a state fails at once on a preparation that can no longer reach it', () => {
  assert.equal(setup.judge(job('downloading'), 'verified'), false);
  assert.equal(setup.judge(job('verified'), 'verified'), true);
  for (const state of ['failed', 'interrupted', 'cancelled', 'retained']) assert.throws(() => setup.judge({ ...job(state), code: 'x' }, 'verified'), new RegExp(state));
});
