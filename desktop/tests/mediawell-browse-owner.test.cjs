'use strict';
// Two review repairs against the real bundled base engine and the real main-process authority
// (the native folder dialog is the only stub): (1) the window's unsaved grants are released when its page
// goes away, without touching a grant the CLI owns, and (2) the engine's checked availability answers where
// discovery metadata does not. Synthetic tree under the repository's .build/repairs folder; the engine runs
// with an owned HOME, TMPDIR and pycache, python -B and PYTHONDONTWRITEBYTECODE=1; no application support,
// private library or model cache. MEDIAWELL_BROWSE_MODULE and MEDIAWELL_ENGINE_PACKAGE point at another
// desktop/mediawell-browse.mjs and rag_worker folder (the before-copy red run).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { ArchiveRuntime } = require('../archive-runtime.cjs');

const root = path.resolve(__dirname, '../..');
const BUNDLED = path.join(root, 'desktop/resources/runtime');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201e2219bc70000000049454e44ae426082', 'hex');
const skip = !require('node:fs').existsSync(path.join(BUNDLED, 'base-engine/manifest-base-engine.json')) && 'bundled base runtime is not staged';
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

test('real engine: a page that goes away releases its eight unsaved grants; the CLI grant stays', { skip, timeout: 120_000 }, async t => {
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

test('real engine: renaming a granted folder leaves discovery metadata unchanged; checked availability reports it', { skip, timeout: 120_000 }, async t => {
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
