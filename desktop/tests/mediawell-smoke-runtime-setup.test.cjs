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
  assert.deepEqual(Object.keys(api.browse).sort(), smoke.BROWSE_BRIDGE);
  assert.ok(smoke.BRIDGE.includes('runtimeSetup'), 'the earlier exact list omitted the processing setup bridge');
});

test('every hidden mode the app accepts has a launcher entry, and only two fetch from the network', () => {
  for (const mode of ['bootstrap', 'engine', 'recovery', 'journeys', 'restart', 'migration', 'migrated-engine', 'models', 'runtime-setup', 'runtime-setup-restart']) assert.ok(smoke.MODES.includes(mode), mode);
  assert.deepEqual(tool.NETWORK_MODES, ['runtime-setup', 'models']);
  assert.equal(tool.offline('runtime-setup'), false);
  for (const mode of ['bootstrap', 'engine', 'recovery', 'journeys', 'restart', 'migration', 'migrated-engine', 'runtime-setup-restart', 'refusal', 'support-refusal']) assert.equal(tool.offline(mode), true, mode);
  assert.ok(tool.RUNTIME_MODES.includes('runtime-setup') && tool.RUNTIME_MODES.includes('runtime-setup-restart'));
});

function offlineControl(execFileOverride) {
  const fs = require('node:fs'), vm = require('node:vm');
  const file = path.join(__dirname, '../archive-smoke.cjs'), module = { exports: {} };
  const realRequire = Module.createRequire(file);
  const requireFixture = name => name === 'node:child_process' && execFileOverride
    ? { ...realRequire(name), execFile: execFileOverride } : realRequire(name);
  vm.runInNewContext(fs.readFileSync(file, 'utf8') + '\nmodule.exports.control = denyNetwork;', { module, require: requireFixture, setTimeout });
  return module.exports.control;
}
const bundledPython = path.join(__dirname, '../resources/runtime/python/bin/python3');

test('the offline control proves EPERM for IP and resolver transport and retains DNS error evidence', async () => {
  const result = await offlineControl()({ python: bundledPython });
  assert.equal(result.offline, true);
  assert.equal(result.control.baseline.loopback, 'connected');
  assert.equal(result.control.baseline.dnsTransport.reachable, true);
  assert.equal(result.control.policy.loopback, 'connected');
  assert.equal(result.control.policy.ip.errno, 1);
  assert.equal(result.control.policy.dnsTransport.errno, 1);
  assert.equal(result.control.policy.dnsResolution.failed, true);
  assert.equal(typeof result.control.policy.dnsResolution.error.errno, 'number');
  assert.equal(result.control.policy.dnsResolution.error.type, 'gaierror');
});

test('ordinary IP and DNS failures cannot qualify as policy denial', async t => {
  const realExec = require('node:child_process').execFile;
  const cases = [
    ['connection refused', 'raise ConnectionRefusedError(errno.ECONNREFUSED, "fixture refusal")', null],
    ['network unreachable', 'raise OSError(errno.ENETUNREACH, "fixture unreachable")', null],
    ['timeout', 'raise TimeoutError(errno.ETIMEDOUT, "fixture timeout")', null],
    ['ordinary DNS error with reachable resolver transport', null, 'return None'],
    ['ordinary DNS error with refused resolver transport', null, 'raise ConnectionRefusedError(errno.ECONNREFUSED, "fixture resolver refusal")'],
    ['missing resolver transport', null, 'raise FileNotFoundError(errno.ENOENT, "fixture missing resolver")'],
  ];
  for (const [name, ip, resolver] of cases) await t.test(name, async () => {
    const control = offlineControl((executable, args, options, callback) => {
      const injected = [...args], at = injected.indexOf('-c') + 1;
      if (injected.at(-1) !== 'baseline') {
        const prefix = `import socket, errno
_original_connection = socket.create_connection
_original_connect = socket.socket.connect
_original_dns = socket.getaddrinfo
def connection(address, *args, **kwargs):
    if address[0] == '93.184.216.34':
        ${ip || 'return _original_connection(address, *args, **kwargs)'}
    return _original_connection(address, *args, **kwargs)
def connect(self, address):
    if address == '/private/var/run/mDNSResponder':
        ${resolver || 'return _original_connect(self, address)'}
    return _original_connect(self, address)
def dns(*args, **kwargs):
    if args[0] == 'example.com': raise socket.gaierror(socket.EAI_NONAME, 'fixture ordinary DNS failure')
    return _original_dns(*args, **kwargs)
socket.create_connection = connection
socket.socket.connect = connect
socket.getaddrinfo = dns
`;
        injected[at] = prefix + injected[at];
      }
      return realExec(executable, injected, options, callback);
    });
    await assert.rejects(control({ python: bundledPython }), ip
      ? /outside IP was not denied by policy/
      : /resolver transport was not denied by policy/);
  });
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

test('the offline control preserves every bundled Python fixture byte and creates no bytecode', { timeout: 60_000 }, async () => {
  const fs = require('node:fs/promises');
  const { createHash } = require('node:crypto');
  const vm = require('node:vm');
  const root = path.resolve(__dirname, '../..');
  const dir = await fs.mkdtemp(path.join(root, '.build/smoke-python-preservation-'));
  const source = path.join(root, 'desktop/resources/runtime/python');
  async function entries(folder, relative = '', removeCaches = false) {
    const result = {};
    for (const entry of await fs.readdir(path.join(folder, relative), { withFileTypes: true })) {
      const name = path.join(relative, entry.name), file = path.join(folder, name);
      if (removeCaches && (entry.name === '__pycache__' || entry.name.endsWith('.pyc'))) { await fs.rm(file, { recursive: true }); continue; }
      if (entry.isDirectory()) Object.assign(result, await entries(folder, name, removeCaches));
      else result[name] = entry.isSymbolicLink() ? await fs.readlink(file) : createHash('sha256').update(await fs.readFile(file)).digest('hex');
    }
    return result;
  }
  try {
    const pythonRoot = path.join(dir, 'python');
    execFileSync('/bin/cp', ['-c', '-R', source, pythonRoot]);
    await entries(pythonRoot, '', true);
    const before = await entries(pythonRoot);
    const module = { exports: {} };
    vm.runInNewContext(await fs.readFile(path.join(__dirname, '../archive-smoke.cjs'), 'utf8') + '\nmodule.exports.control = denyNetwork;', { module, require, setTimeout });
    const result = await module.exports.control({ python: path.join(pythonRoot, 'bin/python3') });
    assert.equal(result.offline, true);
    const after = await entries(pythonRoot);
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(name => before[name] !== after[name]);
    assert.deepEqual(changed, [], 'the probe must not add pyc files inside the package');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('packaged smoke fails closed on seal changes and verifies after a failed journey too', async () => {
  const fs = require('node:fs/promises'), vm = require('node:vm');
  const file = path.join(__dirname, '../tools/smoke-archive-desktop.cjs');
  async function run(failAt, workFails = false) {
    const order = [];
    const realRequire = Module.createRequire(file);
    const requireFixture = name => name === 'node:child_process' ? { execFileSync: () => { order.push('verify'); if (order.filter(x => x === 'verify').length === failAt) throw new Error('Synthetic broken seal'); } } : realRequire(name);
    const module = { exports: {} };
    vm.runInNewContext(await fs.readFile(file, 'utf8') + '\nmodule.exports.protectedRun = withBundleSeal;', { module, require: requireFixture, __dirname: path.dirname(file), process, setTimeout });
    let error;
    try { await module.exports.protectedRun({ packaged: true, resources: '/fixture/MediaWell.app/Contents/Resources' }, async () => { order.push('work'); if (workFails) throw new Error('Synthetic journey failed'); return 'ok'; }); } catch (e) { error = e.message; }
    return { order, error };
  }
  assert.deepEqual(await run(0), { order: ['verify', 'work', 'verify'], error: undefined });
  assert.deepEqual(await run(1), { order: ['verify'], error: 'Synthetic broken seal' });
  assert.deepEqual(await run(2), { order: ['verify', 'work', 'verify'], error: 'Synthetic broken seal' });
  assert.deepEqual(await run(0, true), { order: ['verify', 'work', 'verify'], error: 'Synthetic journey failed' });
});
