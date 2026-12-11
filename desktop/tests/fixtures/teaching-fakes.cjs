'use strict';
// Shared fixtures for the Get started unit tests. The engine is a recorded fake
// (labelled as such): it keeps one synthetic catalogue per data root and answers the
// import review/confirmation the way the engine does. Renderer request admission uses
// the real EngineGate. Synthetic files only, under the repository's .build folder.
const fs = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { EngineGate } = require('../../archive-runtime.cjs');
const { leasesReleased } = require('../../mediawell-lease.cjs');
const { python } = require('./legacy-support.cjs');
const root = path.resolve(__dirname, '../../..');
const assets = path.join(root, 'desktop/teaching-example');
const seed = JSON.parse(readFileSync(path.join(assets, 'manifest-teaching-example.json'), 'utf8')).files.map(({ name, size, sha256 }) => ({ name, size, sha256 }));

const fixture = async fn => {
  await fs.mkdir(path.join(root, '.build'), { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, '.build/t-'));
  try { await fn(dir); } finally { await fs.chmod(dir, 0o700).catch(() => {}); await fs.rm(dir, { recursive: true, force: true }); }
};

function fakeEngine(overrides = {}, files = seed) {
  const calls = [], catalogues = new Map();
  const rows = () => { const key = runtime.project?.data ?? 'none'; if (!catalogues.has(key)) catalogues.set(key, []); return catalogues.get(key); };
  const json = value => new Response(JSON.stringify(value));
  const runtime = {
    state: { status: 'ready' }, operation: null, project: null, switches: [], failNext: 0, epoch: 0, job: 'idle',
    // How the next seed import ends: all seeds, some seeds, a job that never ends, or a rejected seed.
    importMode: 'complete', catalogues,
    // The sources the fake engine's import review finds in the example folder (swap when another example opens).
    setSeed(next) { files = next; },
    async switchProject(project) {
      runtime.switches.push({ ...project, gateClosed: runtime.gate.closed });
      runtime.epoch++; runtime.gate.cancelHeld(); runtime.project = project;
      if (runtime.failNext) { runtime.failNext--; runtime.state = { status: 'error' }; return; }
      runtime.state = { status: 'ready' };
    },
    useProject(project) {
      if (runtime.engine || runtime.operation || runtime.state.status === 'starting') throw new Error('Stop the engine before choosing its data.');
      runtime.project = project;
    },
    // The real lease probe: the fake engine creates no lease files, so nothing is held.
    released: data => leasesReleased(data, { python: python(), engine: root }),
    async request(route, options) {
      calls.push({ route, options, data: runtime.project?.data });
      const custom = overrides[route]?.(options, runtime);
      if (custom !== undefined) return json(custom);
      if (route === '/api/desktop/state') return json({ job: { state: runtime.job }, models: [{ id: 'generation', licence: 'Qwen Research', status: 'absent' }] });
      if (route === '/api/research/results') return json([]);
      if (route === '/api/recordings') return json(rows());
      if (route === '/api/desktop/import/preview') {
        const present = new Set(rows().map(row => row.sha256));
        const items = files.filter((file, n) => runtime.importMode !== 'reject' || n > 0).map(file => ({ id: file.sha256.slice(0, 32), sha256: file.sha256, name: file.name, action: present.has(file.sha256) ? 'duplicate' : 'import' }));
        const errors = runtime.importMode === 'reject' ? [{ name: files[0].name, reason: 'Source could not be read or decoded.' }] : [];
        return json({ confirmation_id: 'c'.repeat(48), imported: items.filter(item => item.action === 'import').length, items, errors });
      }
      if (route === '/api/desktop/import') {
        const present = new Set(rows().map(row => row.sha256));
        const added = runtime.importMode === 'partial' ? files.slice(0, 1) : files;
        for (const file of added) if (!present.has(file.sha256)) rows().push({ id: file.sha256.slice(0, 32), sha256: file.sha256, title: file.name, status: 'pending' });
        if (runtime.importMode === 'stuck') runtime.job = 'importing';
        return json({ job: { state: runtime.job } });
      }
      return json({});
    },
  };
  // The before-repair runtime (red runs from the archived copy) has no gate.
  runtime.gate = EngineGate ? new EngineGate(runtime) : { closed: false, close() {}, open() {}, cancelHeld() {}, drain: async () => true };
  return { runtime, calls };
}

// Shared Settings stand-in: one boolean, a change identity for latest(), and an
// injectable write failure. A retry naming the change it expects (since) is refused
// as superseded once another change was recorded; a same-value write records nothing.
function settings(initial = true) {
  const writes = [];
  let visible = initial, changes = 0;
  const value = {
    writes, fail: false,
    get: () => visible,
    latest: () => changes ? 'change-' + changes : null,
    set: async (next, agent, since) => {
      writes.push({ next, agent }); if (value.fail) return { ok: false, code: 'unwritten' };
      if (visible === next) return { ok: true };
      if (since !== undefined && value.latest() !== since) return { ok: false, code: 'superseded' };
      visible = next; changes++; return { ok: true };
    },
    external: next => { visible = next; changes++; },
  };
  return value;
}
async function start(support, runtime, visibility, extra = {}) {
  const { openTeaching } = await import('../../mediawell-teaching.mjs');
  return openTeaching({ support, assets, runtime, visibility, ...extra });
}
// Every entry with its bytes' hash: a byte-identical comparison of a whole tree.
async function snapshot(dir) {
  const out = {};
  async function walk(current, rel) {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name), key = rel + entry.name;
      if (entry.isDirectory()) { out[key + '/'] = 'dir'; await walk(full, key + '/'); }
      else if (entry.isSymbolicLink()) out[key] = 'link:' + await fs.readlink(full);
      else out[key] = createHash('sha256').update(await fs.readFile(full)).digest('hex');
    }
  }
  await walk(dir, '');
  return out;
}
const tree = async dir => Object.keys(await snapshot(dir)).sort();
// Engine artefacts of every enumerated kind, as the desktop engine writes them.
async function plantEngineOutput(data) {
  const id = 'a'.repeat(32), frame = 'b'.repeat(24);
  const files = {
    'session-search.sqlite3': 'db', 'session-search.sqlite3-wal': 'wal', 'session-search.sqlite3-shm': 'shm',
    'desktop-job.json': '{}', 'desktop-import-preview.json': '{}', 'desktop-model-embedding.json': '{}', 'desktop-inference-active.json': '{"pid":1,"count":0}',
    'progress-session-index.json': '{}', 'progress-session-index.json.tmp': '{}', 'desktop-controller.lock': '', 'ingestion.lock': '', 'desktop-pause-request': '',
    '.archive-k3j_9x2a': '{}', '.DS_Store': '',
    [`transcripts/${id}.json`]: '{}', [`transcripts/${id}.json.tmp`]: '{}',
    [`frames/${id}/${frame}.jpg`]: 'jpg', [`frames/${id}/image-v1.jpg`]: 'jpg', [`frames/${id}/image-v1.partial.jpg`]: 'jpg', [`frames/${id}/.frame-ab12cd34.jpg`]: 'jpg',
    '.audio-q1w2e3r4/segment.wav': 'wav', '.research-batch-z9y8x7w6/evidence.jpg': 'jpg',
  };
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(data, name)), { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(data, name), content, { mode: 0o600 });
  }
  return { id, frame };
}

const newspaperAssets = path.join(root, 'desktop/newspaper-example');
const newspaperManifest = JSON.parse(readFileSync(path.join(newspaperAssets, 'manifest-newspaper-example.json'), 'utf8'));
const newspaperSeed = newspaperManifest.files.map(({ name, size, sha256 }) => ({ name, size, sha256 }));
// Both examples, as the app passes them.
const startBoth = async (support, runtime, visibility, extra = {}) => (await import('../../mediawell-teaching.mjs')).openTeaching({ support, assets: { teaching: assets, newspaper: newspaperAssets }, runtime, visibility, ...extra });

module.exports = { newspaperAssets, newspaperManifest, newspaperSeed, startBoth, root, assets, seed, fixture, fakeEngine, settings, start, snapshot, tree, plantEngineOutput };
