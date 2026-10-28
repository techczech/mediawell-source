'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { buildMediaWellRuntimeCatalog, planMediaWellRuntime } = require('../mediawell-runtime-planner.cjs');
const { scanMediaWellRuntimeCandidates } = require('../mediawell-runtime-inventory.cjs');
const manifest = require('../../desktop-runtime/manifest-mediawell-runtime-groups.json');
const models = require('../../docs/design/2026-10-26-mediawell-runtime-setup/spec-mediawell-runtime-groups.json').models;
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
const copy = x => structuredClone(x);
const catalog = () => buildMediaWellRuntimeCatalog({ manifest, models, engineContract: 'archive-search/1' });
const computer = () => ({ os: 'darwin', architecture: 'arm64', osVersion: '26.5', pythonAbi: 'cp312', backends: ['cpu', 'mlx'], memoryBytes: 123456789, memoryPressure: 'normal', libraryAvailable: true });
const disk = () => ({ destinationRootId: 'owned', writable: true, freeBytes: 10000000000, retainedActiveBytes: 500, scratchBytes: 0, allocationOverheadBytes: 0 });
const input = (roles = [], destinations = {}) => ({ catalog: catalog(), roles, destinations, inventory: { catalogId: catalog().id, entries: [] }, computer: computer(), disk: disk() });
const plan = (roles = [], destinations = {}) => planMediaWellRuntime(input(roles, destinations));
const local = { provider: 'local' };
const worker = role => ({ provider: 'worker', endpointIdentity: 'worker-selected', authorityRevision: 'settings-3', consent: true, verification: { state: 'verified', authorityRevision: 'settings-3', endpointIdentity: 'worker-selected', protocol: 'archive-search/1', dimensions: 768, roles: [role], models: { [role]: { repo: models[role].repo, revision: models[role].revision } } } });
function tinyCatalog() {
    const wheel = (name, groups, bytes, installed) => ({ name, version: '1', filename: name + '.whl', source: 'https://example.invalid/' + name, sha256: hash(name), download_bytes: bytes, installed_bytes: installed, tags: ['py3-none-any'], ownership: 'MediaWell staged runtime', groups });
    const m = { schema_version: 1, target: manifest.target, lock_sha256: hash('lock'), groups: { base: { packages: ['a'] }, local_search: { packages: ['a', 'b'] }, local_speech: { packages: ['b'] } }, artifacts: [wheel('a', ['base', 'local_search'], 10, 20), wheel('b', ['local_search', 'local_speech'], 30, 60)] };
    return buildMediaWellRuntimeCatalog({ manifest: m, models: {}, engineContract: 'archive-search/1' });
}
function tinyInput() { const c = tinyCatalog(); return { ...input(), catalog: c, inventory: { catalogId: c.id, entries: [] } }; }
test('shared pinned group union counts exact wheel payload once and never treats model estimates as file bytes', () => {
    const p = plan(['embedding', 'transcription'], { embedding: local, transcription: local });
    const wheels = p.components.filter(a => a.kind === 'wheel');
    const expected = manifest.artifacts.filter(a => a.groups.some(g => ['base', 'local_search', 'local_speech'].includes(g)));
    assert.equal(wheels.length, 71, 'pinned search/speech/base union contains 71 wheels');
    assert.equal(p.networkBytes.knownLowerBound, 298250695, 'exact unique pinned wheel payload excludes unknown model files');
    assert.equal(wheels.length, expected.length);
    assert.equal(new Set(wheels.map(a => a.id)).size, wheels.length);
    assert.equal(p.networkBytes.knownLowerBound, expected.reduce((n, a) => n + a.download_bytes, 0));
    assert.equal(p.networkBytes.exact, null, 'unhashed model file lengths are unknown');
    assert.equal(p.additionalInstalledBytes.exact, null);
    assert.equal(p.ready, false);
    assert.ok(p.reasons.some(r => r.code === 'model-manifest-unknown'));
});
test('remote-only selects base and no local model or ML packages; mixed roles select only their own group', () => {
    const p = plan(['embedding', 'transcription'], { embedding: worker('embedding'), transcription: worker('transcription') });
    assert.deepEqual(p.groups, ['base']);
    assert.equal(p.components.length, 27);
    assert.equal(p.networkBytes.exact, 19002996);
    assert.equal(p.roles.embedding.state, 'verified-remote');
    assert.equal(p.components.some(a => a.kind === 'model'), false);
    const mixed = plan(['embedding', 'transcription'], { embedding: worker('embedding'), transcription: local });
    assert.deepEqual(mixed.groups, ['base', 'local_speech']);
    assert.equal(mixed.components.some(a => a.name === 'torch'), false);
    assert.deepEqual([...new Set(mixed.components.filter(a => a.kind === 'model').map(a => a.role))], ['transcription']);
});
test('remote compatibility keeps exact model revision, embedding dimensions, endpoint and consent authority', () => {
    for (const change of [d => d.verification.models.embedding.revision = 'bad', d => d.verification.dimensions = 1, d => d.endpointIdentity = 'changed', d => d.consent = false]) {
        const d = worker('embedding');
        change(d);
        assert.equal(plan(['embedding'], { embedding: d }).roles.embedding.state, 'blocked');
    }
    const ollama = { provider: 'ollama', endpointIdentity: 'ollama', authorityRevision: 'settings-4', consent: true, model: 'chosen:tag', digest: hash('ollama'), verification: { state: 'verified', authorityRevision: 'settings-4', endpointIdentity: 'ollama', model: 'chosen:tag', digest: hash('ollama'), capabilities: ['generation'] } };
    assert.equal(plan(['generation'], { generation: ollama }).roles.generation.state, 'verified-remote');
    assert.equal(plan(['embedding'], { embedding: ollama }).roles.embedding.state, 'blocked');
    assert.equal(plan(['generation'], { generation: { ...ollama, provider: 'hosted' } }).roles.generation.state, 'blocked');
});
test('exact sizes account for old environment retention and copied reused archives without double subtraction', () => {
    const x = tinyInput();
    const a = x.catalog.artifacts.find(a => a.name === 'a');
    x.inventory.entries = [{ artifactId: a.id, state: 'compatible', sha256: a.sha256, regularBytes: 10, ownership: 'approved-cache', layout: 'archive', rootId: 'external' }];
    const p = planMediaWellRuntime(x);
    assert.equal(p.networkBytes.exact, 0);
    assert.equal(p.additionalInstalledBytes.exact, 20, 'cached wheel still expands into staged environment');
    assert.equal(p.stagingArchiveBytes.exact, 10, 'cache is copied into owned staging');
    assert.equal(p.peakAdditionalBytes.exact, 30);
    assert.equal(p.retainedActiveBytes, 500);
    assert.equal(p.peakTotalWithRetainedBytes.exact, 530);
    x.disk.freeBytes = 29;
    assert.ok(planMediaWellRuntime(x).reasons.some(r => r.code === 'disk-insufficient'));
    x.disk.freeBytes = 30;
    assert.equal(planMediaWellRuntime(x).reasons.some(r => r.code === 'disk-insufficient'), false, 'free space already excludes retained environment');
    assert.equal(planMediaWellRuntime(x).canPrepare, false, 'bundled file completeness is still unqualified');
});
test('found, checking, package presence, wrong hash and stale inventory never save a download', () => {
    for (const state of ['found', 'checking', 'partial', 'incompatible', 'changed', 'absent']) {
        const x = tinyInput();
        const a = x.catalog.artifacts.find(a => a.name === 'a');
        x.inventory.entries = [{ artifactId: a.id, state, sha256: a.sha256, regularBytes: 10, ownership: 'mediawell' }];
        assert.equal(planMediaWellRuntime(x).networkBytes.exact, 10, state);
    }
    const x = tinyInput();
    const a = x.catalog.artifacts.find(a => a.name === 'a');
    x.inventory.entries = [{ artifactId: a.id, state: 'compatible', sha256: hash('wrong'), regularBytes: 10, ownership: 'mediawell' }];
    assert.equal(planMediaWellRuntime(x).networkBytes.exact, 10);
    x.inventory.catalogId = 'old';
    assert.ok(planMediaWellRuntime(x).reasons.some(r => r.code === 'inventory-stale'));
});
test('base absent and optional ML absent remain unprepared; missing staging metadata propagates unknown', () => {
    const x = tinyInput();
    x.computer.libraryAvailable = false;
    x.disk.scratchBytes = null;
    const p = planMediaWellRuntime(x);
    assert.equal(p.libraryAvailable, false);
    assert.equal(p.components[0].inventoryState, 'absent');
    assert.equal(p.peakAdditionalBytes.exact, null);
    assert.equal(p.peakAdditionalBytes.knownLowerBound, 30);
    assert.equal(p.canPrepare, false);
    assert.ok(plan(['generation'], { generation: local }).reasons.some(r => r.code === 'memory-unqualified'));
});
test('hard Mac support applies even to remote choices; local backend and destination checks are explicit', () => {
    for (const patch of [{ os: 'win32' }, { architecture: 'x64' }, { osVersion: '13.0' }, { pythonAbi: 'cp311' }]) {
        const x = input(['embedding'], { embedding: worker('embedding') });
        Object.assign(x.computer, patch);
        const p = planMediaWellRuntime(x);
        assert.equal(p.state, 'blocked');
        assert.equal(p.libraryAvailable, false);
    }
    const x = input(['generation'], { generation: local });
    x.computer.backends = ['cpu'];
    x.disk.writable = false;
    const p = planMediaWellRuntime(x);
    assert.ok(p.reasons.some(r => r.code === 'backend-unavailable'));
    assert.ok(p.reasons.some(r => r.code === 'destination-not-writable'));
    assert.equal(p.libraryAvailable, true, 'supported constrained client retains existing library');
    assert.deepEqual(p.alternatives, ['defer', 'explicit-remote-destination']);
});
test('plan identity is stable under object key order and role order, changes for actual inputs', () => {
    const x = input(['embedding', 'generation'], { embedding: local, generation: local });
    const p = planMediaWellRuntime(x);
    assert.equal(planMediaWellRuntime({ ...x, roles: ['generation', 'embedding'] }).id, p.id);
    assert.equal(planMediaWellRuntime({ ...x, computer: Object.fromEntries(Object.entries(x.computer).reverse()) }).id, p.id);
    for (const alter of [y => y.disk.freeBytes--, y => y.catalog.engineContract = 'archive-search/2', y => y.inventory.entries.push({ state: 'found', artifactId: 'new' }), y => y.destinations.embedding = worker('embedding'), y => y.catalog.artifacts[0].sha256 = hash('new')]) {
        const y = copy(x);
        alter(y);
        assert.notEqual(planMediaWellRuntime(y).id, p.id);
    }
    assert.ok(p.recheckBeforeApply.includes('rehash reused files and revalidate candidate ancestry'));
});
test('catalog validation rejects incoherent closure, conflicting pins and model revision/hash claims', () => {
    const bad = copy(manifest);
    bad.groups.base.packages.push('missing');
    assert.throws(() => buildMediaWellRuntimeCatalog({ manifest: bad, models, engineContract: 'archive-search/1' }), /closure/);
    const opts = { manifest, models, engineContract: 'archive-search/1', modelManifests: { embedding: { repo: models.embedding.repo, revision: 'wrong', format: 'sentence-transformers', files: [] } } };
    assert.throws(() => buildMediaWellRuntimeCatalog(opts), /model identity/);
    opts.modelManifests.embedding.revision = models.embedding.revision;
    opts.modelManifests.embedding.files = models.embedding.files.map(filename => ({ filename, sha256: 'bad', download_bytes: 1, source: 'https://example.invalid/a' }));
    assert.throws(() => buildMediaWellRuntimeCatalog(opts), /hash/);
});
async function fixture(fn) {
    const root = path.resolve(__dirname, '../../.build/runtime-planner');
    await fs.mkdir(root, { recursive: true });
    const dir = await fs.mkdtemp(path.join(root, 'fixture-'));
    try {
        await fn(dir);
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
}
async function fixtureCatalog(dir) {
    const m = copy(manifest);
    m.artifacts = m.artifacts.filter(a => a.name === 'fastapi');
    m.groups = { base: { packages: ['fastapi'] } };
    m.artifacts[0] = { ...m.artifacts[0], groups: ['base'], sha256: hash('verified'), download_bytes: 8, installed_bytes: 10 };
    const c = buildMediaWellRuntimeCatalog({ manifest: m, models: {}, engineContract: 'archive-search/1' });
    await fs.writeFile(path.join(dir, 'artifact.whl'), 'verified');
    return { c, policy: [{ id: 'owned', path: dir, ownership: 'mediawell', provenance: 'synthetic fixture' }], candidates: [{ rootId: 'owned', relativePath: 'artifact.whl', artifactId: c.artifacts[0].id, layout: 'archive' }] };
}
test('read-only inventory hashes and measures exact files; changed-after-scan recheck refuses old reuse', async () => fixture(async (dir) => {
    const { c, policy, candidates } = await fixtureCatalog(dir);
    const first = await scanMediaWellRuntimeCandidates({ catalog: c, roots: policy, candidates });
    assert.equal(first.entries[0].state, 'compatible');
    assert.equal(first.entries[0].regularBytes, 8);
    assert.equal(first.entries[0].sha256, hash('verified'));
    assert.ok(first.entries[0].allocatedBytes >= 8);
    await fs.writeFile(path.join(dir, 'artifact.whl'), 'modified');
    const second = await scanMediaWellRuntimeCandidates({ catalog: c, roots: policy, candidates, previous: first });
    assert.equal(second.entries[0].state, 'changed');
    assert.notEqual(second.id, first.id);
}));
test('symlinks, traversal, unapproved roots and external environments are unavailable without executing anything', async () => fixture(async (dir) => {
    const { c, policy, candidates } = await fixtureCatalog(dir);
    await fs.symlink(path.join(dir, 'artifact.whl'), path.join(dir, 'link.whl'));
    await fs.mkdir(path.join(dir, 'venv'));
    const scan = await scanMediaWellRuntimeCandidates({ catalog: c, roots: policy, candidates: [{ ...candidates[0], relativePath: 'link.whl' }, { ...candidates[0], relativePath: '../artifact.whl' }, { ...candidates[0], rootId: 'unknown' }, { ...candidates[0], relativePath: 'venv', kind: 'environment' }] });
    assert.deepEqual(scan.entries.map(e => e.state), ['incompatible', 'incompatible', 'incompatible', 'incompatible']);
    assert.ok(scan.entries.every(e => e.reason));
}));
test('verified partial model cache is independent of packages and saves only the exact verified file', async () => fixture(async (dir) => {
    const model = { repo: 'fixture/model', revision: 'a'.repeat(40), files: ['one', 'two'], licence: 'fixture' };
    const file = name => ({ filename: name, sha256: hash(name), download_bytes: 3, source: 'https://example.invalid/' + name });
    const c = buildMediaWellRuntimeCatalog({ manifest, models: { embedding: model }, engineContract: 'archive-search/1', modelManifests: { embedding: { repo: model.repo, revision: model.revision, format: 'sentence-transformers', files: [file('one'), file('two')] } } });
    const one = c.artifacts.find(a => a.filename === 'one');
    await fs.writeFile(path.join(dir, 'one'), 'one');
    const inv = await scanMediaWellRuntimeCandidates({ catalog: c, roots: [{ id: 'external', path: dir, ownership: 'user-selected', provenance: 'fixture selection' }], candidates: [{ rootId: 'external', relativePath: 'one', artifactId: one.id, layout: 'installed' }] });
    const x = { ...input(['embedding'], { embedding: local }), catalog: c, inventory: inv };
    const p = planMediaWellRuntime(x);
    assert.equal(p.modelInventory.embedding.state, 'partial');
    assert.equal(p.components.find(a => a.id === one.id).additionalInstalledBytes, 3, 'external reuse still requires owned copy');
    assert.equal(p.networkBytes.exact, manifest.artifacts.filter(a => a.groups.some(g => ['base', 'local_search'].includes(g))).reduce((n, a) => n + a.download_bytes, 0) + 3);
    inv.entries.push({ ...inv.entries[0] });
    assert.equal(planMediaWellRuntime({ ...x, inventory: inv }).networkBytes.exact, p.networkBytes.exact, 'duplicate cache observations do not save twice');
}));
test('shared model blob is downloaded and installed once, regardless of which file has verified reuse', () => {
    const model = { repo: 'fixture/shared', revision: 'b'.repeat(40), files: ['first', 'second'] };
    const c = buildMediaWellRuntimeCatalog({ manifest, models: { embedding: model }, engineContract: 'archive-search/1', modelManifests: { embedding: { repo: model.repo, revision: model.revision, format: 'sentence-transformers', files: model.files.map(filename => ({ filename, sha256: hash('blob'), download_bytes: 4, source: 'https://example.invalid/' + filename })) } } });
    const selected = c.artifacts.filter(a => a.kind === 'model');
    const x = { ...input(['embedding'], { embedding: local }), catalog: c, inventory: { catalogId: c.id, entries: [{ artifactId: selected[1].id, state: 'compatible', sha256: hash('blob'), regularBytes: 4, ownership: 'mediawell', rootId: 'owned', layout: 'installed' }] } };
    const p = planMediaWellRuntime(x);
    const wheels = manifest.artifacts.filter(a => a.groups.some(g => ['base', 'local_search'].includes(g))).reduce((n, a) => n + a.download_bytes, 0);
    assert.equal(p.networkBytes.exact, wheels, 'one verified shared blob covers both file identities');
    assert.equal(p.modelInventory.embedding.state, 'compatible');
    assert.equal(p.components.filter(a => a.kind === 'model').every(a => a.additionalInstalledBytes === 0), true, 'owned in-place blobs do not need another copy');
});
test('wheel target validation refuses a cp311-only or Intel-only closure for the arm64 cp312 plan', () => {
    for (const tag of ['cp311-cp311-macosx_11_0_arm64', 'cp312-cp312-macosx_11_0_x86_64']) {
        const m = copy(manifest);
        m.artifacts[0].tags = [tag];
        assert.throws(() => buildMediaWellRuntimeCatalog({ manifest: m, models, engineContract: 'archive-search/1' }), /ABI/);
    }
});
test('unestablished bundled native artifact metadata remains an explicit qualification gap', () => {
    const p = plan();
    assert.ok(p.reasons.some(r => r.code === 'bundled-manifest-unknown'));
    assert.equal(p.bundledInventory.state, 'unknown');
});
test('model revision mismatch cannot be reused even when filename and byte count match', async () => fixture(async (dir) => {
    const model = { repo: 'fixture/model', revision: 'c'.repeat(40), files: ['one'] };
    const make = revision => buildMediaWellRuntimeCatalog({ manifest, models: { embedding: { ...model, revision } }, engineContract: 'archive-search/1', modelManifests: { embedding: { repo: model.repo, revision, format: 'sentence-transformers', files: [{ filename: 'one', sha256: hash('one'), download_bytes: 3, source: 'https://example.invalid/one' }] } } });
    const c = make(model.revision), old = make('d'.repeat(40));
    await fs.writeFile(path.join(dir, 'one'), 'one');
    const roots = [{ id: 'owned', path: dir, ownership: 'mediawell', provenance: 'fixture' }];
    const inv = await scanMediaWellRuntimeCandidates({ catalog: c, roots, candidates: [{ rootId: 'owned', relativePath: 'one', artifactId: old.artifacts.find(a => a.kind === 'model').id, layout: 'installed' }] });
    assert.equal(inv.entries[0].state, 'incompatible');
    const x = { ...input(['embedding'], { embedding: local }), catalog: c, inventory: inv };
    assert.equal(planMediaWellRuntime(x).components.find(a => a.kind === 'model').missingNetworkBytes, 3);
    await fs.writeFile(path.join(dir, 'one'), 'bad');
    const mismatch = await scanMediaWellRuntimeCandidates({ catalog: c, roots, candidates: [{ rootId: 'owned', relativePath: 'one', artifactId: c.artifacts.find(a => a.kind === 'model').id, layout: 'installed' }] });
    assert.equal(mismatch.entries[0].state, 'incompatible');
    assert.equal(mismatch.entries[0].sha256, hash('bad'));
}));
test('inventory presence checks are found only; linked roots and linked parent folders are refused', async () => fixture(async (dir) => {
    const { c, policy, candidates } = await fixtureCatalog(dir);
    const found = await scanMediaWellRuntimeCandidates({ catalog: c, roots: policy, candidates, verifyHashes: false });
    assert.equal(found.entries[0].state, 'found');
    assert.equal(found.entries[0].sha256, undefined);
    await fs.symlink(dir, path.join(dir, 'linked-root'));
    const linked = await scanMediaWellRuntimeCandidates({ catalog: c, roots: [{ ...policy[0], path: path.join(dir, 'linked-root') }], candidates });
    assert.equal(linked.entries[0].state, 'incompatible');
    const parent = await scanMediaWellRuntimeCandidates({ catalog: c, roots: policy, candidates: [{ ...candidates[0], relativePath: 'linked-root/artifact.whl' }] });
    assert.equal(parent.entries[0].state, 'incompatible');
}));
test('remote verification is invalidated by a changed Settings authority revision', () => {
    const d = worker('embedding');
    d.authorityRevision = 'settings-changed-after-probe';
    assert.equal(plan(['embedding'], { embedding: d }).roles.embedding.state, 'blocked');
});
test('an incompatible hash cannot retain a compatible inventory label', () => {
    const x = tinyInput(), a = x.catalog.artifacts.find(a => a.name === 'a');
    x.inventory.entries = [{ artifactId: a.id, state: 'compatible', sha256: hash('not-a'), regularBytes: 10, ownership: 'mediawell' }];
    assert.equal(planMediaWellRuntime(x).components[0].inventoryState, 'incompatible');
});
test('default model catalogue identities and required files still match the current Python catalogue', async () => {
    const source = await fs.readFile(path.resolve(__dirname, '../../rag_worker/desktop_models.py'), 'utf8');
    const literal = source.match(/CATALOGUE = (\{[\s\S]*?\n\})\n\n/)[1];
    const current = JSON.parse(literal.replace(/,\s*}/g, '}'));
    for (const role of ['embedding', 'transcription', 'generation']) {
        assert.equal(models[role].repo, current[role].repo);
        assert.equal(models[role].revision, current[role].revision);
        assert.deepEqual(models[role].files, current[role].files);
        assert.equal(models[role].licence, current[role].licence);
    }
});
test('bundle file inventory has exact measured bytes and requires a complete explicitly supplied native manifest', async () => fixture(async (dir) => {
    const entries = ['python', 'uv', 'ffmpeg', 'ffprobe'].map(bundleRole => ({ bundleRole, name: bundleRole, version: 'fixture-1', purpose: 'Synthetic ' + bundleRole, source: 'https://example.invalid/' + bundleRole, filename: bundleRole + '.bin', sha256: hash(bundleRole), regularBytes: Buffer.byteLength(bundleRole) }));
    const c = buildMediaWellRuntimeCatalog({ manifest, models, engineContract: 'archive-search/1', bundledArtifacts: entries });
    for (const a of entries)
        await fs.writeFile(path.join(dir, a.filename), a.name);
    const candidates = c.bundledArtifacts.map(a => ({ rootId: 'owned', relativePath: a.filename, artifactId: a.id, layout: 'installed' }));
    const inventory = await scanMediaWellRuntimeCandidates({ catalog: c, roots: [{ id: 'owned', path: dir, ownership: 'mediawell', provenance: 'fixture only' }], candidates });
    const p = planMediaWellRuntime({ ...input(), catalog: c, inventory });
    assert.equal(p.bundledInventory.state, 'compatible');
    assert.equal(p.bundledInventory.components.length, 4);
    assert.equal(p.reasons.some(r => r.code === 'bundled-manifest-unknown'), false);
    inventory.entries[0].state = 'found';
    assert.ok(planMediaWellRuntime({ ...input(), catalog: c, inventory }).reasons.some(r => r.code === 'bundled-artifact-unavailable'));
}));
test('duplicate selected roles and shared files retain one plan and one accounting key', () => {
    const x = input(['embedding', 'transcription'], { embedding: local, transcription: local });
    const p = planMediaWellRuntime(x);
    assert.equal(planMediaWellRuntime({ ...x, roles: ['embedding', 'transcription', 'embedding'] }).id, p.id);
    assert.equal(new Set(p.components.filter(a => a.kind === 'wheel').map(a => a.storageKey)).size, 71);
});
test('inventory identity includes approved root policy even when no candidate is present', async () => fixture(async dir => {
    const c = catalog();
    const first = await scanMediaWellRuntimeCandidates({ catalog: c, roots: [{ id: 'selected', path: dir, ownership: 'user-selected', provenance: 'selected folder' }], candidates: [] });
    const second = await scanMediaWellRuntimeCandidates({ catalog: c, roots: [{ id: 'selected', path: path.join(dir, 'other'), ownership: 'user-selected', provenance: 'selected folder' }], candidates: [] });
    assert.notEqual(first.id, second.id, 'a changed approved location invalidates the inventory identity');
}));
