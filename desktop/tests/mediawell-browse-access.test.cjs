'use strict';
// Trusted browse access, main-process side: the per-engine control capability, native
// folder choice, enumerated bridge/content operations and their bounds. Synthetic folders
// only; the end-to-end case starts the real
// engine with the bundled base runtime and never touches application support or models.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawn } = require('node:child_process');
const { ArchiveRuntime } = require('../archive-runtime.cjs');
const security = require('../archive-security.cjs');

const root = path.resolve(__dirname, '../..');
const scratch = path.join(root, '.build/bt');
const HEX32 = /^[0-9a-f]{32}$/, HEX64 = /^[0-9a-f]{64}$/;
const LOC = 'a'.repeat(32), ITEM = 'b'.repeat(32), REV = 'c'.repeat(64);
const fixture = async fn => {
  await fs.mkdir(scratch, { recursive: true, mode: 0o700 });
  const dir = await fs.mkdtemp(path.join(scratch, 'n'));
  try { return await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
};
const browse = () => import('../mediawell-browse.mjs');

async function fakeRuntime(t, dir, respond = async () => ({ ok: true, json: async () => ({ version: '0.2.0' }) })) {
  const resources = path.join(dir, 'resources');
  for (const name of ['runtime/python/bin/python3', 'runtime/bin/uv', 'runtime/bin/ffmpeg', 'runtime/bin/ffprobe', 'engine/rag_worker/api.py', 'engine/web/dist/index.html', 'engine/requirements-desktop.txt']) {
    const file = path.join(resources, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, name.endsWith('.txt') ? 'example==1.0 --hash=sha256:1234' : '', { mode: 0o700 });
  }
  const spawned = [], fetched = [];
  const runtime = new ArchiveRuntime({ resources, support: path.join(dir, 'support'), version: '0.2.0',
    leaseMs: 0, processList: async () => '',
    spawnProcess: (executable, args, options) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.pid = undefined; child.exitCode = null; child.signalCode = null;
      spawned.push({ executable, args, options });
      setImmediate(async () => {
        if (args.includes('venv')) { await fs.mkdir(path.join(args.at(-1), 'bin'), { recursive: true }); await fs.writeFile(path.join(args.at(-1), 'bin/python3'), ''); }
        if (!args.includes('uvicorn')) { child.exitCode = 0; child.emit('exit', 0); }
      });
      return child;
    },
    fetchURL: async (url, options) => { fetched.push({ url, options }); return respond(url, options); } });
  runtime.released = async () => true;
  t.after(() => runtime.close().catch(() => {}));
  return { runtime, spawned, fetched };
}

test('the browse control capability is per engine, main-only, enumerated and rotated', async t => fixture(async dir => {
  const { runtime, spawned, fetched } = await fakeRuntime(t, dir);
  await assert.rejects(runtime.browseControl('grant', {}), /unavailable/);
  await runtime.initialise();
  await runtime.prepare();
  assert.equal(runtime.state.status, 'ready');
  const engine = spawned.filter(call => call.args.includes('uvicorn'));
  const first = engine[0].options.env.SESSION_SEARCH_BROWSE_CONTROL;
  assert.match(first, HEX64);
  // Only the engine receives it; installers and probes never do.
  for (const call of spawned.filter(call => !call.args.includes('uvicorn'))) assert.equal(call.options.env.SESSION_SEARCH_BROWSE_CONTROL, undefined);
  assert.equal(runtime.environmentVariables().SESSION_SEARCH_BROWSE_CONTROL, undefined);
  for (const value of [JSON.stringify(runtime.status()), JSON.stringify(Object.keys(runtime)), ...Object.values(runtime).filter(value => typeof value === 'string')]) assert.ok(!value.includes(first));
  fetched.length = 0;
  await runtime.browseControl('grant', { path: '/x', device: '1', inode: '2' });
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].url, `${runtime.origin}/api/browse-control/grant`);
  assert.equal(fetched[0].options.method, 'POST');
  assert.equal(fetched[0].options.headers['X-MediaWell-Browse-Control'], first);
  assert.equal(fetched[0].options.headers.Authorization, `Bearer ${runtime.token}`);
  assert.equal(fetched[0].options.redirect, 'error');
  for (const operation of ['list', '../grant', 'grant/../revoke', '']) await assert.rejects(runtime.browseControl(operation, {}), TypeError);
  // The ordinary request path can never reach the control group, however it is spelled.
  for (const route of ['/api/browse-control/grant', '/api/browse-control/revoke', '/api/browse%2Dcontrol/grant', '/api//browse-control/grant', '/API/BROWSE-CONTROL/grant']) await assert.rejects(runtime.request(route, { method: 'POST', body: {} }));
  assert.ok(fetched.every(call => !call.options.headers['X-MediaWell-Browse-Control'] || call.url.endsWith('/api/browse-control/grant')));
  // Cancelling a vault grant is a control operation like the others, and no ordinary route.
  await runtime.browseControl('cancel', { operationId: '0'.repeat(32) });
  assert.equal(fetched.at(-1).url, `${runtime.origin}/api/browse-control/cancel`);
  assert.equal(fetched.at(-1).options.headers['X-MediaWell-Browse-Control'], first);
  await assert.rejects(runtime.request('/api/browse-control/cancel', { method: 'POST', body: {} }));
  assert.equal(runtime.engineRunning(), true);
  await runtime.stopEngine();
  assert.equal(runtime.engineRunning(), false);
  await assert.rejects(runtime.browseControl('grant', {}), /unavailable/);
  await runtime.retry();
  assert.equal(runtime.state.status, 'ready');
  const second = spawned.filter(call => call.args.includes('uvicorn')).at(-1).options.env.SESSION_SEARCH_BROWSE_CONTROL;
  assert.match(second, HEX64);
  assert.notEqual(second, first);
}));

test('renderer requests cannot carry or reach the browse control capability', () => {
  const origin = 'http://127.0.0.1:43123';
  const headers = security.requestHeaders({ url: `${origin}/api/browse/locations/${LOC}`, webContentsId: 2,
    requestHeaders: { 'X-MediaWell-Browse-Control': 'f'.repeat(64), 'x-mediawell-browse-control': 'e'.repeat(64), Other: 'kept' } }, origin, 'launch-token', new Set([2]));
  assert.deepEqual(Object.keys(headers).map(key => key.toLowerCase()).sort(), ['authorization', 'origin', 'other']);
  for (const url of [`${origin}/api/browse-control/grant`, `${origin}/api/browse%2Dcontrol/grant`, `${origin}/api//browse-control/revoke`, `${origin}/API/Browse-Control/grant`, `${origin}/api/browse-control`])
    assert.equal(security.browseControlRoute(url), true, url);
  for (const url of [`${origin}/api/browse/locations/${LOC}`, `${origin}/api/media/x`, `${origin}/`]) assert.equal(security.browseControlRoute(url), false, url);
  const main = require('node:fs').readFileSync(path.join(root, 'desktop/archive-main.cjs'), 'utf8');
  assert.match(main, /browseControlRoute\(details\.url\)\) \{ callback\(\{ cancel: true \}\); return; \}/);
});

test('a browse root is an existing real folder named by an absolute normalised path', async () => fixture(async dir => {
  const { checkedBrowseRoot } = await browse();
  const real = path.join(dir, 'photos');
  await fs.mkdir(path.join(real, 'inner'), { recursive: true });
  await fs.writeFile(path.join(real, 'a.png'), 'x');
  await fs.symlink(real, path.join(dir, 'leaf-link'));
  await fs.symlink(dir, path.join(dir, 'parent-link'));
  const stat = await fs.stat(real, { bigint: true });
  assert.deepEqual(await checkedBrowseRoot(real), { path: real, device: String(stat.dev), inode: String(stat.ino) });
  for (const value of ['photos', real + '/', real + '/../photos', `${real}/./inner`, '/', real + '\0', path.join(dir, 'leaf-link'), path.join(dir, 'parent-link/photos'),
    path.join(real, 'a.png'), path.join(dir, 'missing'), '/' + 'x'.repeat(1100), 42, null, undefined, ['/x']])
    await assert.rejects(checkedBrowseRoot(value), error => error.name === 'BrowseRefused', String(value).slice(0, 80));
}));

test('opening a folder needs the native dialog, holds the project lease and takes no renderer path', async () => fixture(async dir => {
  const { createBrowseAuthority, installBrowseIpc } = await browse();
  const real = path.join(dir, 'photos'); await fs.mkdir(real);
  const link = path.join(dir, 'link'); await fs.symlink(real, link);
  const grants = [], dialogs = [];
  let leases = 0, answer = { canceled: true, filePaths: [] };
  const state = { locationId: LOC, engineEpoch: 'd'.repeat(32), name: 'photos', displayPath: real, discovery: 'running', inventoryComplete: false, foundCount: 0, foundBytes: 0, skipped: 0, limitReached: false, extra: 'dropped' };
  const runtime = { state: { status: 'ready' }, origin: 'http://127.0.0.1:1', token: 't'.repeat(64),
    browseControl: async (operation, body) => { grants.push({ operation, body }); return new Response(JSON.stringify(state)); },
    request: async () => { throw new Error('no ordinary request while opening'); } };
  const dialog = { showOpenDialog: async (window, options) => { dialogs.push({ window, options }); return answer; } };
  const authority = createBrowseAuthority({ runtime, dialog, window: 'main-window', leased: async work => { leases++; return work(); } });
  assert.deepEqual(await authority.openFolder(), { opened: false });
  assert.equal(grants.length, 0);
  assert.equal(dialogs[0].window, 'main-window');
  assert.ok(dialogs[0].options.properties.includes('openDirectory'));
  assert.ok(!dialogs[0].options.properties.includes('multiSelections'));
  answer = { canceled: false, filePaths: [real] };
  const opened = await authority.openFolder();
  assert.equal(opened.opened, true);
  assert.equal(opened.location.locationId, LOC);
  assert.equal(opened.location.extra, undefined);
  assert.deepEqual(grants[0].operation, 'grant');
  assert.equal(grants[0].body.path, real);
  assert.equal(leases, 2);
  for (const bad of [{ canceled: false, filePaths: [link] }, { canceled: false, filePaths: [real, real] }, { canceled: false, filePaths: ['relative'] }]) {
    answer = bad;
    await assert.rejects(authority.openFolder());
  }
  assert.equal(grants.length, 1);
  runtime.state.status = 'installed';
  answer = { canceled: false, filePaths: [real] };
  await assert.rejects(authority.openFolder(), /Start MultiWell/);
  // IPC: only the trusted main frame, no arguments, enumerated channels.
  const handlers = new Map();
  const channels = installBrowseIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, validateMain: event => { if (!event.trusted) throw new Error('This action is available only in MediaWell.'); }, authority });
  assert.deepEqual(channels.sort(), ['mediawell:browse-close', 'mediawell:browse-open', 'mediawell:task', 'mediawell:workspace-reconnect', 'mediawell:workspace-recover-page']);
  await assert.rejects(async () => handlers.get('mediawell:task')({ trusted: false }, { action: 'browse-task-plan', input: {} }), /only in MediaWell/);
  for (const request of [null, {}, { action: 'delete' }, { action: 'browse-task-plan', input: {}, path: '/forged' }]) {
    await assert.rejects(async () => handlers.get('mediawell:task')({ trusted: true }, request), /selected task operation/);
  }
  runtime.state.status = 'ready';
  const before = dialogs.length;
  await assert.rejects(async () => handlers.get('mediawell:browse-open')({ trusted: false }), /only in MediaWell/);
  await assert.rejects(async () => handlers.get('mediawell:browse-open')({ trusted: true }, real), /no arguments/);
  assert.equal(dialogs.length, before, 'no dialog for a refused sender or a renderer path');
  await assert.rejects(async () => handlers.get('mediawell:browse-close')({ trusted: true }, '../x'));
  await assert.rejects(async () => handlers.get('mediawell:browse-close')({ trusted: true }, LOC, 'extra'));
  const preload = require('node:fs').readFileSync(path.join(root, 'desktop/archive-preload.cjs'), 'utf8');
  assert.match(preload, /openFolder: \(\) => ipcRenderer\.invoke\('mediawell:browse-open'\)/);
  assert.deepEqual([...preload.matchAll(/'mediawell:browse-[a-z-]+'/g)].map(match => match[0]).sort(), ["'mediawell:browse-close'", "'mediawell:browse-open'"]);
}));

test('content browse operations are enumerated, reference-only and bounded', async () => fixture(async dir => {
  const { contentDispatch } = await import('../mediawell-content.mjs');
  const { createBrowseAuthority } = await browse();
  const real = path.join(dir, 'photos'); await fs.mkdir(real);
  const origin = 'http://127.0.0.1:43123', token = 't'.repeat(64);
  const seen = [];
  const item = { locationId: LOC, itemId: ITEM, revision: REV, name: 'a.png', folder: '', kind: 'image', availability: 'available', sizeBytes: 3, width: null, height: null, duration: null, catalogueId: null, previewState: 'not-prepared', secret: origin };
  const jpeg = size => { const bytes = new Uint8Array(size); bytes[0] = 0xff; bytes[1] = 0xd8; return bytes; };
  let preview = jpeg(1000), previewType = 'image/jpeg', huge = false;
  const runtime = { state: { status: 'ready' }, origin, token,
    browseControl: async (operation, body) => { seen.push({ control: operation, body }); return new Response(JSON.stringify({ locationId: LOC, engineEpoch: 'd'.repeat(32), name: 'photos', displayPath: real, discovery: 'running', inventoryComplete: false, foundCount: 0, foundBytes: 0, skipped: 0, limitReached: false })); },
    request: async (route, options = {}) => {
      seen.push({ route, method: options.method || 'GET', body: options.body });
      if (route.includes('/preview?')) return new Response(preview, { headers: { 'content-type': previewType } });
      if (huge) return new Response('x'.repeat(4 * 1024 * 1024 + 10));
      if (route.includes('/read?')) return new Response(JSON.stringify({ locationId: LOC, itemId: ITEM, revision: REV, mime: 'video/mp4', offset: 0, length: 3, sizeBytes: 3, eof: true, data: 'AAAA', token }));
      if (route.includes('/text?')) return new Response(JSON.stringify({ locationId: LOC, itemId: ITEM, revision: REV, mime: 'text/plain', text: 'notes' }));
      if (route.includes('/items?')) return new Response(JSON.stringify({ locationId: LOC, engineEpoch: 'd'.repeat(32), items: [item], cursor: null, foundCount: 1, discovery: 'complete', inventoryComplete: true }));
      if (route.startsWith('/api/browse/items/')) return new Response(JSON.stringify(item));
      return new Response(JSON.stringify({ locationId: LOC, engineEpoch: 'd'.repeat(32), name: 'photos', displayPath: real, discovery: 'complete', inventoryComplete: true, foundCount: 1, foundBytes: 3, skipped: 0, limitReached: false, origin }));
    } };
  let leases = 0;
  const lease = { guard: async work => { leases++; return work(); } };
  const authority = createBrowseAuthority({ runtime });
  const call = (action, input) => contentDispatch(runtime, dir, { action, agent: 'cli', ...(input === undefined ? {} : { input }) }, lease, null, authority);
  const results = [];
  results.push(await call('browse-open', { path: real }));
  results.push(await call('browse-state', { location: LOC }));
  results.push(await call('browse-list', { location: LOC, limit: 250 }));
  results.push(await call('browse-list', { location: LOC, cursor: 'e'.repeat(40), limit: 5 }));
  results.push(await call('browse-inspect', { location: LOC, item: ITEM, revision: REV }));
  results.push(await call('browse-preview', { location: LOC, item: ITEM, revision: REV }));
  results.push(await call('browse-read', { location: LOC, item: ITEM, revision: REV, offset: 0, length: 1048576 }));
  results.push(await call('browse-text', { location: LOC, item: ITEM, revision: REV }));
  results.push(await call('browse-stop', { location: LOC }));
  results.push(await call('browse-resume', { location: LOC }));
  results.push(await call('browse-close', { location: LOC }));
  assert.equal(leases, 11);
  assert.deepEqual(seen.map(row => row.control ? `control:${row.control}` : `${row.method} ${row.route}`), [
    'control:grant', `GET /api/browse/locations/${LOC}`, `GET /api/browse/locations/${LOC}/items?limit=250`,
    `GET /api/browse/locations/${LOC}/items?cursor=${'e'.repeat(40)}&limit=5`, `GET /api/browse/items/${LOC}/${ITEM}?revision=${REV}`,
    `GET /api/browse/items/${LOC}/${ITEM}/preview?revision=${REV}`, `GET /api/browse/items/${LOC}/${ITEM}/read?revision=${REV}&offset=0&length=1048576`,
    `GET /api/browse/items/${LOC}/${ITEM}/text?revision=${REV}`, `POST /api/browse/locations/${LOC}/stop`, `POST /api/browse/locations/${LOC}/resume`, 'control:revoke']);
  assert.deepEqual(seen[0].body, { path: real, device: String((await fs.stat(real, { bigint: true })).dev), inode: String((await fs.stat(real, { bigint: true })).ino) });
  assert.deepEqual(seen.at(-1).body, { locationId: LOC });
  assert.equal(results[5].mime, 'image/jpeg');
  assert.equal(Buffer.from(results[5].data, 'base64').length, 1000);
  const output = JSON.stringify(results);
  for (const secret of [origin, token, 'secret']) assert.ok(!output.includes(secret), secret);
  // Refused before any engine request: wrong shapes, foreign keys, paths, oversized ranges.
  const before = seen.length;
  for (const [action, input] of [
    ['browse-state', { location: LOC.toUpperCase() }], ['browse-state', { location: '../x' }], ['browse-state', { location: LOC, path: real }],
    ['browse-list', { location: LOC, limit: 251 }], ['browse-list', { location: LOC, limit: 0 }], ['browse-list', { location: LOC, cursor: 'zz' }],
    ['browse-inspect', { location: LOC, item: ITEM }], ['browse-inspect', { location: LOC, item: ITEM, revision: 'c'.repeat(63) }],
    ['browse-read', { location: LOC, item: ITEM, revision: REV, offset: 0, length: 1048577 }], ['browse-read', { location: LOC, item: ITEM, revision: REV, offset: -1, length: 1 }],
    ['browse-read', { location: LOC, item: ITEM, revision: REV, offset: 0.5, length: 1 }], ['browse-text', { location: LOC, item: ITEM, revision: REV, path: '/etc/passwd' }],
    ['browse-open', { path: real, device: '1' }], ['browse-open', { path: 'relative' }], ['browse-open', undefined], ['browse-stop', undefined]])
    await assert.rejects(call(action, input), undefined, `${action} ${JSON.stringify(input)}`);
  await assert.rejects(contentDispatch(runtime, dir, { action: 'browse-state', id: LOC, agent: 'cli', input: { location: LOC } }, lease, null, authority));
  await assert.rejects(contentDispatch(runtime, dir, { action: 'browse-generic-read', agent: 'cli', input: { path: '/etc/passwd' } }, lease, null, authority));
  assert.equal(seen.length, before);
  // Response ceilings: preview kind and size, and every JSON response.
  preview = jpeg(512 * 1024 + 1);
  await assert.rejects(call('browse-preview', { location: LOC, item: ITEM, revision: REV }));
  preview = jpeg(10); previewType = 'text/html';
  await assert.rejects(call('browse-preview', { location: LOC, item: ITEM, revision: REV }));
  huge = true;
  await assert.rejects(call('browse-state', { location: LOC }));
  // Without a browse authority the operations are unavailable rather than generic.
  await assert.rejects(contentDispatch(runtime, dir, { action: 'browse-state', agent: 'cli', input: { location: LOC } }, lease, null, null), /unavailable/);
}));

test('the CLI names browse operations explicitly', async () => {
  const { parseContentArgs } = await import('../mediawell-content-cli.mjs');
  assert.deepEqual(parseContentArgs(['browse', 'open', '--path', '/Users/x/Photos', '--json']), { action: 'browse-open', agent: 'cli', input: { path: '/Users/x/Photos' } });
  assert.deepEqual(parseContentArgs(['browse', 'list', LOC, '--cursor', 'e'.repeat(40), '--limit', '20']), { action: 'browse-list', agent: 'cli', input: { location: LOC, cursor: 'e'.repeat(40), limit: 20 } });
  assert.deepEqual(parseContentArgs(['browse', 'state', LOC, '--agent', 'helper']), { action: 'browse-state', agent: 'helper', input: { location: LOC } });
  for (const verb of ['inspect', 'preview', 'text']) assert.deepEqual(parseContentArgs(['browse', verb, LOC, ITEM, '--revision', REV]), { action: `browse-${verb}`, agent: 'cli', input: { location: LOC, item: ITEM, revision: REV } });
  assert.deepEqual(parseContentArgs(['browse', 'read', LOC, ITEM, '--revision', REV, '--offset', '0', '--length', '4096']), { action: 'browse-read', agent: 'cli', input: { location: LOC, item: ITEM, revision: REV, offset: 0, length: 4096 } });
  for (const verb of ['stop', 'resume', 'close']) assert.deepEqual(parseContentArgs(['browse', verb, LOC]), { action: `browse-${verb}`, agent: 'cli', input: { location: LOC } });
  for (const args of [['browse'], ['browse', 'read-file', '/etc/passwd'], ['browse', 'open'], ['browse', 'open', '/x'], ['browse', 'open', '--path', '/a', '--path', '/b'],
    ['browse', 'state'], ['browse', 'state', LOC, ITEM], ['browse', 'inspect', LOC, ITEM], ['browse', 'list', LOC, '--limit', 'ten'], ['browse', 'read', LOC, ITEM, '--revision', REV, '--offset', '1e3', '--length', '1'],
    ['browse', 'preview', LOC, ITEM, '--revision', REV, '--path', '/x']])
    assert.throws(() => parseContentArgs(args), undefined, args.join(' '));
});

const BUNDLED = path.join(root, 'desktop/resources/runtime');
test('end to end: the real engine admits grants only from the runtime that started it', { skip: !require('node:fs').existsSync(path.join(BUNDLED, 'base-engine/manifest-base-engine.json')) && 'bundled base runtime is not staged', timeout: 180_000 }, async t => fixture(async dir => {
  // Resources: the staged bundled runtime and an engine folder whose source is this checkout.
  const resources = path.join(dir, 'r');
  await fs.mkdir(path.join(resources, 'engine/web/dist'), { recursive: true });
  await fs.symlink(BUNDLED, path.join(resources, 'runtime'));
  await fs.symlink(path.join(root, 'rag_worker'), path.join(resources, 'engine/rag_worker'));
  await fs.writeFile(path.join(resources, 'engine/web/dist/index.html'), '<!doctype html><title>MediaWell</title>');
  await fs.copyFile(path.join(root, 'desktop/resources/engine/requirements-desktop.txt'), path.join(resources, 'engine/requirements-desktop.txt'));
  const photos = path.join(dir, 'photos'); await fs.mkdir(photos);
  const outside = path.join(dir, 'outside'); await fs.mkdir(outside);
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201e2219bc70000000049454e44ae426082', 'hex');
  await fs.writeFile(path.join(photos, 'one.png'), png);
  await fs.writeFile(path.join(outside, 'secret.png'), png);
  const support = path.join(dir, 's');
  const runtime = new ArchiveRuntime({ resources, support, version: 'browse-e2e', spawnProcess: (executable, args, options) => spawn(executable, args, { ...options, env: { ...options.env, PYTHONDONTWRITEBYTECODE: '1' } }) });
  t.after(() => runtime.close().catch(() => {}));
  await runtime.initialise();
  assert.equal(runtime.state.status, 'installed', JSON.stringify(runtime.state));
  await runtime.start();
  assert.equal(runtime.state.status, 'ready', JSON.stringify(runtime.state));
  const { createBrowseAuthority } = await browse();
  const authority = createBrowseAuthority({ runtime });
  // A renderer-like caller with the ordinary engine credential cannot create a grant.
  const ordinary = await fetch(`${runtime.origin}/api/browse-control/grant`, { method: 'POST', headers: { Authorization: `Bearer ${runtime.token}`, Origin: runtime.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: outside, device: '1', inode: '1' }) });
  assert.equal(ordinary.status, 403);
  const location = await authority.dispatch({ action: 'browse-open', input: { path: photos } });
  assert.match(location.locationId, HEX32);
  let page;
  for (let i = 0; i < 200; i++) { page = await authority.dispatch({ action: 'browse-list', input: { location: location.locationId, limit: 250 } }); if (page.inventoryComplete) break; await new Promise(resolve => setTimeout(resolve, 20)); }
  assert.deepEqual(page.items.map(row => row.name), ['one.png']);
  const ref = { location: location.locationId, item: page.items[0].itemId, revision: page.items[0].revision };
  const preview = await authority.dispatch({ action: 'browse-preview', input: ref });
  assert.equal(preview.mime, 'image/jpeg');
  assert.ok(Buffer.from(preview.data, 'base64').subarray(0, 2).equals(Buffer.from([0xff, 0xd8])));
  const read = await authority.dispatch({ action: 'browse-read', input: { ...ref, offset: 0, length: 1048576 } });
  assert.ok(Buffer.from(read.data, 'base64').equals(png));
  // Switching the engine's library (a new engine) revokes every grant; old references are unknown.
  await runtime.switchProject({ data: path.join(support, 'other-data'), importRoot: null });
  assert.equal(runtime.state.status, 'ready');
  await assert.rejects(authority.dispatch({ action: 'browse-state', input: { location: location.locationId } }), /not open/);
  await assert.rejects(authority.dispatch({ action: 'browse-read', input: { ...ref, offset: 0, length: 16 } }), /not open/);
  const text = JSON.stringify([location, page, read]);
  for (const secret of [runtime.origin, runtime.token]) assert.ok(!text.includes(secret));
}));

test('the content socket carries worst-case browse responses and refuses oversized browse envelopes', async t => {
  // The broker budgets 103 bytes for support/cli/socket, independent of checkout depth.
  const support = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mw-b-')));
  t.after(() => fs.rm(support, { recursive: true, force: true }));
  const { startContentBroker, requestContent } = await import('../mediawell-content.mjs');
  const { createBrowseAuthority } = await browse();
  const raw = Buffer.alloc(1024 * 1024, 0xab), text = '\u0001'.repeat(512 * 1024);
  const ref = { locationId: LOC, itemId: ITEM, revision: REV };
  let requests = 0;
  const runtime = { state: { status: 'ready' }, browseControl: async () => { throw new Error('no grant here'); },
    request: async route => {
      requests++;
      return new Response(route.includes('/read?')
        ? JSON.stringify({ ...ref, mime: 'video/mp4', offset: 0, length: raw.length, sizeBytes: raw.length, eof: true, data: raw.toString('base64') })
        : JSON.stringify({ ...ref, mime: 'text/plain', text }));
    } };
  const broker = await startContentBroker({ support, runtime, browse: createBrowseAuthority({ runtime }) });
  try {
    const input = { location: LOC, item: ITEM, revision: REV };
    const read = await requestContent(support, { action: 'browse-read', agent: 'cli', input: { ...input, offset: 0, length: 1048576 } });
    assert.ok(Buffer.from(read.data, 'base64').equals(raw));
    assert.ok(Buffer.byteLength(JSON.stringify(read)) < 4 * 1024 * 1024);
    const shown = await requestContent(support, { action: 'browse-text', agent: 'cli', input });
    assert.equal(shown.text, text);
    const size = Buffer.byteLength(JSON.stringify(shown));
    assert.ok(size > 3 * 1024 * 1024 && size < 4 * 1024 * 1024, String(size));
    const before = requests;
    await assert.rejects(requestContent(support, { action: 'browse-open', agent: 'cli', input: { path: '/' + 'a'.repeat(130 * 1024) } }), /size limit/);
    assert.equal(requests, before);
  } finally { await broker.close(); }
});

const { pathToFileURL } = require('node:url');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201e2219bc70000000049454e44ae426082', 'hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function start(t) {
  const base = path.join(root, '.build/repairs');
  await fs.mkdir(base, { recursive: true, mode: 0o700 });
  const dir = await fs.mkdtemp(path.join(base, 'owner-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const name of ['r/engine/web/dist', 'home', 'tmp', 'pycache', 'trees']) await fs.mkdir(path.join(dir, name), { recursive: true });
  const resources = path.join(dir, 'r');
  await fs.symlink(BUNDLED, path.join(resources, 'runtime'));
  await fs.symlink(process.env.MEDIAWELL_ENGINE_PACKAGE || path.join(root, 'rag_worker'), path.join(resources, 'engine/rag_worker'));
  await fs.copyFile(path.join(root, 'desktop/resources/engine/requirements-desktop.txt'), path.join(resources, 'engine/requirements-desktop.txt'));
  await fs.writeFile(path.join(resources, 'engine/web/dist/index.html'), '<!doctype html><title>MediaWell</title>');
  const runtime = new ArchiveRuntime({ resources, support: path.join(dir, 's'), version: 'owner-e2e',
    spawnProcess: (executable, args, options) => spawn(executable, /python/.test(executable) ? ['-B', ...args] : args,
      { ...options, env: { ...options.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONPYCACHEPREFIX: path.join(dir, 'pycache'), HOME: path.join(dir, 'home'), TMPDIR: path.join(dir, 'tmp') } }) });
  t.after(() => runtime.close().catch(() => {}));
  await runtime.initialise();
  await runtime.start();
  assert.equal(runtime.state.status, 'ready', JSON.stringify(runtime.state));
  const tree = async name => { const folder = path.join(dir, 'trees', name); await fs.mkdir(folder, { recursive: true }); await fs.writeFile(path.join(folder, 'one.png'), PNG); return folder; };
  return { dir, runtime, tree };
}
const json = async response => response.json();
const settled = async (runtime, id) => { for (let i = 0; i < 200; i++) { const s = await json(await runtime.request(`/api/browse/locations/${id}`)); if (s.discovery === 'complete') return s; await delay(15); } throw new Error('discovery did not settle'); };
const mod = () => import(pathToFileURL(process.env.MEDIAWELL_BROWSE_MODULE || path.join(root, 'desktop/mediawell-browse.mjs')).href);

test('a stop that has not landed is not a release: it is retried, restarted past, and stays owed', async () => {
  const { createBrowseAuthority } = await mod();
  const location = id => id.repeat(32);
  const made = (answers) => {
    const runtime = { token: 'one', project: {}, state: { status: 'ready' }, operation: null, asked: [], restarts: 0, engineRunning: () => true,
      async browseControl(operation, body) {
        if (operation === 'grant') return Response.json({ locationId: answers.next() ?? location('a') });
        runtime.asked.push(body.locationId);
        return new Response('{}', { status: answers.status() });
      },
      async switchProject() { runtime.restarts++; runtime.token = 'two'; } };
    return runtime;
  };
  const folder = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'mw-owner-'));
  const real = await fs.realpath(folder);
  const dialog = { showOpenDialog: async () => ({ canceled: false, filePaths: [real] }) };
  try {
    // 503 twice, then a restart: the release is real only because the restart ended the engine.
    let runtime = made({ next: () => null, status: () => 503 });
    let authority = createBrowseAuthority({ runtime, dialog });
    await authority.openFolder();
    assert.equal(await authority.releaseOwned(), 1);
    assert.deepEqual([runtime.asked.length, runtime.restarts], [2, 1]);
    // A restart that is refused: nothing is reported, ownership stays, and the next release asks again.
    const statuses = [503, 503, 404];
    runtime = made({ next: () => null, status: () => statuses.shift() });
    runtime.operation = 'busy';
    authority = createBrowseAuthority({ runtime, dialog });
    await authority.openFolder();
    assert.equal(await authority.releaseOwned(), 0, 'a 503 counts as nothing');
    assert.equal(runtime.asked.length, 2);
    assert.equal(await authority.releaseOwned(), 1, 'still owed, so asked again');
    assert.deepEqual(runtime.asked, [location('a'), location('a'), location('a')]);
    assert.equal(await authority.releaseOwned(), 0, 'and then settled');
    assert.equal(runtime.asked.length, 3);
    // Three events for one page leaving ask once.
    const once = [200];
    runtime = made({ next: () => null, status: () => once.shift() ?? 500 });
    authority = createBrowseAuthority({ runtime, dialog });
    await authority.openFolder();
    assert.deepEqual((await Promise.all([authority.releaseOwned(), authority.releaseOwned(), authority.releaseOwned()])).reduce((sum, value) => sum + value), 1);
    assert.equal(runtime.asked.length, 1);
    // An engine that has gone took its grants with it.
    runtime = made({ next: () => null, status: () => 503 });
    runtime.engineRunning = () => false;
    authority = createBrowseAuthority({ runtime, dialog });
    await authority.openFolder();
    assert.equal(await authority.releaseOwned(), 0);
    assert.equal(runtime.asked.length, 0);
  } finally { await fs.rm(folder, { recursive: true, force: true }); }
});

test('real engine: a page that goes away releases its eight unsaved grants; the CLI grant stays', { timeout: 120_000 }, async t => {
  const { runtime, tree } = await start(t);
  const { createBrowseAuthority } = await mod();
  let next = null;
  const authority = createBrowseAuthority({ runtime, dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [next] }) }, window: null });
  const cli = (await authority.dispatch({ action: 'browse-open', input: { path: await tree('cli') } })).locationId;
  const owned = [];
  for (let i = 0; i < 7; i++) { next = await tree('w' + i); const opened = await authority.openFolder(); assert.equal(opened.opened, true); owned.push(opened.location.locationId); }
  next = await tree('w8');
  await assert.rejects(() => authority.openFolder(), /Close a browsed folder before opening another/, 'eight grants (1 CLI + 7 window) fill the engine');
  assert.equal(typeof authority.releaseOwned, 'function', 'the authority can release the window\'s grants');
  assert.equal(await authority.releaseOwned(), 7);
  for (const id of owned) assert.equal((await runtime.request(`/api/browse/locations/${id}`)).status, 404, 'revoked');
  assert.equal((await runtime.request(`/api/browse/locations/${cli}`)).status, 200, 'the CLI grant is not the page\'s to release');
  const again = await authority.openFolder();
  assert.equal(again.opened, true, 'capacity returns after the page is released');
  // Repeated reloads cannot orphan grants: each release frees what that page opened.
  for (let reload = 0; reload < 3; reload++) { await authority.releaseOwned(); for (let i = 0; i < 4; i++) assert.equal((await authority.openFolder()).opened, true); }
});

test('real engine: renaming a granted folder leaves discovery metadata unchanged; checked availability reports it', { timeout: 120_000 }, async t => {
  const { runtime, tree, dir } = await start(t);
  const { createBrowseAuthority } = await mod();
  const folder = await tree('moving');
  const authority = createBrowseAuthority({ runtime, dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [folder] }) }, window: null });
  const { location } = await authority.openFolder();
  const id = location.locationId;
  await settled(runtime, id);
  const availability = async () => json(await runtime.request(`/api/browse/locations/${id}/availability`));
  assert.equal((await availability()).root, 'available');
  const rows = (await json(await runtime.request(`/api/browse/locations/${id}/items`))).items;
  await fs.rename(folder, path.join(dir, 'trees', 'moved-away'));
  // What the gallery used to trust:
  assert.equal((await json(await runtime.request(`/api/browse/locations/${id}`))).discovery, 'complete');
  assert.equal((await json(await runtime.request(`/api/browse/locations/${id}/items`))).items[0].availability, 'available');
  // The checked answers:
  const moved = await availability();
  assert.deepEqual(Object.keys(moved).sort(), ['engineEpoch', 'locationId', 'root']);
  assert.equal(moved.root, 'unavailable');
  const preview = await runtime.request(`/api/browse/items/${id}/${rows[0].itemId}/preview?revision=${rows[0].revision}`);
  assert.equal(preview.status, 409);
  assert.match((await json(preview)).detail, /unavailable or was replaced/);
  await fs.rename(path.join(dir, 'trees', 'moved-away'), folder);
  assert.equal((await availability()).root, 'available');
});
