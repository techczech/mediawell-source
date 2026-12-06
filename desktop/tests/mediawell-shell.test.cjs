'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const shell = () => import('../../shared/mediawell-shell.mjs');
async function fixture(fn) {
  await fs.mkdir(path.join(root, '.build'), { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, '.build/shell-test-'));
  try { return await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

test('one registry resolves effective dispatch, menu and sheet, preserving text keys', async () => {
  const { registry, menus } = await shell();
  const { dispatchKey, buildMenuTemplate, validateMenuCoverage } = await import('@app-patterns/commands');
  assert.deepEqual(validateMenuCoverage(registry, menus), []);
  const bindings = registry.bindingsOf({ refresh: '⌘⌥R' });
  const key = (code, extra = {}) => ({ code, metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, ...extra });
  const ctx = { inField: true, onControl: false, overlay: false };
  assert.equal(dispatchKey(registry, key('Slash'), bindings, ctx), 'cheat');
  assert.equal(dispatchKey(registry, key('Comma'), bindings, ctx), 'settings');
  assert.equal(dispatchKey(registry, key('KeyR', { altKey: true }), bindings, ctx), 'refresh');
  for (const e of [key('ArrowLeft'), key('ArrowRight', { shiftKey: true }), key('KeyC'), key('ArrowUp', { ctrlKey: true })]) assert.equal(dispatchKey(registry, e, bindings, ctx), null);
  const rows = registry.cheatSheet(bindings).flatMap(g => g.entries);
  assert.equal(rows.find(r => r.id === 'refresh').chord, '⌘⌥R');
  const invoked = [];
  const items = buildMenuTemplate({ appName: 'MultiWell', registry, menus, bindings, run: id => invoked.push(id), ctx: { ready: true, selected: true, available: registry.defs.map(d => d.id) } }).flatMap(m => m.submenu || []);
  const item = items.find(m => m.label === registry.byId('refresh').label);
  assert.equal(item.accelerator, 'Cmd+Alt+R'); item.click(); assert.deepEqual(invoked, ['refresh']);
  assert.equal(new Set(Object.values(bindings).filter(Boolean)).size, Object.values(bindings).filter(Boolean).length);
  for (const d of registry.defs) assert.equal(d.hidden, undefined);
});

test('estate holders move or unbind while defaults remain reserved and prohibited chords are refused', async () => {
  const { registry, menus } = await shell();
  const { buildMenuTemplate, defineRegistry } = await import('@app-patterns/commands');
  const holders = ['palette', 'library', 'context', 'inspector', 'find', 'search', 'settings', 'cheat', 'rebind-command'];
  for (const id of holders) {
    assert.equal(registry.checkRebind(registry.bindingsOf({}), id, '⌘⌥9').kind, 'ok', id);
    assert.equal(registry.checkRebind(registry.bindingsOf({}), id, '').kind, 'ok', id + ' unbind');
    const original = registry.bindingsOf({})[id];
    const moved = registry.bindingsOf({ [id]: '⌘⌥9' });
    assert.equal(moved[id], '⌘⌥9');
    assert.equal(registry.checkRebind(moved, 'refresh', original).kind, 'reserved', id + ' reserved');
    assert.equal(registry.checkRebind(moved, id, original).kind, 'ok', id + ' return');
  }
  for (const chord of ['⌃⌥⇧⌘R', '⌃↑', '⌃←']) {
    assert(!['ok', 'same'].includes(registry.checkRebind(registry.bindingsOf({}), 'refresh', chord).kind), chord);
    const resolution = registry.resolveBindings({ refresh: chord });
    assert(resolution.rejected.some(item => item.commandId === 'refresh'));
  }
  assert.equal(registry.checkRebind(registry.bindingsOf({}), 'refresh', '⌃⌘↑').kind, 'ok');
  const legacy = registry.resolveBindings({ settings: '⌘⌥9', refresh: '⌘⌥R' });
  assert.deepEqual(legacy.rejected, []);
  assert.equal(legacy.bindings.settings, '⌘⌥9');
  const template = buildMenuTemplate({ appName:'MultiWell', registry, menus, bindings:legacy.bindings, run() {}, ctx:{available:registry.defs.map(d=>d.id)} });
  assert.deepEqual(template.map(m=>m.label || m.role), ['MultiWell','Edit','View','Search','Sources','Models','Window','Help']);
  const fixed = defineRegistry([{id:'locked',label:'Locked custom action',key:'⌘⌥L',fixed:true}], { rebindableEstateDefaults:true });
  assert.equal(fixed.checkRebind(fixed.bindingsOf({}), 'locked', '⌘⌥9').kind, 'fixed');
});

test('legacy preferences migrate once, retain original history, and CLI shares live settings', async () => fixture(async dir => {
  const { openMediaWellSettings } = await import('../mediawell-settings.mjs');
  const { ArchivePreferences } = require('../archive-preferences.cjs');
  const old = new ArchivePreferences(dir);
  const legacy = { prefs: { dark: true, dimensions: 256, includeFrames: false, bindings: { refresh: 'Meta+Alt+r', settings: 'Meta+Alt+s', help: 'Meta+Alt+h', palette: 'Meta+Alt+p' } }, history: [{ key: 'dark', before: false, after: true, at: '2026-10-22T20:00:00.000Z' }] };
  await old.save(legacy);
  const store = await openMediaWellSettings({ support: dir, version: 'test', watch: false });
  try {
    assert.equal(store.view().settings.dark, true);
    assert.equal(store.view().keys.refresh, '⌘⌥R');
    assert.equal(store.view().keys.settings, '⌘⌥S');
    assert.equal(store.view().keys.cheat, '⌘⌥H');
    assert.equal(store.view().keys.palette, '⌘⌥P');
    assert.deepEqual(await old.load(), legacy);
    const result = spawnSync(process.execPath, ['desktop/mediawell-cli.mjs', 'settings', 'set', 'dimensions', '512', '--json', '--agent', 'test-agent'], { cwd: root, env: { ...process.env, MEDIAWELL_SUPPORT: dir }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    await store.reload();
    assert.equal(store.view().settings.dimensions, 512);
    assert.deepEqual(store.view().changes[0].who, { kind: 'agent', name: 'test-agent' });
    const again = await openMediaWellSettings({ support: dir, version: 'test', watch: false });
    try { assert.equal(again.view().settings.dimensions, 512); } finally { await again.close(); }
  } finally { await store.close(); }
}));

test('settings export/import/reset log changes and never import destinations or consent', async () => fixture(async dir => {
  const { openMediaWellSettings } = await import('../mediawell-settings.mjs');
  const store = await openMediaWellSettings({ support: dir, version: 'test', watch: false });
  try {
    assert.equal((await store.set('dark', true)).ok, true);
    const file = store.exportFile({ hostName: 'synthetic' });
    file.settings.dark = false; file.settings.remote_url = 'https://worker.example'; file.settings.remote_consent = true;
    const preview = store.previewImport(file);
    assert(preview.skipped.some(s => s.key === 'remote_url'));
    assert(preview.skipped.some(s => s.key === 'remote_consent'));
    const result = await store.applyImport(preview, { file: 'synthetic.json' });
    assert.equal(result.ok, true); assert.equal(store.view().settings.dark, undefined);
    assert.equal((await store.undoBatch(result.batch)).ok, true); assert.equal(store.view().settings.dark, true);
    assert.equal((await store.reset('dark')).ok, true); assert.equal(store.view().settings.dark, undefined);
    assert.equal((await store.set('remote_token', 'synthetic-secret')).ok, false);
    assert(!JSON.stringify(store.exportFile({ hostName: 'synthetic' })).includes('synthetic-secret'));
  } finally { await store.close(); }
}));

test('credential migration encrypts before purging and projects only status to renderers', async () => fixture(async dir => {
  const { migrateEngineCredentials, privateSlots } = await import('../mediawell-credentials.mjs');
  const { SafeStorageSlots } = await import('@app-patterns/settings-electron');
  const cipher = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text).map(b => b ^ 91), decryptString: bytes => Buffer.from(bytes).map(b => b ^ 91).toString() };
  const options = { dir: path.join(dir, 'keys'), root: dir, slots: [{ id: 'remote_token', label: 'Worker credential' }], cipher };
  const slots = new SafeStorageSlots(options);
  await fs.mkdir(path.join(dir, 'data'));
  const filename = path.join(dir, 'data/private-desktop-config.json');
  await fs.writeFile(filename, JSON.stringify({ inference_mode: 'remote', remote_url: 'https://synthetic.example', remote_consent: true, remote_token: 'synthetic-secret' }));
  const { recordCredentialMigration } = await import('../mediawell-settings.mjs');
  await migrateEngineCredentials(dir, slots, () => recordCredentialMigration(dir, 'test'), () => new SafeStorageSlots(options));
  assert.equal(JSON.parse(await slots.get('remote_token')).token, 'synthetic-secret');
  assert(!((await fs.readFile(filename, 'utf8')).includes('synthetic-secret')));
  assert(!((await fs.readFile(path.join(dir, 'keys/remote_token.key'))).includes(Buffer.from('synthetic-secret'))));
  const projection = await privateSlots(slots).list();
  assert.deepEqual(projection.map(s => Object.keys(s).sort()), [['id', 'label', 'status']]);
  await fs.writeFile(filename, JSON.stringify({ remote_token: 'kept-on-failure' }));
  const unavailable = new SafeStorageSlots({ ...options, dir: path.join(dir, 'unavailable-keys'), cipher: { isEncryptionAvailable: () => false } });
  await assert.rejects(migrateEngineCredentials(dir, unavailable, () => recordCredentialMigration(dir, 'test'), () => new SafeStorageSlots({ ...options, dir: path.join(dir, 'unavailable-keys') })), /Secure storage is unavailable/);
  assert((await fs.readFile(filename, 'utf8')).includes('kept-on-failure'));
}));

test('engine settings broker authenticates separately and withholds credentials for a changed endpoint', async () => fixture(async dir => {
  const { startSettingsBroker } = await import('../mediawell-settings-broker.mjs');
  const { openMediaWellSettings } = await import('../mediawell-settings.mjs');
  const store = await openMediaWellSettings({ support: dir, version: 'test', watch: false });
  const slots = { get: async () => JSON.stringify({ url: 'https://worker.example', token: 'synthetic-secret' }) };
  const broker = await startSettingsBroker(store, slots);
  try {
    assert.equal((await fetch(broker.origin + '/settings')).status, 403);
    const headers = { Authorization: 'Bearer ' + broker.token };
    const initial = await (await fetch(broker.origin + '/settings', { headers })).json();
    assert.equal(initial.remote_token, '');
    await store.set('remote_url', 'https://worker.example');
    const matching = await (await fetch(broker.origin + '/settings', { headers })).json();
    assert.equal(matching.remote_token, 'synthetic-secret');
    const { promisify } = require('node:util');
    const { execFile } = require('node:child_process');
    const python = await promisify(execFile)(path.join(root, '.venv/bin/python'), ['-c', "from rag_worker.desktop_config import config,public_settings; import json; assert config()['remote_token']=='synthetic-secret'; assert 'synthetic-secret' not in json.dumps(public_settings())"], {
      cwd: root, env: { PATH: process.env.PATH, PYTHONPATH: root, SESSION_SEARCH_DESKTOP: '1', SESSION_SEARCH_DATA: path.join(dir, 'data'), SESSION_SEARCH_SETTINGS_ORIGIN: broker.origin, SESSION_SEARCH_SETTINGS_TOKEN: broker.token },
    });
    assert.equal(python.stdout, '');
    await store.set('remote_url', 'https://changed.example');
    const changed = await (await fetch(broker.origin + '/settings', { headers })).json();
    assert.equal(changed.remote_token, '');
    assert.equal((await fetch(broker.origin + '/anything', { headers })).status, 403);
  } finally { await broker.close(); await store.close(); }
}));

test('active processing refuses inference changes through the shared CLI/store rule', async () => fixture(async dir => {
  const { openMediaWellSettings } = await import('../mediawell-settings.mjs');
  const store = await openMediaWellSettings({ support: dir, version: 'test', watch: false });
  try {
    await fs.mkdir(path.join(dir, 'data'));
    await fs.writeFile(path.join(dir, 'data/desktop-job.json'), JSON.stringify({ state: 'processing' }));
    assert.equal((await store.set('remote_url', 'https://worker.example')).ok, false);
    assert.equal((await store.set('dark', true)).ok, true);
    await fs.writeFile(path.join(dir, 'data/desktop-job.json'), JSON.stringify({ state: 'paused' }));
    assert.equal((await store.set('remote_url', 'https://worker.example')).ok, true);
  } finally { await store.close(); }
}));

test('registry availability disables content operations and unavailable model actions', async () => {
  const { makeCommandContext, registry } = await shell();
  const context = makeCommandContext({ available: registry.defs.map(d => d.id), selected: false, query: '', busy: false, desktop: { state: { models: [{ id: 'embedding', status: 'ready' }], job: { state: 'idle' }, pending_recordings: 0 }, pending: '', readiness: false, licences: {}, hasRetry: false } });
  const rows = registry.paletteList(context);
  for (const id of ['run', 'ask', 'play', 'desktop-download-embedding', 'desktop-cancel-embedding', 'desktop-process-start', 'desktop-retry']) assert(rows.find(row => row.def.id === id).reason, id);
});

test('unsupported legacy bindings remain in the original file and get a migration repair entry', async () => fixture(async dir => {
  const { openMediaWellSettings } = await import('../mediawell-settings.mjs');
  const { ArchivePreferences } = require('../archive-preferences.cjs');
  const old = new ArchivePreferences(dir);
  const snapshot = { prefs: { dark: false, dimensions: 768, includeFrames: true, bindings: { copy: 'Alt+🎬' } }, history: [] };
  await old.save(snapshot);
  const store = await openMediaWellSettings({ support: dir, version: 'test', watch: false });
  try {
    assert.deepEqual(await old.load(), snapshot);
    assert.equal(store.view().keys.copy, undefined);
    assert(store.view().changes.some(entry => entry.commandId === 'copy' && entry.note === 'INVALID_SAVED_VALUE'));
  } finally { await store.close(); }
}));

test('credential migration keeps plaintext until encrypted storage and migration history both succeed', async () => fixture(async dir => {
  const { migrateEngineCredentials } = await import('../mediawell-credentials.mjs');
  const { recordCredentialMigration, openMediaWellSettings } = await import('../mediawell-settings.mjs');
  await fs.mkdir(path.join(dir, 'data'));
  const filename = path.join(dir, 'data/private-desktop-config.json');
  await fs.writeFile(filename, JSON.stringify({ remote_url: 'https://worker.example', remote_token: 'synthetic-secret' }));
  const { SafeStorageSlots } = await import('@app-patterns/settings-electron');
  const cipher = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text).map(b => b ^ 91), decryptString: bytes => Buffer.from(bytes).map(b => b ^ 91).toString() };
  const options = { dir: path.join(dir, 'keys'), root: dir, slots: [{ id: 'remote_token', label: 'Worker credential' }], cipher };
  const slots = new SafeStorageSlots(options);
  const freshSlots = () => new SafeStorageSlots(options);
  await assert.rejects(migrateEngineCredentials(dir, slots, async () => { throw new Error('Synthetic history failure'); }, freshSlots), /Synthetic history failure/);
  assert((await fs.readFile(filename, 'utf8')).includes('synthetic-secret'));
  const first = await openMediaWellSettings({ support: dir, version: 'test', watch: false }); await first.close();
  await migrateEngineCredentials(dir, slots, () => recordCredentialMigration(dir, 'test'), freshSlots);
  const store = await openMediaWellSettings({ support: dir, version: 'test', watch: false });
  try {
    const entry = store.view().changes.find(change => change.key === 'remote_token');
    assert.deepEqual(entry.who, { kind: 'app-update', version: 'test' });
    assert.equal(entry.to, 'connected');
    assert(!JSON.stringify(store.view()).includes('synthetic-secret'));
    assert(!(await fs.readFile(filename, 'utf8')).includes('synthetic-secret'));
  } finally { await store.close(); }
}));


test('credential migration preserves both sources when an existing slot differs', async () => fixture(async dir => {
  const { migrateEngineCredentials } = await import('../mediawell-credentials.mjs');
  const { SafeStorageSlots } = await import('@app-patterns/settings-electron');
  const cipher = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text).map(b => b ^ 91), decryptString: bytes => Buffer.from(bytes).map(b => b ^ 91).toString() };
  const options = { dir: path.join(dir, 'keys'), root: dir, slots: [{ id: 'remote_token', label: 'Worker credential' }], cipher };
  const slots = new SafeStorageSlots(options);
  const original = JSON.stringify({ url: 'https://first.example', token: 'synthetic-first' });
  assert.equal(slots.set('remote_token', original).ok, true);
  const ciphertext = await fs.readFile(path.join(dir, 'keys/remote_token.key'));
  await fs.mkdir(path.join(dir, 'data'));
  const filename = path.join(dir, 'data/private-desktop-config.json');
  for (const source of [
    { remote_url: 'https://first.example', remote_token: 'synthetic-second' },
    { remote_url: 'https://second.example', remote_token: 'synthetic-first' },
  ]) {
    const legacy = JSON.stringify(source);
    await fs.writeFile(filename, legacy);
    let history = 0;
    await assert.rejects(migrateEngineCredentials(dir, slots, async () => { history++; }, () => new SafeStorageSlots(options)));
    assert.equal(await fs.readFile(filename, 'utf8'), legacy);
    assert.deepEqual(await fs.readFile(path.join(dir, 'keys/remote_token.key')), ciphertext);
    assert.equal(history, 0);
    assert.equal(new SafeStorageSlots(options).get('remote_token'), original);
  }
}));

test('credential migration reads persisted ciphertext despite the writer plaintext cache', async () => fixture(async dir => {
  const { migrateEngineCredentials } = await import('../mediawell-credentials.mjs');
  const { SafeStorageSlots } = await import('@app-patterns/settings-electron');
  let decryptions = 0;
  const cipher = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text).map(b => b ^ 91), decryptString: () => { decryptions++; throw new Error('Synthetic decryption failure'); } };
  const options = { dir: path.join(dir, 'keys'), root: dir, slots: [{ id: 'remote_token', label: 'Worker credential' }], cipher };
  const slots = new SafeStorageSlots(options);
  await fs.mkdir(path.join(dir, 'data'));
  const filename = path.join(dir, 'data/private-desktop-config.json');
  const legacy = JSON.stringify({ remote_url: 'https://worker.example', remote_token: 'synthetic-legacy' });
  await fs.writeFile(filename, legacy);
  let history = 0;
  let refusal;
  await assert.rejects(migrateEngineCredentials(dir, slots, async () => { history++; }, () => new SafeStorageSlots(options)), error => {
    refusal = error;
    return true;
  });
  assert(decryptions > 0, 'Migration must decrypt the persisted bytes');
  assert.equal(history, 0);
  assert.equal((await fs.readFile(filename, 'utf8')) === legacy, true, 'Original settings must survive verification failure');
  assert.equal(JSON.parse(slots.get('remote_token')).token === 'synthetic-legacy', true, 'Writer cache alone is insufficient');
  assert.equal(new SafeStorageSlots(options).get('remote_token') === null, true);
  assert.equal(refusal.message === 'The encrypted worker credential could not be verified. Original settings were preserved.', true,
    'A decryption failure must report failed credential verification');
  assert.deepEqual((await fs.readdir(path.join(dir, 'data'))), ['private-desktop-config.json']);
}));


test('worker endpoint identity survives spelling changes across slots, Settings and the broker', async () => fixture(async dir => {
  const { privateSlots } = await import('../mediawell-credentials.mjs');
  const { openMediaWellSettings } = await import('../mediawell-settings.mjs');
  const { startSettingsBroker } = await import('../mediawell-settings-broker.mjs');
  const { values, workerAddress } = await shell();
  let saved;
  const slots = { get: async () => saved, set: async (_id, value) => { saved = value; return { ok: true }; } };
  const store = await openMediaWellSettings({ support: dir, version: 'test', watch: false });
  const broker = await startSettingsBroker(store, slots);
  try {
    assert.equal((await store.set('remote_url', 'HTTPS://WORKER.example:443/')).ok, true);
    assert.equal((await privateSlots(slots, () => {}, () => values(store.view()).remote_url).set('remote_token', 'synthetic-secret')).ok, true);
    assert.equal(JSON.parse(saved).url, 'https://worker.example');
    assert.equal((await store.set('remote_consent', true)).ok, true);
    assert.equal((await store.set('inference_mode', 'remote')).ok, true);
    assert.equal((await store.set('remote_url', 'https://worker.example')).ok, true, 'Equivalent spelling needs no new consent');
    assert.equal((await store.set('remote_url', 'https://different.example')).ok, false, 'Different endpoint needs fresh consent');
    saved = JSON.stringify({ url: 'HTTPS://WORKER.example:443/', token: 'synthetic-secret' });
    const headers = { Authorization: 'Bearer ' + broker.token };
    const value = await (await fetch(broker.origin + '/settings', { headers })).json();
    assert.equal(value.remote_url, 'https://worker.example');
    assert.equal(value.remote_token, 'synthetic-secret');
    assert.equal(values(store.view()).remote_url, 'https://worker.example');
    await store.set('inference_mode', 'local'); await store.set('remote_consent', false);
    await store.set('remote_url', 'https://different.example');
    const changed = await (await fetch(broker.origin + '/settings', { headers })).json();
    assert.equal(changed.remote_token, ''); assert.equal(changed.remote_consent, false);
    for (const invalid of ['https://user:contact@example.invalid', 'https://worker.example/path', 'https://worker.example?redirect=elsewhere', 'file:///tmp/worker']) assert(workerAddress(invalid));
  } finally { await broker.close(); await store.close(); }
}));


test('JavaScript and Python agree on worker address identity without contacting a worker', async () => {
  const { normaliseWorkerAddress } = await shell();
  const cases = [
    ['https://worker.example/', 'https://worker.example'],
    ['HTTPS://WORKER.example:443/', 'https://worker.example'],
    ['http://LOCALHOST:80/', 'http://localhost'],
    ['http://127.0.0.1:8876/', 'http://127.0.0.1:8876'],
    ['http://[0:0:0:0:0:0:0:1]:80/', 'http://[::1]'],
    ['https://worker.example:8443/', 'https://worker.example:8443'],
    ['https://faß.example/', 'https://xn--fa-hia.example'],
    ['https://xn--fa-hia.example:443/', 'https://xn--fa-hia.example'],
    ['https://fass.example/', 'https://fass.example'],
    ['', ''],
  ];
  for (const [input, expected] of cases) assert.equal(normaliseWorkerAddress(input), expected);
  const result = spawnSync(path.join(root, '.venv/bin/python'), ['-c', 'import json,sys; from rag_worker.desktop_config import normalise_worker_address; print(json.dumps([normalise_worker_address(value) for value in json.load(sys.stdin)]))'], {
    cwd: root, input: JSON.stringify(cases.map(([input]) => input)), encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), cases.map(([, expected]) => expected));
});


test('all desktop and shared JavaScript modules parse, including the archive smoke entry', async () => {
  const { checkShellSyntax } = require('../tools/test-mediawell-shell.cjs');
  const checked = await checkShellSyntax(root);
  assert(checked.includes('desktop/archive-smoke.cjs'));
  assert(checked.includes('desktop/archive-main.cjs'));
  assert(checked.includes('desktop/tests/mediawell-shell.electron.cjs'));
  assert(checked.includes('shared/mediawell-shell.mjs'));
});

test('shell syntax gate rejects duplicate declarations in discovered modules', async () => fixture(async dir => {
  const { checkShellSyntax } = require('../tools/test-mediawell-shell.cjs');
  await fs.mkdir(path.join(dir, 'desktop/nested'), { recursive: true });
  await fs.mkdir(path.join(dir, 'shared'));
  await fs.writeFile(path.join(dir, 'desktop/nested/new-smoke.cjs'), 'const recoveredSettings = 1; const recoveredSettings = 2;');
  await assert.rejects(checkShellSyntax(dir), /new-smoke.cjs.*Identifier.*already been declared/s);
}));

test('role settings use the shared CLI/store and bind Ollama authority to server and model', async () => fixture(async dir => {
  const { openMediaWellSettings } = await import('../mediawell-settings.mjs');
  const { values } = await import('../../shared/mediawell-shell.mjs');
  const { privateSlots } = await import('../mediawell-credentials.mjs');
  const { startSettingsBroker } = await import('../mediawell-settings-broker.mjs');
  const store = await openMediaWellSettings({ support: dir, version: 'test', watch: false });
  const saved = new Map();
  const slots = { get: async id => saved.get(id), set: async (id, value) => { saved.set(id, value); return { ok: true }; }, list: async () => [...saved.keys()].map(id => ({ id, label: id, status: 'connected', lastFour: 'NOPE' })), remove: async id => { saved.delete(id); return { ok: true }; } };
  const keys = privateSlots(slots, () => {}, id => id === 'ollama_token' ? { url: values(store.view()).ollama_url, model: values(store.view()).ollama_model, digest: values(store.view()).ollama_digest } : values(store.view()).remote_url);
  const broker = await startSettingsBroker(store, slots);
  try {
    for (const [key, value] of Object.entries({ transcription_route: 'local', embedding_route: 'worker', generation_route: 'ollama', remote_url: 'http://127.0.0.1:8876', ollama_url: 'https://faß.example:443/', ollama_model: 'synthetic:latest', ollama_digest: 'a'.repeat(64) })) assert.equal((await store.set(key, value)).ok, true, key);
    assert.equal((await keys.set('ollama_token', 'synthetic-ollama-secret')).ok, true);
    await store.set('generation_consent', true);
    assert.equal((await store.set('ollama_model', 'other:latest')).ok, false);
    const read = async () => (await fetch(broker.origin + '/settings', { headers: { Authorization: 'Bearer ' + broker.token } })).json();
    assert.equal((await read()).ollama_token, 'synthetic-ollama-secret');
    assert(!JSON.stringify(store.view()).includes('synthetic-ollama-secret'));
    assert(!JSON.stringify(await keys.list()).includes('NOPE'));
    await store.set('generation_consent', false);
    await store.set('ollama_model', 'other:latest');
    assert.equal((await read()).ollama_token, '');
    const result = spawnSync(process.execPath, ['desktop/mediawell-cli.mjs', 'settings', 'set', 'transcription_route', 'worker', '--json', '--agent', 'synthetic'], { cwd: root, env: { ...process.env, MEDIAWELL_SUPPORT: dir }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    await store.reload(); assert.equal(values(store.view()).transcription_route, 'worker');
    assert(store.view().changes.some(row => row.key === 'transcription_route'));
  } finally { await broker.close(); await store.close(); }
}));

test('role changes cannot reuse inherited transfer consent and unrelated servers keep their own authority', async () => fixture(async dir => {
  const { openMediaWellSettings } = await import('../mediawell-settings.mjs');
  const store = await openMediaWellSettings({ support: dir, version: 'test', watch: false });
  try {
    await store.set('remote_url','https://worker.example'); await store.set('remote_consent',true); await store.set('inference_mode','remote');
    await store.set('generation_route','local');
    assert.equal((await store.set('generation_route','inherit')).ok,false,'Old shared consent authorised a newly selected role');
    await store.set('inference_mode','local');
    await store.set('generation_route','ollama'); await store.set('ollama_url','http://127.0.0.1:11434'); await store.set('ollama_model','synthetic:latest'); await store.set('ollama_digest','a'.repeat(64)); await store.set('generation_consent',true);
    await store.set('remote_consent',false);
    assert.equal((await store.set('remote_url','https://other-worker.example')).ok,true,'Unrelated worker blocked consented Ollama generation');
    await fs.mkdir(path.join(dir,'data'),{recursive:true}); await fs.writeFile(path.join(dir,'data/desktop-job.json'),JSON.stringify({state:'processing'}));
    assert.equal((await store.set('embedding_route','worker')).ok,false);
  } finally { await store.close(); }
}));

test('the Settings window shows the redesigned sections and keeps every stored key', async () => {
  const { schema, windowSchema, inferenceKeys } = await shell();
  // Nothing a person has set loses its key; only the Get started button value is left out of the window.
  assert.deepEqual(schema.settings.map(d => d.key).filter(k => !windowSchema.def(k)), ['getStartedVisible', 'transkribus_account']);
  assert.equal(schema.def('getStartedVisible').default, true);
  assert.deepEqual(windowSchema.sections.filter(s => !s.shared).map(s => s.label), ['Models', 'Another computer']);
  assert.equal(windowSchema.def('dark').section, 'general');
  // Remote use stays off until set up and agreed.
  assert.equal(schema.def('inference_mode').default, 'local');
  assert.equal(schema.def('remote_consent').default, false);
  // "Choose inference on this Mac" resets one section: every inference key must be in it.
  assert.deepEqual(inferenceKeys.filter(k => schema.def(k).section !== 'inference'), []);
});

// Execute the bootstrap input and cleanup paths with the real shared chord resolver.
test('bootstrap ignores keys without a command chord while Settings still opens', async () => {
  const { registry } = await shell();
  const { chordFromEvent } = await import('@app-patterns/commands');
  const source = await fs.readFile(path.join(root, 'desktop/mediawell-shell.mjs'), 'utf8');
  const start = source.indexOf("  mainWindow.webContents.on('before-input-event'");
  const end = source.indexOf('\n}\n', start);
  assert.ok(start >= 0 && end > start);

  let callback;
  let opened = 0, prevented = 0, stopped = 0;
  let url = 'file:///bootstrap.html';
  const support = path.join(root, '.build', 'bootstrap-fixture');
  const store = { view: () => ({ keys: {} }), close: async () => {} };
  const refreshCalls = [];
  const refreshExternalSettings = (settingsStore, filename) => {
    refreshCalls.push({ store: settingsStore, filename });
    return async () => { stopped++; };
  };
  const bindings = {
    mainWindow: { webContents: { getURL: () => url, on: (_name, fn) => { callback = fn; } } },
    registry, store, path, support, refreshExternalSettings,
    host: { openSettingsWindow: () => { opened++; }, settingsWindow: () => null, dispose: () => {} },
    nativeChord: input => chordFromEvent({
      code: input.code, metaKey: input.meta, ctrlKey: input.control, altKey: input.alt, shiftKey: input.shift,
    }),
    broker: { close: async () => {} },
    tasks: { stopSchedule: () => {} },
    runtime: { removeListener: () => {} },
    sweepKeptCopies: () => {},
    ipcMain: { removeListener: () => {} },
    handles: [],
    settingsKey: () => {},
    slots: undefined, snapshot: undefined, sendCommand: undefined, teaching: undefined,
    leased: undefined, runtimeSetup: undefined, vaults: undefined, contentAccess: undefined, contentBroker: undefined,
  };
  const bootstrap = new Function(...Object.keys(bindings), source.slice(start, end));
  const installed = bootstrap(...Object.values(bindings));
  assert.equal(refreshCalls.length, 1);
  assert.equal(refreshCalls[0].store, store);
  assert.equal(refreshCalls[0].filename, path.join(support, 'preferences', 'settings.json'));
  assert.equal(stopped, 0);

  const event = { preventDefault: () => { prevented++; } };
  for (const code of ['KeyA', 'ShiftLeft', 'ControlLeft', 'Escape']) {
    assert.doesNotThrow(() => callback(event, { type: 'keyDown', code }));
  }
  assert.equal(opened, 0);
  assert.equal(prevented, 0);
  callback(event, { type: 'keyDown', code: 'Comma', meta: true });
  assert.equal(opened, 1);
  assert.equal(prevented, 1);
  url = 'http://127.0.0.1:9000';
  callback(event, { type: 'keyDown', code: 'Comma', meta: true });
  assert.equal(opened, 1);

  await installed.close();
  assert.equal(stopped, 1);
  assert.equal(refreshCalls.length, 1);
});

test('credential migration preserves newer engine settings saved during its history write', async () => fixture(async dir => {
  const { migrateEngineCredentials } = await import('../mediawell-credentials.mjs');
  const { recordCredentialMigration } = await import('../mediawell-settings.mjs');
  const { SafeStorageSlots } = await import('@app-patterns/settings-electron');
  const data = path.join(dir, 'data');
  const filename = path.join(data, 'private-desktop-config.json');
  await fs.mkdir(data);
  const earlier = { inference_mode: 'remote', remote_url: 'https://worker.invalid', remote_token: 'generated', remote_consent: false };
  const later = JSON.stringify({ ...earlier, remote_consent: true }, null, 2);
  await fs.writeFile(filename, JSON.stringify(earlier), { mode: 0o600 });
  const cipher = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text).map(b => b ^ 91), decryptString: bytes => Buffer.from(bytes).map(b => b ^ 91).toString() };
  const options = { dir: path.join(dir, 'keys'), root: dir, slots: [{ id: 'remote_token', label: 'Worker credential' }], cipher };
  const fresh = () => new SafeStorageSlots(options);
  const slots = fresh();
  const credentialFile = path.join(dir, 'keys/remote_token.key');
  const writeNewer = async () => fs.writeFile(filename, later, { mode: 0o600 });
  let refusal;
  await assert.rejects(migrateEngineCredentials(dir, slots, writeNewer, fresh), error => {
    refusal = error;
    return true;
  });
  assert.equal((await fs.readFile(filename, 'utf8')) === later, true, 'The newer settings bytes must survive refusal');
  const stored = JSON.parse(fresh().get('remote_token'));
  assert.equal(stored?.url === earlier.remote_url && stored?.token === earlier.remote_token, true, 'Keep the verified credential for retry');
  assert.equal(refusal.message === 'Credential migration paused because your settings changed. MultiWell kept your current settings.', true,
    'The refusal must say that migration paused and kept the current settings');

  const verifiedCredential = await fs.readFile(credentialFile);
  assert.equal((await fs.stat(filename)).mode & 0o777, 0o600);
  assert.equal(await migrateEngineCredentials(dir, fresh(), () => recordCredentialMigration(dir, 'test'), fresh), true);
  const cleaned = JSON.stringify({ inference_mode: 'remote', remote_url: earlier.remote_url, remote_consent: true });
  assert.equal((await fs.readFile(filename, 'utf8')) === cleaned, true, 'Retry must retain the newer consent and purge the legacy field');
  assert.equal((await fs.stat(filename)).mode & 0o777, 0o600);
  assert.equal((await fs.readFile(credentialFile)).equals(verifiedCredential), true, 'Retry must reuse the verified credential');
}));

test('credential migration names an unreadable reread and a changed library location', async () => fixture(async dir => {
  const { migrateEngineCredentials } = await import('../mediawell-credentials.mjs');
  const { libraryStateFile, vaultIndexFolder, LIBRARY_FORMAT } = require('../mediawell-support.cjs');
  const filename = path.join(dir, 'data', 'private-desktop-config.json');
  const legacy = JSON.stringify({ remote_url: 'https://worker.invalid', remote_token: 'generated' });
  await fs.mkdir(path.dirname(filename));
  await fs.writeFile(filename, legacy, { mode: 0o600 });
  let saved;
  const slots = { set: (_id, value) => { saved = value; return { ok: true }; } };
  const fresh = () => ({
    list: () => [{ id: 'remote_token', status: saved ? 'connected' : 'missing' }],
    get: () => saved,
  });

  let refusal;
  const recordRefusal = error => {
    refusal = error;
    return true;
  };
  const writeUnreadable = () => fs.writeFile(filename, '{', { mode: 0o600 });
  await assert.rejects(migrateEngineCredentials(dir, slots, writeUnreadable, fresh), recordRefusal);
  assert.equal((await fs.readFile(filename, 'utf8')) === '{', true, 'Keep the file that could not be reread');
  assert.equal(refusal.message === 'Credential migration paused because MultiWell could not reread your settings. Any settings still on disk were kept.', true);

  await fs.writeFile(filename, legacy, { mode: 0o600 });
  const vaultId = '1'.repeat(32);
  const moved = path.join(vaultIndexFolder(dir, vaultId), 'private-desktop-config.json');
  const movedSettings = JSON.stringify({ remote_url: 'https://other-worker.invalid', remote_consent: true });
  await fs.mkdir(path.dirname(moved), { recursive: true });
  await fs.writeFile(moved, movedSettings, { mode: 0o600 });
  const moveLibrary = () => fs.writeFile(libraryStateFile(dir), JSON.stringify({ format: LIBRARY_FORMAT, live: 'vault', vaultId }), { mode: 0o600 });
  await assert.rejects(migrateEngineCredentials(dir, slots, moveLibrary, fresh), recordRefusal);
  assert.equal((await fs.readFile(filename, 'utf8')) === legacy, true, 'Keep the original location’s settings');
  assert.equal((await fs.readFile(moved, 'utf8')) === movedSettings, true, 'Keep the new location’s settings');
  assert.equal(refusal.message === 'Credential migration paused because your library location changed. MultiWell kept the settings at their existing location.', true);
}));

test('credential migration leaves an occupied stage and current settings untouched', async () => fixture(async dir => {
  const { migrateEngineCredentials } = await import('../mediawell-credentials.mjs');
  const data = path.join(dir, 'data');
  const filename = path.join(data, 'private-desktop-config.json');
  const legacy = JSON.stringify({ inference_mode: 'remote', remote_url: 'https://worker.invalid', remote_token: '' });
  await fs.mkdir(data);
  await fs.writeFile(filename, legacy, { mode: 0o600 });
  const originalOpen = fs.open;
  const originalWrite = fs.writeFile;
  let occupied;
  async function occupy(target, flags) {
    if (flags === 'wx' && path.basename(target).startsWith('.credential-migration-') && !occupied) {
      occupied = target;
      await originalWrite(target, 'Earlier generated stage', { mode: 0o600, flag: 'wx' });
    }
  }
  fs.open = async (target, flags, mode) => {
    await occupy(target, flags);
    return originalOpen(target, flags, mode);
  };
  fs.writeFile = async (target, bytes, options) => {
    await occupy(target, options?.flag);
    return originalWrite(target, bytes, options);
  };
  try { await assert.rejects(migrateEngineCredentials(dir), { code: 'EEXIST' }); }
  finally { fs.open = originalOpen; fs.writeFile = originalWrite; }
  assert.ok(occupied);
  assert.equal(await fs.readFile(filename, 'utf8'), legacy);
  assert.equal(await fs.readFile(occupied, 'utf8'), 'Earlier generated stage');
  await migrateEngineCredentials(dir);
  assert.deepEqual(JSON.parse(await fs.readFile(filename, 'utf8')), {
    inference_mode: 'remote', remote_url: 'https://worker.invalid',
  });
  assert.equal(await fs.readFile(occupied, 'utf8'), 'Earlier generated stage');
}));
