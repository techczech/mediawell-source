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
  const items = buildMenuTemplate({ appName: 'MediaWell', registry, menus, bindings, run: id => invoked.push(id), ctx: { ready: true, selected: true, available: registry.defs.map(d => d.id) } }).flatMap(m => m.submenu || []);
  const item = items.find(m => m.label === registry.byId('refresh').label);
  assert.equal(item.accelerator, 'Cmd+Alt+R'); item.click(); assert.deepEqual(invoked, ['refresh']);
  assert.equal(new Set(Object.values(bindings).filter(Boolean)).size, Object.values(bindings).filter(Boolean).length);
  for (const d of registry.defs) assert.equal(d.hidden, undefined);
});

test('legacy preferences migrate once, retain original history, and CLI shares live settings', async () => fixture(async dir => {
  const { openMediaWellSettings } = await import('../mediawell-settings.mjs');
  const { ArchivePreferences } = require('../archive-preferences.cjs');
  const old = new ArchivePreferences(dir);
  const legacy = { prefs: { dark: true, dimensions: 256, includeFrames: false, bindings: { refresh: 'Meta+Alt+r' } }, history: [{ key: 'dark', before: false, after: true, at: '2026-10-22T20:00:00.000Z' }] };
  await old.save(legacy);
  const store = await openMediaWellSettings({ support: dir, version: 'test', watch: false });
  try {
    assert.equal(store.view().settings.dark, true);
    assert.equal(store.view().keys.refresh, '⌘⌥R');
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
  const slots = new SafeStorageSlots({ dir: path.join(dir, 'keys'), root: dir, slots: [{ id: 'remote_token', label: 'Worker credential' }], cipher });
  await fs.mkdir(path.join(dir, 'data'));
  const filename = path.join(dir, 'data/private-desktop-config.json');
  await fs.writeFile(filename, JSON.stringify({ inference_mode: 'remote', remote_url: 'https://synthetic.example', remote_consent: true, remote_token: 'synthetic-secret' }));
  await migrateEngineCredentials(dir, slots);
  assert.equal(JSON.parse(await slots.get('remote_token')).token, 'synthetic-secret');
  assert(!((await fs.readFile(filename, 'utf8')).includes('synthetic-secret')));
  assert(!((await fs.readFile(path.join(dir, 'keys/remote_token.key'))).includes(Buffer.from('synthetic-secret'))));
  const projection = await privateSlots(slots).list();
  assert.deepEqual(projection.map(s => Object.keys(s).sort()), [['id', 'label', 'status']]);
  await fs.writeFile(filename, JSON.stringify({ remote_token: 'kept-on-failure' }));
  await assert.rejects(migrateEngineCredentials(dir, { get: async () => null, set: async () => ({ ok: false }) }));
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
    const python = await promisify(execFile)('python3', ['-c', "from rag_worker.desktop_config import config,public_settings; import json; assert config()['remote_token']=='synthetic-secret'; assert 'synthetic-secret' not in json.dumps(public_settings())"], {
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
  let encrypted;
  const slots = { get: async () => encrypted, set: async (_id, value) => { encrypted = value; return { ok: true }; } };
  await assert.rejects(migrateEngineCredentials(dir, slots, async () => { throw new Error('Synthetic history failure'); }));
  assert((await fs.readFile(filename, 'utf8')).includes('synthetic-secret'));
  const first = await openMediaWellSettings({ support: dir, version: 'test', watch: false }); await first.close();
  await migrateEngineCredentials(dir, slots, () => recordCredentialMigration(dir, 'test'));
  const store = await openMediaWellSettings({ support: dir, version: 'test', watch: false });
  try {
    const entry = store.view().changes.find(change => change.key === 'remote_token');
    assert.deepEqual(entry.who, { kind: 'app-update', version: 'test' });
    assert.equal(entry.to, 'connected');
    assert(!JSON.stringify(store.view()).includes('synthetic-secret'));
    assert(!(await fs.readFile(filename, 'utf8')).includes('synthetic-secret'));
  } finally { await store.close(); }
}));
