'use strict';
// Folder gallery against the real bundled base engine: no ML packages, no network, no models.
// A synthetic tree under the repository's .build folder is opened through the same main-owned
// authority the CLI and the window use; the window's own route (the ordinary engine request that
// the renderer sends) must return the same state and pages. Nothing here touches application
// support, the private library or the model cache.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ArchiveRuntime } = require('../archive-runtime.cjs');

const root = path.resolve(__dirname, '../..');
const BUNDLED = path.join(root, 'desktop/resources/runtime');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201e2219bc70000000049454e44ae426082', 'hex');
const DIRS = 160, PER_DIR = 250; // 40,000 supported images
const ident = rows => rows.map(row => [row.itemId, row.revision, row.name]);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const skip = !require('node:fs').existsSync(path.join(BUNDLED, 'base-engine/manifest-base-engine.json')) && 'bundled base runtime is not staged';

test('real base engine: open without import, usable image before the scan completes, stop and resume truthfully', { skip, timeout: 280_000 }, async t => {
  const base = path.join(root, '.build/ticket02');
  await fs.mkdir(base, { recursive: true, mode: 0o700 });
  const dir = await fs.mkdtemp(path.join(base, 'real-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const resources = path.join(dir, 'r');
  await fs.mkdir(path.join(resources, 'engine/web/dist'), { recursive: true });
  await fs.symlink(BUNDLED, path.join(resources, 'runtime'));
  await fs.symlink(path.join(root, 'rag_worker'), path.join(resources, 'engine/rag_worker'));
  await fs.writeFile(path.join(resources, 'engine/web/dist/index.html'), '<!doctype html><title>MediaWell</title>');
  await fs.copyFile(path.join(root, 'desktop/resources/engine/requirements-desktop.txt'), path.join(resources, 'engine/requirements-desktop.txt'));

  const tree = path.join(dir, 'tree');
  for (let d = 0; d < DIRS; d++) {
    const folder = path.join(tree, `set-${String(d).padStart(3, '0')}`);
    await fs.mkdir(folder, { recursive: true });
    await Promise.all(Array.from({ length: PER_DIR }, (_, i) => fs.writeFile(path.join(folder, `img-${String(i).padStart(4, '0')}.png`), PNG)));
  }
  await fs.writeFile(path.join(tree, 'set-000', 'notes.txt'), 'synthetic notes');
  await fs.writeFile(path.join(tree, 'set-000', 'report.pdf'), '%PDF-1.4 synthetic');
  const total = DIRS * PER_DIR + 2;

  const support = path.join(dir, 's');
  const runtime = new ArchiveRuntime({ resources, support, version: 'gallery-e2e',
    spawnProcess: (executable, args, options) => spawn(executable, args, { ...options, env: { ...options.env, PYTHONDONTWRITEBYTECODE: '1' } }) });
  t.after(() => runtime.close().catch(() => {}));
  await runtime.initialise();
  await runtime.start();
  assert.equal(runtime.state.status, 'ready', JSON.stringify(runtime.state));

  // Before any browsing, the library holds no sources: a folder can be browsed without importing it.
  const library = await (await runtime.request('/api/recordings')).json();
  assert.deepEqual(library, []);

  const { createBrowseAuthority } = await import('../mediawell-browse.mjs');
  const authority = createBrowseAuthority({ runtime });
  const opened = await authority.dispatch({ action: 'browse-open', input: { path: tree } });
  const L = opened.locationId;
  const list = (cursor, limit = 250) => authority.dispatch({ action: 'browse-list', input: { location: L, limit, ...(cursor ? { cursor } : {}) } });

  // First page while discovery is still running; its first supported image is inspectable now.
  let first = await list(null, 100);
  for (let i = 0; i < 400 && !first.items.some(row => row.kind === 'image'); i++) { await delay(5); first = await list(null, 100); }
  const image = first.items.find(row => row.kind === 'image');
  assert.ok(image, 'a supported image is listed');
  const stateAtFirst = await authority.dispatch({ action: 'browse-state', input: { location: L } });
  const earlyCount = stateAtFirst.foundCount;
  const runningWhenFirstImageShown = stateAtFirst.discovery === 'running' && !stateAtFirst.inventoryComplete;
  const ref = { location: L, item: image.itemId, revision: image.revision };
  const preview = await authority.dispatch({ action: 'browse-preview', input: ref });
  assert.equal(preview.mime, 'image/jpeg');
  const inspected = await authority.dispatch({ action: 'browse-inspect', input: ref });
  assert.equal(inspected.name, image.name);
  console.log(`first image shown with discovery=${stateAtFirst.discovery}, found so far ${earlyCount} of ${total}`);
  assert.ok(runningWhenFirstImageShown && earlyCount < total, `the first image was inspectable before the scan finished (state ${stateAtFirst.discovery}, found ${earlyCount})`);

  // The window's own route (ordinary engine authentication, no control capability) returns the same list and state.
  const viaWindow = await (await runtime.request(`/api/browse/locations/${L}/items?limit=100`)).json();
  const viaCli = await list(null, 100);
  const n = Math.min(viaWindow.items.length, viaCli.items.length, first.items.length);
  assert.ok(n > 0);
  assert.deepEqual(viaWindow.items.slice(0, n), viaCli.items.slice(0, n), 'window and CLI routes return the same rows in the same order');
  assert.deepEqual(ident(first.items.slice(0, n)), ident(viaCli.items.slice(0, n)), 'append order and identities are stable as discovery continues');
  // The CLI's own argument forms select the same operations (open/state/list/stop/resume) at the same authority.
  const { parseContentArgs } = await import('../mediawell-content-cli.mjs');
  const parsed = parseContentArgs(['browse', 'list', L, '--limit', '100']);
  assert.deepEqual(parsed, { action: 'browse-list', agent: 'cli', input: { location: L, limit: 100 } });
  const viaParsed = await authority.dispatch({ action: parsed.action, input: parsed.input });
  assert.deepEqual(ident(viaParsed.items.slice(0, n)), ident(viaCli.items.slice(0, n)));
  for (const verb of ['state', 'stop', 'resume']) assert.equal(parseContentArgs(['browse', verb, L]).action, `browse-${verb}`);
  const stateViaWindow = await (await runtime.request(`/api/browse/locations/${L}`)).json();
  assert.deepEqual(Object.keys(stateViaWindow).sort(), Object.keys(stateAtFirst).sort());

  // Stop: acknowledged actual state, retained rows, incomplete counts; resume continues.
  const stopped = await authority.dispatch({ action: 'browse-stop', input: { location: L } });
  assert.ok(['stopping', 'stopped', 'complete'].includes(stopped.discovery));
  let settled;
  for (let i = 0; i < 400; i++) { settled = await authority.dispatch({ action: 'browse-state', input: { location: L } }); if (settled.discovery !== 'running' && settled.discovery !== 'stopping') break; await delay(25); }
  assert.notEqual(settled.discovery, 'stopping', 'never reported as stopped while still stopping');
  const keptAtStop = settled.foundCount;
  await delay(300);
  const later = await authority.dispatch({ action: 'browse-state', input: { location: L } });
  assert.equal(later.foundCount, keptAtStop, 'nothing is discovered after a stop');
  if (settled.discovery === 'stopped') {
    assert.equal(later.inventoryComplete, false);
    const resumed = await authority.dispatch({ action: 'browse-resume', input: { location: L } });
    assert.ok(['running', 'complete'].includes(resumed.discovery));
  }
  let done;
  for (let i = 0; i < 2000; i++) { done = await authority.dispatch({ action: 'browse-state', input: { location: L } }); if (done.discovery === 'complete') break; await delay(50); }
  assert.equal(done.discovery, 'complete');
  assert.equal(done.inventoryComplete, true);
  assert.equal(done.foundCount, total, 'the final count is exact only at completion, with nothing recorded twice or skipped');

  // Page the whole inventory: bounded pages, unique ids, append order, documents listed truthfully.
  const seen = new Set(); let cursor = null, pages = 0, kinds = {};
  for (;;) {
    const page = await list(cursor, 250); pages++;
    assert.ok(page.items.length <= 250);
    for (const row of page.items) { assert.ok(!seen.has(row.itemId)); seen.add(row.itemId); kinds[row.kind] = (kinds[row.kind] ?? 0) + 1; }
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  assert.equal(seen.size, total);
  assert.deepEqual(kinds, { image: DIRS * PER_DIR, text: 1, document: 1 });
  assert.ok(pages >= Math.ceil(total / 250));

  // Opening a folder added no catalogue row and copied nothing.
  assert.deepEqual(await (await runtime.request('/api/recordings')).json(), []);
  const names = await fs.readdir(path.join(tree, 'set-000'));
  assert.equal(names.length, PER_DIR + 2, 'no sidecar or copy was written into the folder');
});
