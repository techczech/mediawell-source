'use strict';
// The vault store and remembered folder access, through the main-process authority: synthetic
// folders in temporary directories, a stubbed native dialog and a fake engine that records grants.
// The last test uses the real engine's identity binding. No application support, no real folder.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ArchiveRuntime } = require('../archive-runtime.cjs');

const root = path.resolve(__dirname, '../..');
const BUNDLED = path.join(root, 'desktop/resources/runtime');
const skipReal = !require('node:fs').existsSync(path.join(BUNDLED, 'base-engine/manifest-base-engine.json')) && 'bundled base runtime is not staged';
const vaults = () => import('../mediawell-vaults.mjs');
// The runner can place its synthetic folders inside or outside the home directory.
function displayedPath(absolute) {
  const relative = path.relative(os.homedir(), absolute);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) ? path.join('~', relative) : absolute;
}

const UUID = '11111111-2222-3333-4444-555555555555';
const OTHER_UUID = 'AAAAAAAA-2222-3333-4444-555555555555';

function fakeRuntime() {
  let next = 0;
  const runtime = {
    state: { status: 'ready' }, token: 'engine-1', project: { data: '/synthetic', importRoot: null }, grants: [], revoked: [], cancelled: [], live: new Set(), stale: new Set(), restarts: 0,
    failRevoke: 0, failCancel: 0, failIndexClose: 0, failTaskRevoke: 0, taskRevoked: [], failRestart: false, stuck: false, refuseGrant: false, grantFault: null, indexes: new Set(),
    engineRunning: () => runtime.stuck || runtime.state.status === 'ready',
    async switchProject(project) {
      assert.equal(project, runtime.project);
      if (runtime.failRestart) throw new Error('The engine is busy.');
      runtime.restarts++;
      runtime.token = `restarted-${runtime.restarts}`;
      runtime.live.clear();
      runtime.indexes.clear();
    },
    async browseControl(operation, body) {
      if (operation === 'index-open') { runtime.indexes.add(body.vaultId); return Response.json({ vaultId: body.vaultId, open: true }); }
      if (operation === 'index-close') {
        if (runtime.failIndexClose > 0) { runtime.failIndexClose--; throw new Error('engine unreachable'); }
        runtime.indexes.delete(body.vaultId);
        return Response.json({ vaultId: body.vaultId, open: false });
      }
      if (operation === 'grant') {
        if (runtime.refuseGrant) return Response.json({ detail: 'Choose an existing folder without links in its path.' }, { status: 409 });
        runtime.grants.push(body);
        if (runtime.grantFault) return runtime.grantFault(body);
        const locationId = (++next).toString(16).padStart(32, '0');
        runtime.live.add(locationId);
        return Response.json({ locationId, engineEpoch: runtime.token, name: path.basename(body.path), displayPath: body.path, discovery: 'running', inventoryComplete: false, foundCount: 0, foundBytes: 0, skipped: 0, limitReached: false });
      }
      if (operation === 'cancel') {
        if (runtime.failCancel > 0) { runtime.failCancel--; throw new Error('engine unreachable'); }
        runtime.cancelled.push(body.operationId);
        return Response.json({ operationId: body.operationId, cancelled: true });
      }
      if (operation === 'task-revoke') {
        if (runtime.failTaskRevoke > 0) { runtime.failTaskRevoke--; return Response.json({ detail: 'still stopping' }, { status: 409 }); }
        runtime.taskRevoked.push(body);
        return Response.json({ vaultId: body.vaultId, revoked: true });
      }
      assert.equal(operation, 'revoke');
      if (runtime.failRevoke > 0) { runtime.failRevoke--; throw new Error('engine unreachable'); }
      runtime.revoked.push(body.locationId);
      runtime.live.delete(body.locationId);
      return Response.json({ locationId: body.locationId, revoked: true });
    },
    async request(route) {
      const id = route.match(/locations\/([0-9a-f]{32})/)[1];
      if (!runtime.live.has(id)) return Response.json({ detail: 'gone' }, { status: 404 });
      return Response.json(route.endsWith('/availability') ? { locationId: id, root: runtime.stale.has(id) ? 'unavailable' : 'available' } : { locationId: id, engineEpoch: runtime.token, name: 'held', displayPath: 'held', discovery: 'complete', inventoryComplete: true, foundCount: 0, foundBytes: 0, skipped: 0, limitReached: false });
    },
  };
  return runtime;
}

async function fixture(t, options = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mediawell-vaults-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const support = path.join(base, 'support');
  await fs.mkdir(support, { mode: 0o700 });
  const volumes = path.join(base, 'Volumes');
  await fs.mkdir(volumes);
  const folder = async name => { const made = path.join(base, 'home', name); await fs.mkdir(made, { recursive: true }); await fs.writeFile(path.join(made, 'one.txt'), 'kept'); return made; };
  const runtime = fakeRuntime();
  const dialog = { paths: [], opens: 0, answers: [], asked: [],
    async showOpenDialog(_window, options) { dialog.opens++; dialog.asked.push(options); return dialog.paths.length ? { canceled: false, filePaths: dialog.paths.splice(0) } : { canceled: true, filePaths: [] }; },
    async showMessageBox(_window, options) { dialog.asked.push(options); return { response: dialog.answers.shift() ?? 0 }; } };
  const { createVaultAuthority } = await vaults();
  const make = (extra = {}) => createVaultAuthority({ runtime, support, dialog, window: 'main-window', volumes, volumeOf: async () => UUID, ...options, ...extra });
  const authority = make();
  const newVault = async (name, folders, on = authority) => {
    dialog.paths = [...folders];
    const { picks } = await on.chooseFolders();
    const { suggestion } = await on.suggestRecordFolder(name, picks.map(entry => entry.pick));
    return on.create(name, picks.map(entry => entry.pick), suggestion.pick);
  };
  const storeFile = path.join(support, 'vaults', 'vaults.json');
  return { base, support, runtime, dialog, authority, make, folder, volumes, newVault, storeFile, stored: async () => JSON.parse(await fs.readFile(storeFile, 'utf8')) };
}

const tree = async folder => {
  const found = [];
  for (const entry of await fs.readdir(folder, { recursive: true, withFileTypes: true })) {
    const name = path.join(entry.parentPath, entry.name);
    const seen = await fs.lstat(name);
    found.push([name, seen.size, seen.mtimeMs, seen.ino]);
  }
  return found.sort();
};

test('startup sweep skips a missing or unreadable vault file even with a complete copy on disk', async t => {
  const { authority, make, support, runtime, storeFile } = await fixture(t);
  const complete = path.join(support, 'kept-copies', 'a'.repeat(32), 'files');
  await fs.mkdir(complete, { recursive: true });
  await fs.writeFile(path.join(complete, 'added.txt'), 'person-added bytes');
  await fs.writeFile(path.join(path.dirname(complete), '.multiwell-kept-copy'), 'synthetic ownership marker');
  const control = runtime.browseControl.bind(runtime);
  let sweeps = 0;
  runtime.browseControl = async (route, body) => {
    if (route !== 'kept-copy' || body.operation !== 'sweep') return control(route, body);
    sweeps++;
    return Response.json({ removed: [] });
  };
  await authority.sweepKeptCopies();
  await fs.mkdir(path.dirname(storeFile), { mode: 0o700 });
  await make().sweepKeptCopies(); // directory exists, store file is absent
  await fs.writeFile(storeFile, 'damaged store');
  await make().sweepKeptCopies();
  assert.equal(sweeps, 0);
  assert.equal(await fs.readFile(path.join(complete, 'added.txt'), 'utf8'), 'person-added bytes');
});

test('Remove the copy detaches an unavailable kept folder and leaves all bytes alone', async t => {
  for (const replaced of [false, true]) {
    await t.test(replaced ? 'identity changed' : 'folder missing', async test => {
      const { authority, folder, newVault, support, stored, storeFile, dialog } = await fixture(test);
      const original = await folder('Source');
      const vault = await newVault('Vault', [original]);
      const snapshot = await stored();
      const entry = snapshot.vaults[0];
      const id = 'c'.repeat(32);
      const kept = path.join(support, 'kept-copies', id, 'files');
      await fs.mkdir(kept, { recursive: true });
      await fs.writeFile(path.join(kept, 'saved.txt'), 'person-added bytes');
      const found = await fs.stat(kept, { bigint: true });
      entry.folders.push({ id, path: kept, device: String(found.dev), inode: String(found.ino), volume: null,
        placement: 'beside', keptFrom: { vaultId: entry.id, folderId: entry.folders[0].id },
        keptAt: new Date().toISOString(), keptName: 'Saved copy' });
      await fs.writeFile(storeFile, JSON.stringify(snapshot));
      await fs.rename(kept, kept + '-moved');
      if (replaced) {
        await fs.mkdir(kept);
        await fs.writeFile(path.join(kept, 'replacement.txt'), 'replacement bytes');
      }
      await authority.open(vault.vaultId);
      dialog.answers.push(1);
      assert.deepEqual(await authority.keepCopyRemove(vault.vaultId, id), { removed: true, detachedOnly: true });
      assert.match(dialog.asked.at(-1).detail, /No files will be deleted/);
      assert.equal((await stored()).vaults[0].folders.length, 1);
      assert.equal(await fs.readFile(path.join(kept + '-moved', 'saved.txt'), 'utf8'), 'person-added bytes');
      if (replaced) assert.equal(await fs.readFile(path.join(kept, 'replacement.txt'), 'utf8'), 'replacement bytes');
      assert.equal(await fs.readFile(path.join(original, 'one.txt'), 'utf8'), 'kept');
    });
  }
});

test('a verified copy stays on disk when registration is refused', async t => {
  const { authority, newVault, folder, support, runtime } = await fixture(t);
  const original = await folder('Original');
  const vault = await newVault('Source', [original]);
  await authority.open(vault.vaultId);
  const control = runtime.browseControl.bind(runtime);
  let published, discardCalls = 0;
  runtime.browseControl = async (route, body) => {
    if (route !== 'kept-copy') return control(route, body);
    if (body.operation === 'start') return Response.json({ started: true });
    if (body.operation === 'library-records') return Response.json({ detail: 'Refused for this fixture.' }, { status: 409 });
    if (body.operation === 'discard') {
      discardCalls++;
      return Response.json({ discarded: true });
    }
    assert.equal(body.operation, 'status');
    published = path.join(support, 'kept-copies', body.id, 'files');
    await fs.mkdir(published, { recursive: true });
    await fs.writeFile(path.join(published, 'one.txt'), 'complete bytes');
    const found = await fs.stat(published, { bigint: true });
    return Response.json({ state: 'complete', copy: { path: published, device: String(found.dev), inode: String(found.ino) } });
  };
  const { id } = await authority.keepCopyStart(vault.vaultId, vault.folders[0].folderId, null);
  for (let n = 0; authority.keepCopyStatus(id).state === 'copying' && n < 100; n++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(discardCalls, 0);
  assert.match(authority.keepCopyStatus(id).detail, /verified copy remains in Storage/);
  assert.equal(await fs.readFile(path.join(published, 'one.txt'), 'utf8'), 'complete bytes');
});

test('Storage removes only a confirmed unregistered kept copy', async t => {
  const { authority, support, runtime, dialog, folder, newVault, storeFile } = await fixture(t);
  const id = 'e'.repeat(32);
  const envelope = path.join(support, 'kept-copies', id);
  const files = path.join(envelope, 'files');
  await fs.mkdir(files, { recursive: true });
  await fs.writeFile(path.join(files, 'added.txt'), 'person-added bytes');
  const found = await fs.stat(files, { bigint: true });
  const entry = { id, device: String(found.dev), inode: String(found.ino), marked: true, bytes: 18, itemCount: 1, diskBytes: 4096 };
  const original = await folder('Original');
  await newVault('Source', [original]);
  const call = runtime.browseControl.bind(runtime);
  const operations = [];
  runtime.browseControl = async (route, body) => {
    if (route !== 'kept-copy') return call(route, body);
    if (body.operation === 'storage') return Response.json({ folders: [entry] });
    operations.push(body.operation);
    assert.deepEqual(body.kept, { id, device: entry.device, inode: entry.inode });
    return Response.json({ ok: true });
  };
  assert.equal((await authority.keptStorage()).folders[0].canRemove, true);
  assert.deepEqual(await authority.removeUnregisteredCopy(id), { removed: false });
  assert.equal(dialog.asked.at(-1).defaultId, 0);
  assert.match(dialog.asked.at(-1).detail, /files you added/);
  assert.deepEqual(operations, []);
  dialog.answers.push(1);
  assert.deepEqual(await authority.removeUnregisteredCopy(id), { removed: true });
  assert.deepEqual(operations, ['remove-check', 'remove']);
  assert.equal(await fs.readFile(path.join(original, 'one.txt'), 'utf8'), 'kept');
  entry.marked = false;
  assert.equal((await authority.keptStorage()).folders[0].canRemove, undefined);
  await assert.rejects(authority.removeUnregisteredCopy(id), /verified unregistered kept copy/);
  entry.marked = true;
  await fs.rename(storeFile, storeFile + '.saved');
  const [orphan] = (await authority.keptStorage()).folders;
  assert.deepEqual(orphan, { id, name: id, vault: null, itemCount: 1, diskBytes: 4096 });
  await assert.rejects(authority.removeUnregisteredCopy(id), /Restore the vault list/);
});

test('Keep a copy registers only the verified folder in the selected vault', async t => {
  const { authority, make, folder, newVault, runtime, support, stored, storeFile, dialog } = await fixture(t);
  const original = await folder('Originals');
  const source = await newVault('Source', [original]);
  await authority.open(source.vaultId);
  const olderStore = await fs.readFile(storeFile);
  let beginRegistration, finishRegistration;
  const registering = new Promise(resolve => { beginRegistration = resolve; });
  const registrationGate = new Promise(resolve => { finishRegistration = resolve; });
  let request, slowPlan;
  const sweeps = [];
  const control = runtime.browseControl.bind(runtime);
  runtime.browseControl = async (route, body, options) => {
    if (route !== 'kept-copy') return control(route, body);
    if (body.operation === 'plan') {
      assert.equal(body.source.path, original);
      assert.equal(body.support.path, support);
      return Response.json({ needed: 4, free: 4096, total: 1 });
    }
    if (body.operation === 'start') {
      request = body;
      return Response.json({ started: true });
    }
    if (body.operation === 'library-records') {
      beginRegistration();
      await registrationGate;
      const record = path.join(support, 'kept-copies', 'library-records');
      await fs.mkdir(record, { recursive: true });
      const info = await fs.stat(record, { bigint: true });
      return Response.json({ path: record, device: String(info.dev), inode: String(info.ino) });
    }
    if (body.operation === 'update-plan') {
      assert.deepEqual(body.source, request.source);
      assert.equal(body.kept.id, request.id);
      if (slowPlan) await new Promise(resolve => {
        slowPlan.release = resolve;
        options?.signal?.addEventListener('abort', resolve, { once: true });
        slowPlan.entered();
      });
      return Response.json({ needed: 9, free: 4096, total: 2, keptBytes: 21 });
    }
    if (body.operation === 'update') {
      assert.deepEqual(body.source, request.source);
      assert.equal(body.kept.id, request.id);
      assert.equal(body.checkEveryFile, true);
      runtime.updateJob = body.id;
      return Response.json({ started: true });
    }
    if (body.operation === 'sweep') {
      sweeps.push(body.registered);
      return Response.json({ removed: [] });
    }
    if (body.operation === 'storage') {
      const loc = await fs.stat(path.join(support, 'kept-copies', request.id, 'files'), { bigint: true });
      return Response.json({ folders: [
        { id: request.id, bytes: 21, device: String(loc.dev), inode: String(loc.ino), marked: true },
        { id: '0'.repeat(32), bytes: 5, device: '9', inode: '9', marked: false },
      ] });
    }
    if (body.operation === 'remove-check' || body.operation === 'remove') {
      assert.equal(body.kept.id, request.id);
      if (body.operation === 'remove') {
        assert.ok(runtime.revoked.includes(runtime.copyLocation));
        const current = (await stored()).vaults.find(vault => vault.name === 'My library');
        assert.equal(current.folders.length, 0, 'the record is saved before purging');
      }
      return Response.json({ ok: true });
    }
    assert.equal(body.operation, 'status');
    if (body.id === runtime.updateJob) return Response.json({ state: 'complete', keptAside: ['one (edited copy).txt'], checkMode: 'every-file' });
    assert.equal(body.id, request.id);
    const copied = path.join(support, 'kept-copies', body.id, 'files');
    await fs.mkdir(copied, { recursive: true });
    await fs.writeFile(path.join(copied, 'one.txt'), await fs.readFile(path.join(original, 'one.txt')));
    const info = await fs.stat(copied, { bigint: true });
    return Response.json({ state: 'complete', copy: { path: copied, device: String(info.dev), inode: String(info.ino) } });
  };
  const sourceId = source.folders[0].folderId;
  assert.deepEqual(await authority.keepCopyPlan(source.vaultId, sourceId), { needed: 4, free: 4096, total: 1 });
  const { id } = await authority.keepCopyStart(source.vaultId, sourceId, null);
  await registering;
  const completePath = path.join(support, 'kept-copies', id, 'files');
  await fs.writeFile(path.join(completePath, 'added.txt'), 'person-added bytes');
  const sweepDuringRegistration = authority.sweepKeptCopies();
  finishRegistration();
  await sweepDuringRegistration;
  assert.deepEqual(sweeps, [[id]], 'a sweep waits for the registration commit');
  assert.equal(await fs.readFile(path.join(completePath, 'added.txt'), 'utf8'), 'person-added bytes');
  const newerStore = await fs.readFile(storeFile);
  await fs.writeFile(storeFile, olderStore);
  const restored = make();
  await restored.sweepKeptCopies();
  assert.deepEqual(sweeps.at(-1), []);
  assert.ok((await restored.keptStorage()).folders.some(folder => folder.id === id && folder.vault === null));
  assert.equal(await fs.readFile(path.join(completePath, 'added.txt'), 'utf8'), 'person-added bytes');
  await fs.writeFile(storeFile, newerStore);
  let result;
  for (let n = 0; n < 50; n++) {
    result = authority.keepCopyStatus(id);
    if (result.state !== 'copying') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(result.state, 'complete');
  const { vaults } = await stored();
  assert.equal(vaults[0].folders[0].path, original);
  const library = vaults.find(vault => vault.id === result.vaultId);
  assert.equal(library.name, 'My library');
  assert.equal(library.folders[0].placement, 'beside');
  assert.deepEqual(library.folders[0].keptFrom, { vaultId: source.vaultId, folderId: sourceId });
  const view = await authority.open(library.id);
  assert.equal((await authority.workPlace(library.id)).folders[0].placement, 'beside');
  assert.equal(runtime.grants.at(-1).sidecars, true);
  const kept = library.folders[0];
  runtime.copyLocation = view.vault.folders[0].location.locationId;
  await authority.sweepKeptCopies();
  await assert.rejects(authority.removeFolder(library.id, kept.id), /Remove the copy/);
  await assert.rejects(authority.remove(library.id), /Remove the copy/);
  assert.equal((await stored()).vaults.find(vault => vault.id === library.id).folders[0].id, kept.id);
  assert.equal(await fs.readFile(path.join(kept.path, 'one.txt'), 'utf8'), 'kept');
  await authority.close(source.vaultId);
  assert.deepEqual(await authority.keepCopyUpdatePlan(library.id, kept.id), { needed: 9, free: 4096, total: 2, keptBytes: 21 });
  const entered = new Promise(resolve => { slowPlan = { entered: resolve }; });
  const planning = authority.keepCopyUpdatePlan(library.id, kept.id);
  const cancelled = assert.rejects(planning, /cancelled/);
  await entered;
  try {
    const timeout = setTimeout(() => slowPlan.release(), 2_000);
    const listed = await authority.list();
    assert.ok(listed.vaults.some(vault => vault.vaultId === library.id));
    assert.equal((await authority.open(source.vaultId)).opened, true);
    clearTimeout(timeout);
    assert.ok(await authority.keepCopyCancelPlan(library.id, kept.id), 'the plan is still running after list');
    await cancelled;
  } finally {
    slowPlan?.release?.();
    slowPlan = null;
  }
  const grants = runtime.grants.length;
  const updated = await authority.keepCopyUpdate(library.id, kept.id, true);
  let updateResult;
  for (let n = 0; n < 50; n++) {
    updateResult = authority.keepCopyStatus(updated.id);
    if (updateResult.state !== 'copying') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(updateResult, { state: 'complete', vaultId: library.id, keptAside: ['one (edited copy).txt'], checkMode: 'every-file' });
  assert.equal(runtime.grants.length, grants, 'update never grants the original vault');
  assert.deepEqual(await authority.keptStorage(), { bytes: 26, folders: [
    { id: kept.id, name: 'Originals', vault: 'My library' },
    { id: '0'.repeat(32), name: 'Unmarked folder in copy storage', vault: null },
  ] });
  const sidecar = path.join(kept.path, 'one.txt.md');
  await fs.writeFile(sidecar, 'synthetic kept record');
  const relocated = original + '-offline';
  await fs.rename(original, relocated);
  const fallback = await authority.open(source.vaultId);
  assert.equal(fallback.vault.vaultId, library.id);
  assert.deepEqual(fallback.copyFallback, { folderId: kept.id, disk: null });
  assert.equal(await fs.readFile(sidecar, 'utf8'), 'synthetic kept record');
  await fs.rename(library.record.path, library.record.path + '-offline');
  assert.equal(await authority.workPlace(library.id), null);
  assert.equal(await authority.recordPlace(library.id), null);
  const reads = await authority.recordPlace(library.id, true);
  assert.equal(reads.record, null);
  assert.deepEqual(reads.folders.map(folder => folder.id), [kept.id]);
  await assert.rejects(authority.keepCopyUpdatePlan(library.id, kept.id), /not connected/);
  assert.deepEqual(await authority.keepCopyRemove(library.id, kept.id), { removed: false });
  const rename = fs.rename;
  const failSave = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === storeFile) throw Object.assign(new Error('synthetic vault save failed'), { code: 'EIO' });
    return rename(from, to);
  });
  dialog.answers.push(1);
  try {
    await assert.rejects(authority.keepCopyRemove(library.id, kept.id), /vault could not be saved/);
    assert.equal((await stored()).vaults.find(vault => vault.id === library.id).folders[0].id, kept.id);
    assert.equal(await fs.readFile(path.join(kept.path, 'added.txt'), 'utf8'), 'person-added bytes');
  } finally {
    failSave.mock.restore();
  }
  const retainedStore = await fs.readFile(storeFile);
  await fs.writeFile(storeFile, olderStore);
  await make().sweepKeptCopies();
  assert.deepEqual(sweeps.at(-1), []);
  assert.equal(await fs.readFile(path.join(kept.path, 'added.txt'), 'utf8'), 'person-added bytes');
  await fs.writeFile(storeFile, retainedStore);
  await authority.open(library.id);

  dialog.answers.push(1);
  assert.deepEqual(await authority.keepCopyRemove(library.id, kept.id), { removed: true });
  assert.equal((await authority.open(library.id)).vault.folders.length, 0);
  assert.equal((await stored()).vaults.find(entry => entry.id === source.vaultId).folders[0].id, sourceId);
  assert.equal(await fs.readFile(path.join(relocated, 'one.txt'), 'utf8'), 'kept');
});

test('file name search checks saved grants and omits a vault released during the read', async t => {
  const { createTaskAuthority } = await import('../mediawell-tasks.mjs');
  const { authority, newVault, folder, runtime } = await fixture(t);
  const first = await folder('First'), missing = await folder('Away'), second = await folder('Second');
  const keep = await newVault('First vault', [first, missing]);
  const release = await newVault('Second vault', [second]);
  const awayFolder = await folder('Third');
  const away = await newVault('Away vault', [awayFolder]);
  for (const vault of [keep, release, away]) await authority.open(vault.vaultId);
  await fs.rename(missing, `${missing}-offline`);
  await fs.rename(awayFolder, `${awayFolder}-offline`);
  const browseControl = runtime.browseControl.bind(runtime);
  runtime.browseControl = async (route, body) => {
    if (route !== 'find') return browseControl(route, body);
    assert.equal(body.method, 'names');
    assert.deepEqual(body.vaults.map(vault => vault.vaultId), [keep.vaultId, release.vaultId]);
    assert.deepEqual(body.vaults.map(vault => vault.folders.map(folder => folder.path)), [[first], [second]]);
    assert.ok(body.vaults.every(vault => !('members' in vault)));
    assert.equal(body.path, undefined);
    await authority.close(release.vaultId);
    return Response.json({
      hits: body.vaults.map(vault => ({ vault_id: vault.vaultId, name: 'one.txt' })),
      vaults: body.vaults.map(vault => ({ vault_id: vault.vaultId, searched: true, names: { checked: 1, matched: 1, incomplete: false } })),
    });
  };
  const found = await createTaskAuthority({ runtime, vaults: authority })
    .find([keep.vaultId, release.vaultId, away.vaultId], { method: 'names', query: 'one', path: '/synthetic-refused' });
  assert.deepEqual(found.hits, [{ vault_id: keep.vaultId, name: 'one.txt' }]);
  assert.equal(found.vaults[0].names.unlistedFolders, 1);
  for (const line of found.vaults.slice(1)) {
    assert.equal(line.searched, false);
    assert.match(line.message, /not connected/);
    assert.ok(!('names' in line));
  }
});

test('a created vault survives relaunch and opens without asking for a folder', async t => {
  const { make, newVault, folder, dialog, runtime, stored, storeFile, support } = await fixture(t);
  const lectures = await folder('Lectures'), seminars = await folder('Seminars');
  const created = await newVault('Lecture archive', [lectures, seminars]);
  assert.equal(created.name, 'Lecture archive');
  assert.equal(created.localOnly, true);
  assert.deepEqual(created.folders.map(entry => [entry.name, entry.state]), [['Lectures', 'available'], ['Seminars', 'available']]);
  assert.equal(created.record.name, 'Lecture archive record');
  assert.equal((await fs.stat(storeFile)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(storeFile))).mode & 0o777, 0o700);
  assert.deepEqual(await fs.readdir(path.dirname(storeFile)), ['vaults.json']);
  assert.equal(path.dirname(path.dirname(storeFile)), support);
  // Authority is what is stored; the window's copy never carries identity or an unabbreviated field.
  const saved = (await stored()).vaults[0];
  assert.equal(saved.folders[0].path, lectures);
  assert.deepEqual(Object.keys(saved.folders[0]).sort(), ['device', 'id', 'inode', 'path', 'volume']);
  assert.equal(saved.folders[0].volume, UUID);
  assert.ok(!/device|inode|volume/.test(JSON.stringify(created)));
  // Relaunch: a new authority over the same support folder and a new engine.
  runtime.token = 'engine-2';
  const again = make();
  dialog.opens = 0;
  const { vaults: cards } = await again.list();
  assert.deepEqual(cards.map(card => card.name), ['Lecture archive']);
  const opened = await again.open(created.vaultId);
  assert.equal(dialog.opens, 0);
  assert.deepEqual(runtime.grants.map(grant => [grant.path, grant.pool]), [[lectures, 'vault'], [seminars, 'vault']]);
  assert.ok(opened.vault.folders.every(entry => entry.location?.locationId));
  assert.ok(opened.vault.lastOpenedAt);
});

test('only a native choice adds a folder: the window has tokens, never paths', async t => {
  const { authority, dialog, folder, newVault, base } = await fixture(t);
  const one = await folder('One');
  // A path, or anything else that is not an issued token, is refused in every position.
  await assert.rejects(authority.create('A', [one], one), /Choose the folder again/);
  await assert.rejects(authority.create('A', ['0'.repeat(32)], '1'.repeat(32)), /Choose the folder again/);
  const created = await newVault('Mine', [one]);
  await assert.rejects(authority.addFolders(created.vaultId, ['/etc']), /Choose the folder again/);
  await assert.rejects(authority.setRecordFolder(created.vaultId, base), /Choose the folder again/);
  dialog.paths = [await folder('Two')];
  const { picks: [two] } = await authority.chooseFolders();
  // A folder pick is not a record pick, and a pick is used once.
  await assert.rejects(authority.setRecordFolder(created.vaultId, two.pick), /Choose the folder again/);
  await authority.addFolders(created.vaultId, [two.pick]);
  await assert.rejects(authority.addFolders(created.vaultId, [two.pick]), /Choose the folder again/);
  // A linked choice is refused as it always was.
  const link = path.join(base, 'home', 'Link');
  await fs.symlink(one, link);
  dialog.paths = [link];
  await assert.rejects(authority.chooseFolders(), /without links/);
  // The person cancelled.
  assert.deepEqual(await authority.chooseFolders(), { chosen: false, picks: [] });
  assert.equal(dialog.asked.at(-1).properties.includes('openDirectory'), true);
});

test('a page that goes away takes its picks and grants; a late dialog issues nothing', async t => {
  const { authority, dialog, folder, newVault, runtime } = await fixture(t);
  const created = await newVault('Mine', [await folder('One')]);
  const { vault } = await authority.open(created.vaultId);
  dialog.paths = [await folder('Two')];
  const { picks: [two] } = await authority.chooseFolders();
  await authority.releaseOwned();
  assert.deepEqual(runtime.revoked, [vault.folders[0].location.locationId]);
  await assert.rejects(authority.addFolders(created.vaultId, [two.pick]), /Choose the folder again/);
  let finish;
  dialog.showOpenDialog = () => new Promise(resolve => { finish = resolve; });
  const waiting = authority.chooseFolders();
  await new Promise(setImmediate);
  await authority.releaseOwned();
  finish({ canceled: false, filePaths: [await folder('Three')] });
  assert.deepEqual(await waiting, { chosen: false, picks: [] });
});

test('every folder is re-checked on open: a swap is refused, the rest of the vault still opens', async t => {
  const { authority, dialog, folder, newVault, runtime, volumes } = await fixture(t);
  const linked = await folder('Linked'), replaced = await folder('Replaced'), moved = await folder('Moved'), kept = await folder('Kept');
  const elsewhere = await folder('Elsewhere');
  const disk = path.join(volumes, 'Photo Disk');
  const onDisk = path.join(disk, 'Photos');
  await fs.mkdir(onDisk, { recursive: true });
  const created = await newVault('Mixed', [linked, replaced, moved, kept, onDisk]);
  const ids = Object.fromEntries(created.folders.map(entry => [entry.name, entry.folderId]));
  // Swapped for a link to a folder the person did not choose.
  await fs.rename(linked, `${linked}-gone`);
  await fs.symlink(elsewhere, linked);
  // A different directory at the same path.
  await fs.rename(replaced, `${replaced}-gone`);
  await fs.mkdir(replaced);
  await fs.rm(moved, { recursive: true });
  await fs.rename(disk, `${disk} off`);
  const { vaults: [card] } = await authority.list();
  const state = view => Object.fromEntries(view.folders.map(entry => [entry.name, entry.reason ?? entry.state]));
  const want = { Linked: 'replaced', Replaced: 'replaced', Moved: 'moved', Kept: 'available', Photos: 'not-connected' };
  assert.deepEqual(state(card), want);
  assert.equal(card.folders.find(entry => entry.name === 'Photos').disk, 'Photo Disk');
  const { vault } = await authority.open(created.vaultId);
  assert.deepEqual(state(vault), want);
  assert.deepEqual(runtime.grants.map(grant => grant.path), [kept]);
  assert.deepEqual(vault.folders.filter(entry => entry.location).map(entry => entry.name), ['Kept']);
  // Connect: the same disk back is the same folder, with nothing chosen.
  const before = dialog.opens;
  await fs.rename(`${disk} off`, disk);
  const connected = await authority.open(created.vaultId);
  assert.ok(connected.vault.folders.find(entry => entry.name === 'Photos').location);
  assert.equal(dialog.opens, before);
  assert.deepEqual(runtime.grants.map(grant => grant.path), [kept, onDisk]);
  // Choose where it moved: a native choice, and that folder becomes the stored one.
  dialog.paths = [`${replaced}-gone`];
  const after = await authority.relocateFolder(created.vaultId, ids.Replaced);
  assert.equal(dialog.opens, before + 1);
  assert.equal(after.relocated, true);
  assert.equal(after.vault.folders.find(entry => entry.folderId === ids.Replaced).state, 'available');
  const reopened = await authority.open(created.vaultId);
  assert.ok(reopened.vault.folders.find(entry => entry.folderId === ids.Replaced).location);
  assert.deepEqual(runtime.grants.map(grant => grant.path), [kept, onDisk, `${replaced}-gone`]);
});

test('a folder that swaps away after a held grant loses that grant on open', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const one = await folder('One'), two = await folder('Two');
  const created = await newVault('Mine', [one, two]);
  const first = await authority.open(created.vaultId);
  // Held and still bound: kept, not granted again.
  const second = await authority.open(created.vaultId);
  assert.equal(runtime.grants.length, 2);
  assert.equal(second.vault.folders[0].location.locationId, first.vault.folders[0].location.locationId);
  await fs.rename(one, `${one}-gone`);
  await fs.mkdir(one);
  const third = await authority.open(created.vaultId);
  assert.deepEqual(runtime.revoked, [first.vault.folders[0].location.locationId]);
  assert.equal(third.vault.folders[0].location, null);
  assert.equal(third.vault.folders[1].location.locationId, first.vault.folders[1].location.locationId);
  // A restarted engine has no grants: the same vault opens again with new ones, unasked.
  runtime.token = 'engine-2';
  await authority.open(created.vaultId);
  assert.equal(runtime.grants.at(-1).path, two);
  assert.equal(runtime.grants.length, 3);
});

test('the engine refusing its own identity check leaves the folder away, not granted', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const created = await newVault('Mine', [await folder('One')]);
  runtime.refuseGrant = true;
  const { vault } = await authority.open(created.vaultId);
  assert.deepEqual([vault.folders[0].state, vault.folders[0].reason, vault.folders[0].location], ['away', 'no-access', null]);
});

test('a busy engine (429) leaves the folder away as try-again, not as unreadable', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const created = await newVault('Mine', [await folder('One')]);
  runtime.grantFault = () => Response.json({ detail: 'Too many requests.' }, { status: 429 });
  const { vault } = await authority.open(created.vaultId);
  assert.deepEqual([vault.folders[0].state, vault.folders[0].reason, vault.folders[0].location], ['away', 'try-again', null]);
  assert.deepEqual(runtime.cancelled, []);
});

test('a stale device number is refreshed on the same volume and refused on any other', async t => {
  const { authority, make, folder, newVault, runtime, stored, storeFile } = await fixture(t);
  const one = await folder('One');
  const created = await newVault('Mine', [one]);
  const staleDevice = async () => {
    const value = await stored();
    value.vaults[0].folders[0].device = '1';
    await fs.writeFile(storeFile, JSON.stringify(value));
  };
  await staleDevice();
  const real = String((await fs.lstat(one, { bigint: true })).dev);
  const { vault } = await authority.open(created.vaultId);
  assert.equal(vault.folders[0].state, 'available');
  assert.equal(runtime.grants[0].device, real);
  assert.equal((await stored()).vaults[0].folders[0].device, real);
  await staleDevice();
  await authority.close(created.vaultId);
  const other = make({ volumeOf: async () => OTHER_UUID });
  const { vault: refused } = await other.open(created.vaultId);
  assert.deepEqual([refused.folders[0].state, refused.folders[0].reason, refused.folders[0].location], ['away', 'replaced', null]);
  assert.equal((await stored()).vaults[0].folders[0].device, '1');
  // No volume identity to compare (a network share): strict.
  const none = make({ volumeOf: async () => null });
  assert.equal((await none.open(created.vaultId)).vault.folders[0].reason, 'replaced');
  assert.equal(runtime.grants.length, 1);
});

test('the grant pool: 64 folders fit, a 65th is refused, other vaults yield oldest first', async t => {
  const { authority, dialog, folder, newVault, runtime } = await fixture(t);
  const many = await Promise.all(Array.from({ length: 65 }, (_, index) => folder(`F${index}`)));
  const full = await newVault('Full', many.slice(0, 64));
  dialog.paths = [many[64]];
  const { picks: [extra] } = await authority.chooseFolders();
  await assert.rejects(authority.addFolders(full.vaultId, [extra.pick]), /up to 64 folders/);
  const small = await newVault('Small', [await folder('S')]);
  const other = await newVault('Other', [await folder('O')]);
  await authority.open(small.vaultId);
  await authority.open(other.vaultId);
  const opened = await authority.open(full.vaultId);
  assert.deepEqual(opened.released, [small.vaultId, other.vaultId]);
  assert.equal(opened.vault.folders.filter(entry => entry.location).length, 64);
  assert.equal(runtime.live.size, 64);
  // The vault that gave way opens again without a folder prompt, displacing the oldest.
  const before = dialog.opens;
  const back = await authority.open(small.vaultId);
  assert.equal(dialog.opens, before);
  assert.deepEqual(back.released, [full.vaultId]);
  assert.equal(runtime.live.size, 1);
});

test('removing a vault or folder releases its access and touches no file', async t => {
  const { authority, folder, newVault, runtime, stored } = await fixture(t);
  const one = await folder('One'), two = await folder('Two');
  const created = await newVault('Mine', [one, two]);
  const keep = await newVault('Keep', [one]);
  const record = (await stored()).vaults[0].record.path;
  const { vault } = await authority.open(created.vaultId);
  const held = await authority.open(keep.vaultId);
  const before = [await tree(one), await tree(two), await tree(record)];
  assert.deepEqual(await authority.removeFolder(created.vaultId, vault.folders[1].folderId), { removed: true, accessReleased: true });
  assert.deepEqual(runtime.revoked, [vault.folders[1].location.locationId]);
  await assert.rejects(authority.removeFolder(created.vaultId, vault.folders[0].folderId), /at least one folder/);
  assert.deepEqual(await authority.remove(created.vaultId), { removed: true, accessReleased: true });
  assert.deepEqual(runtime.revoked, [vault.folders[1].location.locationId, vault.folders[0].location.locationId]);
  assert.deepEqual([await tree(one), await tree(two), await tree(record)], before);
  assert.deepEqual((await stored()).vaults.map(entry => entry.name), ['Keep']);
  await assert.rejects(authority.open(created.vaultId), /no longer exists/);
  assert.equal(runtime.live.has(held.vault.folders[0].location.locationId), true);
});

test('a failed revocation is retried once and then settled by restarting the engine', async t => {
  let cleared = 0;
  const { authority, folder, newVault, runtime, stored } = await fixture(t, { beforeRestart: async () => { cleared++; } });
  const one = await newVault('One', [await folder('One')]);
  const two = await newVault('Two', [await folder('Two')]);
  const { vault } = await authority.open(one.vaultId);
  const other = await authority.open(two.vaultId);
  // One failure: the retry lands, and nothing restarts.
  runtime.failRevoke = 1;
  assert.deepEqual(await authority.close(one.vaultId), { closed: true, accessReleased: true });
  assert.deepEqual(runtime.revoked, [vault.folders[0].location.locationId]);
  assert.equal(runtime.restarts, 0);
  // Both fail: grants die with the engine, every vault's, so the claim is true.
  runtime.failRevoke = Infinity;
  assert.deepEqual(await authority.remove(two.vaultId), { removed: true, accessReleased: true });
  assert.deepEqual([runtime.restarts, cleared], [1, 1]);
  assert.equal(runtime.live.has(other.vault.folders[0].location.locationId), false);
  assert.deepEqual((await stored()).vaults.map(entry => entry.name), ['One']);
  // Nothing is owed afterwards: the vault opens on the new engine with a new grant.
  runtime.failRevoke = 0;
  assert.ok((await authority.open(one.vaultId)).vault.folders[0].location);
  assert.equal(runtime.restarts, 1);
});

test('access stays reported as held until it is gone, whatever the status says', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const created = await newVault('Mine', [await folder('One'), await folder('Two')]);
  const keep = await newVault('Keep', [await folder('Three')]);
  const { vault } = await authority.open(created.vaultId);
  const [first, second] = vault.folders.map(entry => entry.location.locationId);
  // The stop could not be proven: not 'ready', yet the engine may still hold grants.
  runtime.state = { status: 'error', phase: 'engine-stop' };
  runtime.stuck = true;
  runtime.failRevoke = Infinity;
  runtime.failRestart = true;
  assert.deepEqual(await authority.close(created.vaultId), { closed: true, accessReleased: false });
  // Asking again does not launder it: nothing is held, but both are still owed.
  assert.deepEqual(await authority.close(created.vaultId), { closed: true, accessReleased: false });
  assert.deepEqual(await authority.remove(created.vaultId), { removed: true, accessReleased: false });
  // The engine answers again: they are revoked before the next operation.
  runtime.state = { status: 'ready' };
  runtime.stuck = false;
  runtime.failRevoke = 0;
  runtime.failRestart = false;
  await authority.open(keep.vaultId);
  assert.deepEqual(runtime.revoked, [first, second]);
  assert.equal(runtime.restarts, 0);
});

test('removing one folder reports that folder, and a stale grant that cannot go stops the open', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const one = await folder('One');
  const created = await newVault('Mine', [one, await folder('Two')]);
  const { vault } = await authority.open(created.vaultId);
  runtime.failRevoke = Infinity;
  runtime.failRestart = true;
  assert.deepEqual(await authority.removeFolder(created.vaultId, vault.folders[1].folderId), { removed: true, accessReleased: false });
  await fs.rename(one, `${one}-gone`);
  await fs.mkdir(one);
  await assert.rejects(authority.open(created.vaultId), /no longer trusts/);
});

test('an open whose stale grant forces a restart stops and says so', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const one = await folder('One');
  const created = await newVault('Mine', [one, await folder('Two')]);
  await authority.open(created.vaultId);
  await fs.rename(one, `${one}-gone`);
  await fs.mkdir(one);
  runtime.failRevoke = Infinity;
  await assert.rejects(authority.open(created.vaultId), /restarted its engine/);
  assert.equal(runtime.restarts, 1);
  runtime.failRevoke = 0;
  const { vault } = await authority.open(created.vaultId);
  assert.deepEqual(vault.folders.map(entry => Boolean(entry.location)), [false, true]);
});

test('a restart during reopen stops the open before any grant on the new engine', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const created = await newVault('Mine', [await folder('One'), await folder('Two')]);
  const { vault } = await authority.open(created.vaultId);
  const before = runtime.grants.length;
  // Unlike the swapped folder above, this one still passes main's check: only its location is stale.
  runtime.stale.add(vault.folders[0].location.locationId);
  runtime.failRevoke = Infinity;
  await assert.rejects(authority.open(created.vaultId), /restarted its engine/);
  assert.equal(runtime.restarts, 1);
  assert.equal(runtime.grants.length, before);
  assert.equal(runtime.live.size, 0);
  // Nothing is left untracked: the next open grants both, and closing leaves none live.
  runtime.failRevoke = 0;
  assert.ok((await authority.open(created.vaultId)).vault.folders.every(entry => entry.location));
  assert.equal(runtime.live.size, 2);
  await authority.close(created.vaultId);
  assert.equal(runtime.live.size, 0);
  // An engine replaced from elsewhere during the open, with no release here restarting it.
  const { vault: reopened } = await authority.open(created.vaultId);
  runtime.stale.add(reopened.folders[0].location.locationId);
  const { request } = runtime;
  runtime.request = async route => { runtime.token = 'replaced-elsewhere'; runtime.live.clear(); return request(route); };
  const granted = runtime.grants.length;
  await assert.rejects(authority.open(created.vaultId), /restarted its engine/);
  assert.equal(runtime.grants.length, granted);
  assert.equal(runtime.live.size, 0);
});

test('eviction that cannot free a slot fails the open and reports nothing released', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const many = await Promise.all(Array.from({ length: 64 }, (_, index) => folder(`F${index}`)));
  const full = await newVault('Full', many);
  const small = await newVault('Small', [await folder('S')]);
  await authority.open(small.vaultId);
  const before = runtime.grants.length;
  runtime.failRevoke = Infinity;
  runtime.failRestart = true;
  await assert.rejects(authority.open(full.vaultId), /could not free room/);
  assert.equal(runtime.grants.length, before);
  // A slot held by what could not be released still counts on the next attempt.
  await assert.rejects(authority.open(full.vaultId), /could not free room/);
  // Revocation works again: the stranded grant goes first and the vault opens.
  runtime.failRevoke = 0;
  const opened = await authority.open(full.vaultId);
  assert.deepEqual(opened.released, []);
  assert.equal(opened.vault.folders.filter(entry => entry.location).length, 64);
});

test('every release closes the index: a vault that gives way, a closed window, a closed or removed vault', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const many = await Promise.all(Array.from({ length: 64 }, (_, index) => folder(`F${index}`)));
  const full = await newVault('Full', many);
  const small = await newVault('Small', [await folder('S')]);
  await authority.open(small.vaultId);
  assert.deepEqual([...runtime.indexes], [small.vaultId]);
  const opened = await authority.open(full.vaultId);
  assert.deepEqual(opened.released, [small.vaultId]);
  assert.deepEqual([...runtime.indexes], [full.vaultId], 'The vault that gave way stops being readable through its index.');
  await authority.close(full.vaultId);
  assert.equal(runtime.indexes.size, 0);
  await authority.open(small.vaultId);
  await authority.releaseOwned();
  assert.equal(runtime.indexes.size, 0);
  await authority.open(small.vaultId);
  await authority.remove(small.vaultId);
  assert.equal(runtime.indexes.size, 0);
});

test('an index close that fails is retried, then the engine restarts, and nothing says released until it is', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const created = await newVault('Mine', [await folder('One')]);
  await authority.open(created.vaultId);
  // It fails twice: the restart ends the index with the engine.
  runtime.failIndexClose = Infinity;
  assert.deepEqual(await authority.close(created.vaultId), { closed: true, accessReleased: true });
  assert.equal(runtime.restarts, 1);
  assert.equal(runtime.indexes.size, 0);
  assert.equal(runtime.live.size, 0);

  // Neither the close nor the restart lands: it is owed, and says so.
  runtime.failIndexClose = Infinity;
  await authority.open(created.vaultId);
  runtime.failRestart = true;
  assert.deepEqual(await authority.close(created.vaultId), { closed: true, accessReleased: false });
  assert.deepEqual([...runtime.indexes], [created.vaultId]);
  assert.deepEqual(await authority.close(created.vaultId), { closed: true, accessReleased: false }, 'Asking again does not launder it.');
  // The engine answers again: the next operation settles what was owed.
  runtime.failIndexClose = 0;
  await authority.list();
  assert.deepEqual(await authority.close(created.vaultId), { closed: true, accessReleased: true });
  assert.equal(runtime.indexes.size, 0);
});

test('a vault whose index will not close is not reported as released', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const many = await Promise.all(Array.from({ length: 64 }, (_, index) => folder(`F${index}`)));
  const full = await newVault('Full', many);
  const small = await newVault('Small', [await folder('S')]);
  await authority.open(small.vaultId);
  const grants = runtime.grants.length;
  runtime.failIndexClose = Infinity;
  runtime.failRestart = true;
  await assert.rejects(authority.open(full.vaultId), /could not free room/);
  assert.equal(runtime.grants.length, grants);
  runtime.failIndexClose = 0;
  const opened = await authority.open(full.vaultId);
  assert.deepEqual(opened.released, []);
  assert.equal(opened.vault.folders.filter(entry => entry.location).length, 64);
  assert.deepEqual([...runtime.indexes], [full.vaultId]);
});

test('an index close still owed takes no folder slot', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const many = await Promise.all(Array.from({ length: 64 }, (_, index) => folder(`F${index}`)));
  const full = await newVault('Full', many);
  const gone = await folder('Gone');
  const away = await newVault('Away', [gone]);
  await fs.rm(gone, { recursive: true });
  await authority.open(away.vaultId);
  assert.deepEqual([...runtime.indexes], [away.vaultId]);
  runtime.failIndexClose = Infinity;
  runtime.failRestart = true;
  assert.deepEqual(await authority.close(away.vaultId), { closed: true, accessReleased: false });
  const opened = await authority.open(full.vaultId);
  assert.equal(opened.vault.folders.filter(entry => entry.location).length, 64);
});

test('reopening a vault supersedes a close still owed, so a late retry cannot shut it', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const created = await newVault('Mine', [await folder('One')]);
  const other = await newVault('Other', [await folder('Two')]);
  await authority.open(created.vaultId);
  runtime.failIndexClose = Infinity;
  runtime.failRestart = true;
  await authority.close(created.vaultId);
  await authority.open(created.vaultId);
  runtime.failIndexClose = 0;
  await authority.open(other.vaultId);
  assert.deepEqual([...runtime.indexes].sort(), [created.vaultId, other.vaultId].sort());
});

test('a grant with no certain answer is cancelled by its one-use id; a refusal is not', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const created = await newVault('Mine', [await folder('One')]);
  const opensAway = async () => {
    const { vault } = await authority.open(created.vaultId);
    assert.deepEqual([vault.folders[0].state, vault.folders[0].reason, vault.folders[0].location], ['away', 'no-access', null]);
  };
  runtime.refuseGrant = true;
  await opensAway();
  assert.deepEqual(runtime.cancelled, []);
  runtime.refuseGrant = false;
  const faults = [
    () => { throw new DOMException('The operation timed out.', 'TimeoutError'); },
    () => Response.json({ detail: 'internal' }, { status: 500 }),
    () => new Response('not json'),
    () => Response.json({ locationId: 'not an id' }),
  ];
  for (const fault of faults) { runtime.grantFault = fault; await opensAway(); }
  const ids = runtime.grants.map(grant => grant.operationId);
  assert.ok(ids.every(id => /^[0-9a-f]{32}$/.test(id)));
  assert.equal(new Set(ids).size, faults.length);
  assert.deepEqual(runtime.cancelled, ids);
  assert.equal(runtime.restarts, 0);
  // Not even the cancel lands: the engine is restarted, since the grant may be in it.
  runtime.failCancel = Infinity;
  await assert.rejects(authority.open(created.vaultId), /restarted its engine/);
  assert.equal(runtime.restarts, 1);
  // Nor the restart: the cancel is owed and sent before the next operation.
  runtime.failRestart = true;
  await opensAway();
  const owed = runtime.grants.at(-1).operationId;
  assert.ok(!runtime.cancelled.includes(owed));
  runtime.failCancel = 0;
  runtime.failRestart = false;
  runtime.grantFault = null;
  assert.ok((await authority.open(created.vaultId)).vault.folders[0].location);
  assert.ok(runtime.cancelled.includes(owed));
});

test('a stopped engine has no grants to revoke and vaults still list', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const created = await newVault('Mine', [await folder('One')]);
  await authority.open(created.vaultId);
  runtime.state = { status: 'installed' };
  runtime.failRevoke = Infinity;
  assert.equal((await authority.list()).vaults.length, 1);
  await assert.rejects(authority.open(created.vaultId), /prepare its engine/);
  assert.deepEqual(await authority.remove(created.vaultId), { removed: true, accessReleased: true });
});

test('a task learns where a vault is only while it is open, and never a folder that is away', async t => {
  const { authority, newVault, folder, runtime } = await fixture(t);
  const lectures = await folder('Lectures'), seminars = await folder('Seminars');
  const { vaultId } = await newVault('Tasks', [lectures, seminars]);
  assert.equal(await authority.workPlace(vaultId), null, 'not open yet');
  await authority.open(vaultId);
  assert.deepEqual(authority.opened(), [vaultId]);
  const place = await authority.workPlace(vaultId);
  assert.deepEqual(place.folders.map(entry => entry.path), [lectures, seminars]);
  assert.equal('members' in place, false, 'work is placed only in the folders that are here');
  assert.equal(place.record.path.endsWith('Tasks record'), true);
  await fs.rename(seminars, `${seminars} moved`);
  assert.deepEqual((await authority.workPlace(vaultId)).folders.map(entry => entry.path), [lectures]);
  await fs.rename(place.record.path, `${place.record.path} moved`);
  assert.equal(await authority.workPlace(vaultId), null, 'no record folder, nowhere to write');
  await authority.close(vaultId);
  assert.deepEqual(authority.opened(), []);
  assert.equal(runtime.state.status, 'ready');
});

test('a record read learns every stored folder of an open vault, away or not, and nothing once its record folder is away', async t => {
  const { authority, newVault, folder } = await fixture(t);
  const lectures = await folder('Lectures'), seminars = await folder('Seminars');
  const { vaultId, folders } = await newVault('Records', [lectures, seminars]);
  assert.equal(await authority.recordPlace(vaultId), null, 'not open yet');
  await authority.open(vaultId);
  const ids = folders.map(entry => entry.folderId);
  assert.deepEqual((await authority.recordPlace(vaultId)).members, ids);
  await fs.rename(lectures, `${lectures} moved`);
  await fs.rename(seminars, `${seminars} moved`);
  assert.equal(await authority.workPlace(vaultId), null, 'no folder is here, so no work can be placed');
  const place = await authority.recordPlace(vaultId);
  assert.deepEqual([place.folders, place.members], [[], ids], 'the records of away folders stay readable');
  assert.equal('members' in (await authority.recordPlace(vaultId)), true);
  await fs.rename(place.record.path, `${place.record.path} moved`);
  assert.equal(await authority.recordPlace(vaultId), null, 'no record folder, nothing to read');
});

test('removing, moving or replacing a folder stops tasks first, and access is not reported gone until they have', async t => {
  const { authority, newVault, folder, runtime, dialog } = await fixture(t);
  const lectures = await folder('Lectures'), seminars = await folder('Seminars'), third = await folder('Third');
  const { vaultId, folders } = await newVault('Tasks', [lectures, seminars, third]);
  await authority.open(vaultId);
  const before = (await authority.workPlace(vaultId)).epoch;
  runtime.failTaskRevoke = 2;
  runtime.failRestart = true;
  const first = await authority.removeFolder(vaultId, folders[1].folderId);
  assert.equal(first.accessReleased, false, 'a worker that may still be reading is not reported gone');
  runtime.failRestart = false;
  const second = await authority.removeFolder(vaultId, folders[2].folderId);
  assert.equal(second.accessReleased, true);
  assert.ok(runtime.taskRevoked.length >= 2);
  const after = (await authority.workPlace(vaultId)).epoch;
  assert.ok(after > before, 'a place looked up before the change is now stale');
  assert.equal(runtime.taskRevoked.at(-1).epoch, after);
  dialog.paths = [];
});

test('the teaching example keeps its folder confinement', async t => {
  const { authority, folder, newVault, runtime } = await fixture(t);
  const created = await newVault('Mine', [await folder('One')]);
  runtime.project = { importRoot: '/example' };
  await assert.rejects(authority.open(created.vaultId), /teaching example/);
  assert.equal(runtime.grants.length, 0);
});

test('Local only is on by default; only the person turns it off, in a native question', async t => {
  const { authority, folder, newVault, dialog, stored, make } = await fixture(t);
  const created = await newVault('Housing histories', [await folder('One')]);
  const other = await newVault('Other', [await folder('Two')]);
  assert.equal(await authority.localOnly(created.vaultId), true);
  dialog.answers = [0];
  assert.deepEqual(await authority.setLocalOnly(created.vaultId, false), { vaultId: created.vaultId, localOnly: true });
  assert.equal(dialog.asked.at(-1).message, 'Turn off Local only for Housing histories?');
  assert.deepEqual([dialog.asked.at(-1).defaultId, dialog.asked.at(-1).cancelId], [0, 0]);
  assert.equal(await authority.localOnly(created.vaultId), true);
  dialog.answers = [1];
  assert.deepEqual(await authority.setLocalOnly(created.vaultId, false), { vaultId: created.vaultId, localOnly: false });
  assert.equal(await make().localOnly(created.vaultId), false);
  assert.equal(await authority.localOnly(other.vaultId), true);
  // Back on is one call and asks nothing.
  const asked = dialog.asked.length;
  await authority.setLocalOnly(created.vaultId, true);
  assert.equal(dialog.asked.length, asked);
  assert.equal((await stored()).vaults.find(vault => vault.id === created.vaultId).localOnly, true);
  await assert.rejects(authority.setLocalOnly(created.vaultId, 'no'), /Local only/);
  // No dialog available, an unknown vault, or an unreadable store: Local only.
  const noDialog = make({ dialog: null });
  await assert.rejects(noDialog.setLocalOnly(created.vaultId, false), /unavailable/);
  assert.equal(await authority.localOnly('f'.repeat(32)), true);
  assert.equal(await authority.localOnly('not an id'), true);
});

test('the record folder is stored, re-checked and never inside a vault folder', async t => {
  const { authority, dialog, folder, stored, base, runtime } = await fixture(t);
  const one = await folder('One');
  dialog.paths = [one];
  const { picks: [first] } = await authority.chooseFolders();
  const { suggestion } = await authority.suggestRecordFolder('Carer/study', [first.pick]);
  assert.equal(suggestion.name, 'Carer-study record');
  assert.equal(suggestion.displayPath, displayedPath(path.join(base, 'home', 'Carer-study record')));
  await assert.rejects(fs.lstat(path.join(base, 'home', 'Carer-study record')), { code: 'ENOENT' });
  // Inside a folder: refused with its message.
  const within = path.join(one, 'record');
  await fs.mkdir(within);
  dialog.paths = [within];
  const inner = await authority.chooseRecordFolder();
  await assert.rejects(authority.create('Carer study', [first.pick], inner.pick), /cannot be inside/);
  await assert.rejects(fs.lstat(path.join(base, 'home', 'Carer study record')), { code: 'ENOENT' });
  // The picks survive a refusal; the suggestion is made when the vault is created.
  const created = await authority.create('Carer study', [first.pick], suggestion.pick);
  const made = path.join(base, 'home', 'Carer-study record');
  assert.deepEqual(await fs.readdir(made), []);
  assert.equal(await authority.recordLocation(created.vaultId), made);
  // Adding a folder that contains the record folder is refused too.
  dialog.paths = [path.join(base, 'home')];
  const { picks: [around] } = await authority.chooseFolders();
  await assert.rejects(authority.addFolders(created.vaultId, [around.pick]), /cannot be inside/);
  // Record folder away: the vault opens and says so.
  await fs.rm(made, { recursive: true });
  const { vault } = await authority.open(created.vaultId);
  assert.deepEqual([vault.record.state, vault.record.reason], ['away', 'moved']);
  assert.ok(vault.folders[0].location);
  assert.equal(await authority.recordLocation(created.vaultId), null);
  assert.equal(runtime.grants.filter(grant => grant.path === made).length, 0);
  // Change…: a new native choice, stored with its identity.
  const next = await folder('Elsewhere record');
  dialog.paths = [next];
  const changed = await authority.chooseRecordFolder();
  const after = await authority.setRecordFolder(created.vaultId, changed.pick);
  assert.equal(after.record.state, 'available');
  assert.equal((await stored()).vaults[0].record.path, next);
});

test('a suggestion authorises only creating an absent folder in the parent it verified', async t => {
  const { authority, dialog, folder, base, newVault, runtime } = await fixture(t);
  const existing = path.join(base, 'home', 'Taken record');
  await fs.mkdir(existing, { recursive: true });
  await fs.writeFile(path.join(existing, 'theirs.txt'), 'kept');
  dialog.paths = [await folder('One')];
  const { picks: [one] } = await authority.chooseFolders();
  // Something is there: it is named, not tokenised. A link or a file at that name counts too.
  const answer = await authority.suggestRecordFolder('Taken', [one.pick]);
  assert.equal(answer.suggestion, null);
  assert.deepEqual([answer.existing.name, answer.existing.displayPath], ['Taken record', displayedPath(existing)]);
  await fs.symlink(path.join(base, 'home'), path.join(base, 'home', 'Linked record'));
  assert.equal((await authority.suggestRecordFolder('Linked', [one.pick])).existing.name, 'Linked record');
  // Adopting it takes the native chooser.
  dialog.paths = [existing];
  const chosen = await authority.chooseRecordFolder();
  const created = await authority.create('Taken', [one.pick], chosen.pick);
  assert.equal(created.record.name, 'Taken record');
  assert.deepEqual(await fs.readdir(existing), ['theirs.txt']);
  // Free when suggested, taken by Create: the mkdir refuses and adopts nothing.
  dialog.paths = [await folder('Two')];
  const { picks: [two] } = await authority.chooseFolders();
  const { suggestion } = await authority.suggestRecordFolder('Raced', [two.pick]);
  const raced = path.join(base, 'home', 'Raced record');
  await fs.mkdir(raced);
  await assert.rejects(authority.create('Raced', [two.pick], suggestion.pick), /could not use that record folder/);
  // The parent the suggestion verified was swapped: nothing is made in the stand-in.
  const mine = await newVault('Mine', [await folder('Three')]);
  const inner = await folder('sub/Four');
  dialog.paths = [inner];
  const { picks: [four] } = await authority.chooseFolders();
  const moved = await authority.suggestRecordFolder('Moved', [four.pick]);
  const parent = path.dirname(inner);
  await fs.rename(parent, `${parent}-old`);
  await fs.mkdir(parent);
  await assert.rejects(authority.setRecordFolder(mine.vaultId, moved.suggestion.pick), /could not use that record folder/);
  assert.deepEqual(await fs.readdir(parent), []);
  assert.equal(runtime.grants.length, 0);
});

test('each folder pick has one outstanding suggestion, which dies with the pick', async t => {
  const { authority, dialog, folder, make, base } = await fixture(t);
  const one = await folder('One');
  dialog.paths = [one];
  const { picks: [first] } = await authority.chooseFolders();
  const old = await authority.suggestRecordFolder('First', [first.pick]);
  const next = await authority.suggestRecordFolder('Second', [first.pick]);
  await assert.rejects(authority.create('First', [first.pick], old.suggestion.pick), /Choose the folder again/);
  // An answer without a token invalidates the last one as well.
  await fs.mkdir(path.join(base, 'home', 'Third record'));
  assert.equal((await authority.suggestRecordFolder('Third', [first.pick])).suggestion, null);
  await assert.rejects(authority.create('Second', [first.pick], next.suggestion.pick), /Choose the folder again/);
  // Consumed: a vault made from this folder pick ends its suggestion.
  const kept = await authority.suggestRecordFolder('Kept', [first.pick]);
  dialog.paths = [await folder('Elsewhere record')];
  const other = await authority.chooseRecordFolder();
  const created = await authority.create('Vault', [first.pick], other.pick);
  await assert.rejects(authority.setRecordFolder(created.vaultId, kept.suggestion.pick), /Choose the folder again/);
  await assert.rejects(fs.lstat(path.join(base, 'home', 'Kept record')), { code: 'ENOENT' });
  // Abandoned: pushed out of the pick limit by later choices, the suggestion goes with it.
  dialog.paths = [await folder('Two')];
  const { picks: [two] } = await authority.chooseFolders();
  const abandoned = await authority.suggestRecordFolder('Lost', [two.pick]);
  const three = await folder('Three');
  for (let index = 0; index < 128; index++) { dialog.paths = [three]; await authority.chooseFolders(); }
  await assert.rejects(authority.setRecordFolder(created.vaultId, abandoned.suggestion.pick), /Choose the folder again/);
  // A page that goes takes them all.
  const fresh = make();
  dialog.paths = [three];
  const { picks: [four] } = await fresh.chooseFolders();
  const gone = await fresh.suggestRecordFolder('Gone', [four.pick]);
  await fresh.releaseOwned();
  await assert.rejects(fresh.setRecordFolder(created.vaultId, gone.suggestion.pick), /Choose the folder again/);
});

test('a made record folder is checked after creation and rolled back only by identity', async t => {
  const { authority, dialog, folder, base, stored } = await fixture(t);
  const directories = { lstat: fs.lstat.bind(fs), mkdir: fs.mkdir.bind(fs), rename: fs.rename.bind(fs) };
  const standIn = async target => { await directories.rename(target, `${target}-made`); await directories.mkdir(target); };
  const suggest = async name => {
    dialog.paths = [await folder(`${name} source`)];
    const { picks: [pick] } = await authority.chooseFolders();
    return { pick, suggestion: (await authority.suggestRecordFolder(name, [pick.pick])).suggestion, target: path.join(base, 'home', `${name} record`) };
  };
  // Swapped between the mkdir and the check: refused, and the stand-in is not removed.
  const swapped = await suggest('Swapped');
  let done = false;
  const lstat = t.mock.method(fs, 'lstat', async (target, options) => {
    const seen = await directories.lstat(target, options);
    if (target === swapped.target && options?.bigint && !done) { done = true; await standIn(target); }
    return seen;
  });
  await assert.rejects(authority.create('Swapped', [swapped.pick.pick], swapped.suggestion.pick), /could not use that record folder/);
  lstat.mock.restore();
  assert.equal(done, true);
  await directories.lstat(swapped.target);
  // A store that cannot be written removes what was made, and only that.
  const failing = await suggest('Failing');
  const refuseRename = t.mock.method(fs, 'rename', async () => { throw new Error('full'); });
  await assert.rejects(authority.create('Failing', [failing.pick.pick], failing.suggestion.pick), /could not be saved/);
  refuseRename.mock.restore();
  await assert.rejects(directories.lstat(failing.target), { code: 'ENOENT' });
  const replaced = await suggest('Replaced');
  const swapAtWrite = t.mock.method(fs, 'rename', async () => { await standIn(replaced.target); throw new Error('full'); });
  await assert.rejects(authority.create('Replaced', [replaced.pick.pick], replaced.suggestion.pick), /could not be saved/);
  swapAtWrite.mock.restore();
  await directories.lstat(replaced.target);
  assert.deepEqual((await authority.list()).vaults, []);
  assert.equal((await stored().catch(() => ({ vaults: [] }))).vaults.length, 0);
});

test('a failure after the rename is committed: nothing is undone and durability is flagged', async t => {
  const { authority, dialog, folder, base, newVault, runtime, stored, storeFile } = await fixture(t);
  const one = await folder('One');
  const created = await newVault('Mine', [one, await folder('Two')]);
  const { vault } = await authority.open(created.vaultId);
  const open = fs.open.bind(fs);
  const flushFails = t.mock.method(fs, 'open', async (target, ...rest) => {
    if (target === path.dirname(storeFile)) throw new Error('EIO');
    return open(target, ...rest);
  });
  assert.deepEqual(await authority.rename(created.vaultId, 'Renamed'), { vaultId: created.vaultId, name: 'Renamed', durabilityUnconfirmed: true });
  assert.equal((await stored()).vaults[0].name, 'Renamed');
  // Removal still releases access: it is off the disk, so its grant must not outlive it.
  assert.deepEqual(await authority.removeFolder(created.vaultId, vault.folders[1].folderId), { removed: true, accessReleased: true, durabilityUnconfirmed: true });
  assert.deepEqual(runtime.revoked, [vault.folders[1].location.locationId]);
  // Create keeps the record folder the stored vault now names.
  dialog.paths = [await folder('Three')];
  const { picks: [three] } = await authority.chooseFolders();
  const { suggestion } = await authority.suggestRecordFolder('Second', [three.pick]);
  const second = await authority.create('Second', [three.pick], suggestion.pick);
  assert.equal(second.durabilityUnconfirmed, true);
  await fs.lstat(path.join(base, 'home', 'Second record'));
  assert.deepEqual(await authority.remove(created.vaultId), { removed: true, accessReleased: true, durabilityUnconfirmed: true });
  flushFails.mock.restore();
  assert.equal((await authority.rename(second.vaultId, 'Again')).durabilityUnconfirmed, undefined);
});

test('the stored UUID is compared on every open, and only a failed lookup falls back', { timeout: 15_000 }, async t => {
  // The no-answer case must let the real unreferenced lookup deadline fire.
  const keepAlive = setInterval(() => {}, 60_000);
  t.after(() => clearInterval(keepAlive));
  const { make, folder, newVault, runtime, stored, storeFile } = await fixture(t);
  const created = await newVault('Mine', [await folder('One')]);
  // Same device, same inode, another volume (a reformatted or cloned disk).
  const other = make({ volumeOf: async () => OTHER_UUID });
  const refused = await other.open(created.vaultId);
  assert.deepEqual([refused.vault.folders[0].reason, refused.vault.folders[0].location], ['replaced', null]);
  assert.equal(runtime.grants.length, 0);
  assert.deepEqual([(await other.list()).vaults[0].folders[0].state], ['available']);
  // No answer from the lookup, by refusal, by a throw or by never returning: device and inode decide.
  for (const volumeOf of [async () => null, async () => { throw new Error('diskutil'); }, () => new Promise(() => {})]) {
    const fallback = make({ volumeOf });
    assert.ok((await fallback.open(created.vaultId)).vault.folders[0].location);
    await fallback.close(created.vaultId);
  }
  const value = await stored();
  value.vaults[0].folders[0].device = '1';
  await fs.writeFile(storeFile, JSON.stringify(value));
  assert.equal((await make({ volumeOf: async () => null }).open(created.vaultId)).vault.folders[0].reason, 'replaced');
  // The list compares identity only, so it starts no disk lookup while the device is unchanged.
  let lookups = 0;
  await fs.writeFile(storeFile, JSON.stringify({ ...value, vaults: [{ ...value.vaults[0], folders: [{ ...value.vaults[0].folders[0], device: String((await fs.lstat(value.vaults[0].folders[0].path, { bigint: true })).dev) }] }] }));
  await make({ volumeOf: async () => { lookups++; return UUID; } }).list();
  assert.equal(lookups, 0);
});

test('names are unique and a damaged store is refused, never overwritten', async t => {
  const { authority, folder, newVault, storeFile, stored, dialog } = await fixture(t);
  const created = await newVault('AI talks 2026', [await folder('One')]);
  dialog.paths = [await folder('Two')];
  const { picks: [two] } = await authority.chooseFolders();
  const { suggestion } = await authority.suggestRecordFolder('Second', [two.pick]);
  await assert.rejects(authority.create('ai TALKS 2026', [two.pick], suggestion.pick), /You already have a vault called ai TALKS 2026/);
  await assert.rejects(authority.rename(created.vaultId, '   '), /Give the vault a name/);
  assert.deepEqual(await authority.rename(created.vaultId, 'Talks'), { vaultId: created.vaultId, name: 'Talks' });
  const good = await fs.readFile(storeFile, 'utf8');
  const refuses = async text => {
    await fs.writeFile(storeFile, text);
    await assert.rejects(authority.list(), /could not be read/);
    await assert.rejects(authority.rename(created.vaultId, 'New'), /could not be read/);
    assert.equal(await fs.readFile(storeFile, 'utf8'), text);
  };
  await refuses('{ not json');
  const value = JSON.parse(good);
  await refuses(JSON.stringify({ ...value, schemaVersion: 2 }));
  await refuses(JSON.stringify({ ...value, vaults: [{ ...value.vaults[0], localOnly: 'false' }] }));
  await refuses(JSON.stringify({ ...value, vaults: [{ ...value.vaults[0], extra: 1 }] }));
  await refuses(JSON.stringify({ ...value, vaults: [{ ...value.vaults[0], folders: [{ ...value.vaults[0].folders[0], path: '/a/../etc' }] }] }));
  await refuses(JSON.stringify({ ...value, vaults: [{ ...value.vaults[0], folders: [] }] }));
  // Every field by type: null is not a name, and a regular expression would coerce the rest.
  const entry = value.vaults[0], first = entry.folders[0];
  await refuses(JSON.stringify({ ...value, vaults: [{ ...entry, name: null }] }));
  await refuses(JSON.stringify({ ...value, vaults: [{ ...entry, name: ' Talks ' }] }));
  await refuses(JSON.stringify({ ...value, vaults: [{ ...entry, id: [entry.id] }] }));
  await refuses(JSON.stringify({ ...value, vaults: [{ ...entry, folders: [{ ...first, id: [first.id] }] }] }));
  await refuses(JSON.stringify({ ...value, vaults: [{ ...entry, folders: [{ ...first, device: 16777220 }] }] }));
  await refuses(JSON.stringify({ ...value, vaults: [{ ...entry, folders: [{ ...first, inode: [first.inode] }] }] }));
  await refuses(JSON.stringify({ ...value, vaults: [{ ...entry, record: { ...entry.record, device: 16777220 } }] }));
  await refuses(JSON.stringify({ ...value, vaults: [{ ...entry, record: { ...entry.record, volume: [UUID] } }] }));
  // A store that is a link is refused without being read through.
  await fs.rm(storeFile);
  await fs.symlink('/etc/hosts', storeFile);
  await assert.rejects(authority.list(), /could not be read/);
  await fs.rm(storeFile);
  await fs.writeFile(storeFile, good);
  assert.equal((await stored()).vaults[0].name, 'Talks');
  // A write that cannot finish leaves the old store whole and no temporary file.
  const directory = path.dirname(storeFile);
  await fs.chmod(directory, 0o500);
  await assert.rejects(authority.rename(created.vaultId, 'Newer'), /could not be saved/);
  await fs.chmod(directory, 0o700);
  assert.equal(await fs.readFile(storeFile, 'utf8'), good);
  assert.deepEqual(await fs.readdir(directory), ['vaults.json']);
});

test('the window verbs carry fixed argument counts and are out of the headless broker', async t => {
  const { authority } = await fixture(t);
  const { installVaultIpc } = await vaults();
  const { BROWSE_ACTIONS } = await import('../mediawell-browse.mjs');
  const { CONTENT_ACTIONS } = await import('../mediawell-content.mjs');
  const handlers = new Map();
  const channels = installVaultIpc({ ipcMain: { handle: (channel, work) => handlers.set(channel, work) }, validateMain: event => assert.equal(event, 'trusted'), authority });
  assert.ok(channels.every(channel => handlers.has(channel)));
  assert.ok(![...BROWSE_ACTIONS, ...CONTENT_ACTIONS].some(action => /vault/i.test(action)));
  assert.throws(() => handlers.get('mediawell:vault-list')('other'), assert.AssertionError);
  assert.throws(() => handlers.get('mediawell:vault-chooseFolders')('trusted', '/etc'), /Invalid vault request/);
  assert.throws(() => handlers.get('mediawell:vault-open')('trusted', '/etc', 'extra'), /Invalid vault request/);
  await assert.rejects(handlers.get('mediawell:vault-open')('trusted', '/etc'), /issued by MultiWell/);
  assert.deepEqual(await handlers.get('mediawell:vault-list')('trusted'), { vaults: [] });
});

test('real engine: nine remembered folders open, links stay out and a swap is refused', { skip: skipReal, timeout: 120_000 }, async t => {
  const base = path.join(root, '.build/repairs');
  await fs.mkdir(base, { recursive: true, mode: 0o700 });
  const dir = await fs.mkdtemp(path.join(base, 'vaults-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const name of ['r/engine/web/dist', 'home', 'tmp', 'pycache', 'trees', 'support']) await fs.mkdir(path.join(dir, name), { recursive: true });
  const resources = path.join(dir, 'r');
  await fs.symlink(BUNDLED, path.join(resources, 'runtime'));
  await fs.symlink(path.join(root, 'rag_worker'), path.join(resources, 'engine/rag_worker'));
  await fs.copyFile(path.join(root, 'desktop/resources/engine/requirements-desktop.txt'), path.join(resources, 'engine/requirements-desktop.txt'));
  await fs.writeFile(path.join(resources, 'engine/web/dist/index.html'), '<!doctype html><title>MediaWell</title>');
  const runtime = new ArchiveRuntime({ resources, support: path.join(dir, 's'), version: 'vaults-e2e',
    spawnProcess: (executable, args, options) => spawn(executable, /python/.test(executable) ? ['-B', ...args] : args,
      { ...options, env: { ...options.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONPYCACHEPREFIX: path.join(dir, 'pycache'), HOME: path.join(dir, 'home'), TMPDIR: path.join(dir, 'tmp') } }) });
  t.after(() => runtime.close().catch(() => {}));
  await runtime.initialise();
  await runtime.start();
  assert.equal(runtime.state.status, 'ready', JSON.stringify(runtime.state));
  const secret = path.join(dir, 'trees-outside');
  await fs.mkdir(secret);
  await fs.writeFile(path.join(secret, 'secret.txt'), 'not chosen');
  const folders = [];
  for (let index = 0; index < 9; index++) {
    const folder = path.join(dir, 'trees', `f${index}`);
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, 'one.txt'), 'kept');
    await fs.symlink(path.join(secret, 'secret.txt'), path.join(folder, 'link.txt'));
    await fs.symlink(secret, path.join(folder, 'linked'));
    folders.push(folder);
  }
  const { createVaultAuthority } = await vaults();
  const dialog = { paths: [], async showOpenDialog() { return { canceled: false, filePaths: dialog.paths.splice(0) }; } };
  const authority = createVaultAuthority({ runtime, support: path.join(dir, 'support'), dialog, volumeOf: async () => null });
  dialog.paths = [...folders];
  const { picks } = await authority.chooseFolders();
  const tokens = picks.map(entry => entry.pick);
  const { suggestion } = await authority.suggestRecordFolder('Nine', tokens);
  const created = await authority.create('Nine', tokens, suggestion.pick);
  const opened = await authority.open(created.vaultId);
  const locations = opened.vault.folders.map(entry => entry.location?.locationId);
  assert.equal(locations.filter(Boolean).length, 9);
  const json = async route => (await runtime.request(route)).json();
  let page;
  for (let i = 0; i < 300; i++) { page = await json(`/api/browse/locations/${locations[0]}/items?limit=250`); if (page.inventoryComplete) break; await new Promise(done => setTimeout(done, 10)); }
  assert.deepEqual(page.items.map(row => row.name), ['one.txt']);
  // Nine vault grants leave the window's eight free.
  const { checkedBrowseRoot } = await import('../mediawell-browse.mjs');
  const extra = path.join(dir, 'trees', 'window');
  await fs.mkdir(extra);
  const windowGrant = await runtime.browseControl('grant', await checkedBrowseRoot(extra));
  assert.equal(windowGrant.status, 200);
  // A page-side caller with the ordinary engine credential still cannot grant into the pool.
  const ordinary = await fetch(`${runtime.origin}/api/browse-control/grant`, { method: 'POST', headers: { Authorization: `Bearer ${runtime.token}`, Origin: runtime.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: secret, device: '1', inode: '1', pool: 'vault' }) });
  assert.equal(ordinary.status, 403);
  // Swapped under a live grant: the bound folder refuses, and open does not grant the stand-in.
  await fs.rename(folders[0], `${folders[0]}-gone`);
  await fs.symlink(secret, folders[0]);
  assert.equal((await json(`/api/browse/locations/${locations[0]}/availability`)).root, 'unavailable');
  const again = await authority.open(created.vaultId);
  assert.deepEqual([again.vault.folders[0].state, again.vault.folders[0].reason, again.vault.folders[0].location], ['away', 'replaced', null]);
  assert.equal((await runtime.request(`/api/browse/locations/${locations[0]}`)).status, 404);
  assert.equal(again.vault.folders[1].location.locationId, locations[1]);
  // The engine itself refuses the old identity at the swapped path if main were ever wrong.
  const stale = (await JSON.parse(await fs.readFile(path.join(dir, 'support/vaults/vaults.json'), 'utf8'))).vaults[0].folders[0];
  const direct = await runtime.browseControl('grant', { path: stale.path, device: stale.device, inode: stale.inode, pool: 'vault', operationId: '0'.repeat(32) });
  assert.equal(direct.status, 409);
  assert.deepEqual((await authority.remove(created.vaultId)).accessReleased, true);
  assert.equal((await runtime.request(`/api/browse/locations/${locations[1]}`)).status, 404);
  assert.equal(await fs.readFile(path.join(secret, 'secret.txt'), 'utf8'), 'not chosen');
});

test('a locked vault stays Local only, keyed on its id, and no verb lifts the lock', async t => {
  const { authority, folder, newVault, dialog, stored, make, storeFile, support } = await fixture(t);
  const name = 'Not the name that matters';
  const locked = await newVault(name, [await folder('One')]);
  const other = await newVault('CARE', [await folder('Two')]);
  const { lockLocalOnly } = await vaults();
  assert.equal((await lockLocalOnly(support, locked.vaultId)).localOnlyLocked, true);

  dialog.answers.push(1, 1, 1);
  await assert.rejects(authority.setLocalOnly(locked.vaultId, false), /stays Local only/);
  await assert.rejects(make().setLocalOnly(locked.vaultId, false), /stays Local only/);
  assert.equal(await authority.localOnly(locked.vaultId), true);
  const { modelAccess } = await import('../mediawell-model-keys.mjs');
  const pagePolicy = modelAccess({ vaults: authority });
  assert.deepEqual(await pagePolicy(locked.vaultId, 'read-text-policy'), { localOnly: true, services: [] });
  // A rename changes nothing, and a vault merely called CARE is not locked.
  await authority.rename(locked.vaultId, 'Renamed');
  await assert.rejects(authority.setLocalOnly(locked.vaultId, false), /stays Local only/);
  assert.deepEqual(await authority.setLocalOnly(other.vaultId, false), { vaultId: other.vaultId, localOnly: false });
  assert.deepEqual(await authority.setLocalOnly(locked.vaultId, true), { vaultId: locked.vaultId, localOnly: true });

  const entry = (await stored()).vaults.find(vault => vault.id === locked.vaultId);
  assert.deepEqual([entry.localOnly, entry.localOnlyLocked], [true, true]);
  assert.equal((await authority.list()).vaults.find(vault => vault.vaultId === locked.vaultId).localOnlyLocked, true);
  assert.equal(Object.hasOwn((await authority.list()).vaults.find(vault => vault.vaultId === other.vaultId), 'localOnlyLocked'), false);

  // The credentialless grant has the same vault policy and a revision that cannot outlive revocation.
  await authority.open(other.vaultId);
  const allowed = await pagePolicy(other.vaultId, 'read-text-policy');
  assert.equal(allowed.localOnly, false);
  assert.ok(allowed.revision);
  await authority.setLocalOnly(other.vaultId, true);
  assert.deepEqual(await pagePolicy(other.vaultId, 'read-text-policy'), { localOnly: true, services: [] });
  await authority.setLocalOnly(other.vaultId, false);
  assert.notEqual((await pagePolicy(other.vaultId, 'read-text-policy')).revision, allowed.revision);

  // Locking a vault with Local only off turns it on, and a store that says otherwise is refused whole.
  await lockLocalOnly(support, other.vaultId);
  assert.equal(await authority.localOnly(other.vaultId), true);
  const value = JSON.parse(await fs.readFile(storeFile, 'utf8'));
  for (const bad of [{ localOnly: false }, { localOnlyLocked: false }, { localOnlyLocked: 'yes' }]) {
    await fs.writeFile(storeFile, JSON.stringify({ ...value, vaults: value.vaults.map(vault => vault.id === locked.vaultId ? { ...vault, ...bad } : vault) }));
    await assert.rejects(authority.list(), /could not be read/);
  }
  await fs.writeFile(storeFile, JSON.stringify(value));
  await assert.rejects(lockLocalOnly(support, 'not an id'), /identifier/);
  await assert.rejects(lockLocalOnly(support, 'f'.repeat(32)), /no longer exists/);
  assert.equal(Object.hasOwn(authority, 'lockLocalOnly'), false);
});

test('the person\'s command locks by id, needs the app closed, and offers no undo', async t => {
  const { spawnSync } = require('node:child_process');
  const { folder, newVault, stored, support } = await fixture(t);
  const { vaultId } = await newVault('Made up', [await folder('One')]);
  const env = { ...process.env, MEDIAWELL_SUPPORT: support };
  delete env.ELECTRON_RUN_AS_NODE;
  const cli = (...args) => spawnSync(process.execPath, ['desktop/mediawell-cli.mjs', 'vault', ...args], { cwd: root, env, encoding: 'utf8' });
  const locked = () => stored().then(store => store.vaults[0].localOnlyLocked === true);

  assert.match(cli('lock-local-only', vaultId).stderr, /Quit MultiWell/);
  assert.match(cli('lock-local-only', '--app-is-closed').stderr, /Use: mediawell/);
  assert.match(cli('unlock-local-only', vaultId, '--app-is-closed').stderr, /could not complete/);
  assert.match(cli('lock-local-only', 'f'.repeat(32), '--app-is-closed').stderr, /no longer exists/);
  await fs.mkdir(path.join(support, 'browser'), { recursive: true });
  await fs.symlink(`made-up-host-${process.pid}`, path.join(support, 'browser/SingletonLock'));
  assert.match(cli('lock-local-only', vaultId, '--app-is-closed').stderr, /appears to be running/);
  assert.equal(await locked(), false);
  await fs.rm(path.join(support, 'browser/SingletonLock'));

  const done = cli('lock-local-only', vaultId, '--app-is-closed');
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(JSON.parse(done.stdout), { vaultId, name: 'Made up', localOnly: true, localOnlyLocked: true });
  assert.equal(await locked(), true);
});

test('once Local only reports on, the vault\'s worker has stopped and no key can be had', async t => {
  const { modelAccess } = await import('../mediawell-model-keys.mjs');
  const { authority, folder, newVault, dialog, runtime, make } = await fixture(t);
  const { vaultId } = await newVault('Made up', [await folder('One')]);
  dialog.answers.push(1);
  await authority.setLocalOnly(vaultId, false);
  assert.deepEqual(runtime.taskRevoked, [], 'turning it off stops nothing');

  // The stop comes after the save and before the answer.
  let saved = null;
  const revoke = runtime.browseControl;
  runtime.browseControl = async (operation, body) => {
    if (operation === 'task-revoke') saved = await make().localOnly(vaultId);
    return revoke.call(runtime, operation, body);
  };
  assert.deepEqual(await authority.setLocalOnly(vaultId, true), { vaultId, localOnly: true });
  assert.equal(saved, true);
  assert.deepEqual(runtime.taskRevoked.map(entry => entry.vaultId), [vaultId]);
  const place = runtime.taskRevoked[0].epoch;
  await authority.setLocalOnly(vaultId, true);
  assert.equal(runtime.taskRevoked.length, 1, 'already on: a local run is left alone');

  // The key being read while the setting comes on: the answer carries none.
  dialog.answers.push(1);
  await authority.setLocalOnly(vaultId, false);
  let release, reading;
  const read = new Promise(resolve => { reading = resolve; });
  const keys = { has: async () => true, get: () => { reading(); return new Promise(resolve => { release = () => resolve('sk-made-up-marker'); }); } };
  const asked = modelAccess({ keys, vaults: authority })(vaultId, 'openai');
  await read;
  await authority.setLocalOnly(vaultId, true);
  release();
  assert.deepEqual(await asked, { localOnly: true, services: ['openai'] });
  assert.ok(runtime.taskRevoked.at(-1).epoch > place);
});

// Attempts already under way finish in their own time, so these look until the thing has happened.
async function until(done) {
  for (let tries = 0; tries < 400; tries++) {
    if (await done()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('it did not happen');
}

test('a stop that fails still saves the setting, says so, and stays owed', async t => {
  const { modelAccess } = await import('../mediawell-model-keys.mjs');
  const { authority, folder, newVault, dialog, runtime } = await fixture(t);
  const { vaultId } = await newVault('Made up', [await folder('One')]);
  dialog.answers.push(1);
  await authority.setLocalOnly(vaultId, false);
  runtime.failTaskRevoke = 1000;
  runtime.failRestart = true;
  const shown = dialog.asked.length;
  assert.deepEqual(await authority.setLocalOnly(vaultId, true), { vaultId, localOnly: true, stopFailed: true });
  assert.equal(await authority.localOnly(vaultId), true);
  await until(() => dialog.asked.length > shown);
  const warning = dialog.asked.at(-1);
  assert.equal(dialog.asked.length, shown + 1);
  assert.match(warning.message, /could not stop the work running in Made up/);
  assert.match(warning.detail, /cannot be recalled/);

  // A second on does not report success, and off cannot bring a key back while the stop is owed.
  assert.equal((await authority.setLocalOnly(vaultId, true)).stopFailed, true);
  await until(() => dialog.asked.length > shown + 1);
  dialog.answers.push(1);
  await authority.setLocalOnly(vaultId, false);
  assert.equal(await authority.localOnly(vaultId), true, 'no key for this vault meanwhile');
  const access = modelAccess({ keys: { has: async () => true, get: async () => 'sk-made-up-marker' }, vaults: authority });
  assert.equal((await access(vaultId, 'openai')).key, undefined);

  // The next request carries the stop, and when it lands the setting is what was saved.
  const asked = runtime.taskRevoked.length;
  runtime.failTaskRevoke = 0;
  await until(async () => { await authority.list(); return runtime.taskRevoked.length > asked; });
  await until(async () => !await authority.localOnly(vaultId));
  assert.equal((await access(vaultId, 'openai')).key, 'sk-made-up-marker');
});

test('each ask for a key retries a stop that is owed', async t => {
  const { authority, folder, newVault, dialog, runtime } = await fixture(t);
  const { vaultId } = await newVault('Made up', [await folder('One')]);
  dialog.answers.push(1);
  await authority.setLocalOnly(vaultId, false);
  runtime.failTaskRevoke = 1000;
  runtime.failRestart = true;
  await authority.setLocalOnly(vaultId, true);
  runtime.failTaskRevoke = 0;
  await until(async () => { assert.equal(await authority.localOnly(vaultId), true); return runtime.taskRevoked.length >= 1; });
});

test('the lock is not among the window\'s verbs', async () => {
  const { installVaultIpc } = await vaults();
  const channels = installVaultIpc({ ipcMain: { handle: () => {} }, validateMain: () => {}, authority: {} });
  assert.equal(channels.some(channel => /lock/i.test(channel)), false);
});
