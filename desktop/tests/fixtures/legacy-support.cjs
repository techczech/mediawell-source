'use strict';
// A synthetic Archive Search application-support folder for migration tests: a WAL
// catalogue with vectors, app-owned frames and ZIP copies, an external original,
// research snapshots, settings with history, an encrypted key, a committed Get started
// example with its own catalogue, research exports, an old Chromium profile, runtime
// and model caches (with Hugging Face style links). No real app data is read.
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../../..');
const python = () => process.env.MEDIAWELL_TEST_PYTHON ||
  [path.join(ROOT, 'desktop/resources/runtime/python/bin/python3'), path.join(ROOT, '.build/cache/python/cpython-3.12.12-macos-aarch64-none/bin/python3')].find(fss.existsSync) || 'python3';
const legacyCipher = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text).map(b => b ^ 91), decryptString: bytes => Buffer.from(bytes).map(b => b ^ 91).toString() };
const renamedCipher = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text).map(b => b ^ 17), decryptString: bytes => { const text = Buffer.from(bytes).map(b => b ^ 17).toString(); if (!text.startsWith('{')) throw new Error('Synthetic key mismatch'); return text; } };

// Builds one catalogue with the engine's current tables (storage.py, storage_migrations.py
// at user_version 1, research_storage.py), leaving an uncheckpointed WAL.
const CATALOGUE = String.raw`
import json, os, sqlite3, struct, sys
sys.path.insert(0, sys.argv[1])
from rag_worker.catalogue_identity import scope_fingerprint
db_path, plan = sys.argv[2], json.loads(sys.argv[3])
db = sqlite3.connect(db_path, isolation_level=None); db.row_factory = sqlite3.Row
db.execute('PRAGMA journal_mode=WAL'); db.execute('PRAGMA wal_autocheckpoint=0')
db.executescript('''
CREATE TABLE recordings (id TEXT PRIMARY KEY, title TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, duration REAL,
  has_video INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', transcript_source TEXT, error TEXT, source_name TEXT NOT NULL,
  has_audio INTEGER, visual_complete INTEGER NOT NULL DEFAULT 0, index_version INTEGER NOT NULL DEFAULT 0,
  media_kind TEXT CHECK(media_kind IN ('audio','video','image')), width INTEGER, height INTEGER, mime_type TEXT, size_bytes INTEGER,
  CHECK(media_kind IS NULL OR (media_kind='image' AND duration IS NULL AND has_video=0 AND has_audio IS NOT NULL AND has_audio=0
    AND width IS NOT NULL AND height IS NOT NULL AND width>0 AND height>0) OR (media_kind IN ('audio','video') AND duration IS NOT NULL AND duration>0)));
CREATE TABLE passages (id TEXT PRIMARY KEY, recording_id TEXT NOT NULL REFERENCES recordings(id), start REAL, end REAL,
  text TEXT NOT NULL, frame TEXT, text_vector BLOB, frame_vector BLOB,
  CHECK((start IS NULL AND end IS NULL) OR (start IS NOT NULL AND end IS NOT NULL AND start>=0 AND end>start)));
CREATE INDEX passage_recording ON passages(recording_id);
CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE research_operations (id TEXT PRIMARY KEY, state TEXT NOT NULL, updated REAL NOT NULL, result TEXT NOT NULL, snapshot TEXT NOT NULL);
CREATE TABLE research_judgements (result_id TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(result_id, id), UNIQUE(result_id, seq));
PRAGMA user_version=1;
''')
for r in plan['recordings']:
    db.execute('INSERT INTO recordings(id,title,path,sha256,duration,has_video,status,source_name,has_audio,media_kind,width,height,index_version,visual_complete) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,3,1)',
               (r['id'], r['id'], r['path'], r['sha256'], r['duration'], 1 if r['kind'] == 'video' else 0, 'indexed', os.path.basename(r['path']), 0 if r['kind'] == 'image' else 1, r['kind'], r.get('width'), r.get('height')))
# Unit float32 vectors of the pinned 768-dimension contract (synthetic directions).
unit = lambda n: struct.pack('768f', *[1.0 if i == n else 0.0 for i in range(768)])
for n, p in enumerate(plan['passages']):
    db.execute('INSERT INTO passages VALUES(?,?,?,?,?,?,?,?)', (p['id'], p['recording'], p['start'], p['end'], p['text'], p['frame'], unit(n), unit(n + 100) if p['frame'] else None))
for n, op in enumerate(plan['research']):
    chunks = [dict(public={'id': 'ev-' + p['id'], 'text': p['text'], 'frame_hash': p.get('frame_hash')}, frame=p['frame'], frame_stat=[1, 2, 3, 4, 5] if p['frame'] else None)
              for p in plan['passages'] if p['recording'] in op['sources']]
    sources = [dict(id=r['id'], path=r['path'], sha256=r['sha256'], stat=[1, 2, 3, 4, 5]) for r in plan['recordings'] if r['id'] in op['sources']]
    snapshot = dict(source_ids=op['sources'], scope_ids=sorted(op['sources']), index={'identity': None}, chunks=chunks, sources=sources)
    snapshot['scope_fingerprint'] = '0' * 64 if op.get('stale') else scope_fingerprint(db, snapshot)
    db.execute('INSERT INTO research_operations VALUES(?,?,?,?,?)', (op['id'], 'complete', 1000.0 + n, json.dumps({'id': op['id'], 'state': 'complete', 'claims': [{'text': 'Synthetic claim.'}]}), json.dumps(snapshot)))
    db.execute('INSERT INTO research_judgements VALUES(?,?,?,?)', (op['id'], 0, 'j-' + op['id'], json.dumps({'id': 'j-' + op['id'], 'text': 'Synthetic reading.'})))
os._exit(0)  # leave the write-ahead log in place, as a stopped app can
`;

async function write(filename, data, mode = 0o600) {
  await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  await fs.writeFile(filename, data, { mode });
  return filename;
}
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// With an engine-capable interpreter, saved research is made by the engine's own
// ResearchService over the fixture catalogue, with authored (not model) judgements.
const RESEARCH = String.raw`
import json, sys
from rag_worker.storage import initialise
initialise()
from rag_worker.research_types import ResearchInput
from rag_worker.research_operations import ResearchService
def authored(prompt, images):
    data = json.loads(prompt[-1]['content'])
    return {'text': json.dumps({'claims': [{'text': 'Synthetic authored claim.', 'evidence_ids': data['allowed_evidence_ids'][-1:], 'confidence': 'medium',
            'uncertainty': 'Authored fixture judgement.'}], 'abstention': None, 'consumed_judgement_ids': data.get('judgement_ids', [])}), 'truncated': False}
result = ResearchService(generator=authored).run(ResearchInput(operation='summarise-selected', source_ids=json.loads(sys.argv[1]), agent='fixture'))
print(json.dumps({'id': result['id'], 'state': result['state']}))
`;
function engineResearch(engine, data, sources) {
  const output = execFileSync(engine, ['-c', RESEARCH, JSON.stringify(sources)], { cwd: ROOT, encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', SESSION_SEARCH_DESKTOP: '1', SESSION_SEARCH_DATA: data, HF_HOME: path.join(data, '..', 'fixture-models'), PYTHONPATH: ROOT, SESSION_SEARCH_VERSION: 'fixture' } });
  return JSON.parse(output.trim().split('\n').at(-1));
}

async function catalogue(folder, plan) {
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  execFileSync(python(), ['-I', '-B', '-c', CATALOGUE, ROOT, path.join(folder, 'session-search.sqlite3'), JSON.stringify(plan)], { env: { PATH: '/usr/bin:/bin' } });
}

// `legacy` is created; `external` holds the user's original outside application support.
async function buildLegacy(legacy, external, { settings = true, plaintext = false, engine = null } = {}) {
  await fs.mkdir(legacy, { mode: 0o700 });
  const real = await fs.realpath(legacy).catch(() => legacy);
  const data = path.join(legacy, 'data'), realData = path.join(real, 'data');
  const original = await write(path.join(external, 'synthetic-interview.wav'), Buffer.from('RIFF synthetic external original'));
  const zipped = await write(path.join(data, 'imports/extract-1a2b3c4d/zipped-talk.mp4'), Buffer.from('synthetic zip copy'));
  await write(path.join(data, 'imports/extract-1a2b3c4d/.archive-extraction.json'), JSON.stringify({ format: 'archive-search-extraction/1', files: ['zipped-talk.mp4'] }));
  // A real prepared image (the synthetic bundled PNG), so evidence checks can read it.
  const frameBytes = await fs.readFile(path.join(ROOT, 'desktop/teaching-example/synthetic-harbour-map.png'));
  await write(path.join(data, 'frames/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbbbbbbbbbb.jpg'), frameBytes, 0o644);
  const frame = path.join(realData, 'frames/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbbbbbbbbbb.jpg');
  await write(path.join(data, 'transcripts/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json'), JSON.stringify({ text: 'Synthetic transcript.' }));
  await write(path.join(data, 'desktop-job.json'), JSON.stringify({ state: 'paused' }));
  await write(path.join(data, 'desktop-controller.lock'), '');
  if (plaintext) await write(path.join(data, 'private-desktop-config.json'), JSON.stringify({ inference_mode: 'remote', remote_url: 'https://worker.invalid', remote_consent: true, remote_token: 'synthetic-plaintext-token' }));
  await catalogue(data, {
    recordings: [
      { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', path: path.join(await fs.realpath(external), 'synthetic-interview.wav'), sha256: sha(await fs.readFile(original)), duration: 12.5, kind: 'audio' },
      { id: 'cccccccccccccccccccccccccccccccc', path: path.join(realData, 'imports/extract-1a2b3c4d/zipped-talk.mp4'), sha256: sha(await fs.readFile(zipped)), duration: 30, kind: 'video' },
      { id: 'dddddddddddddddddddddddddddddddd', path: frame, sha256: sha(frameBytes), duration: null, kind: 'image', width: 640, height: 480 },
    ],
    passages: [
      { id: 'p-audio-0', recording: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', start: 0, end: 12.5, text: 'Synthetic speech.', frame: null },
      { id: 'p-video-0', recording: 'cccccccccccccccccccccccccccccccc', start: 0, end: 10, text: 'Synthetic narration.', frame, frame_hash: sha(frameBytes) },
      { id: 'p-image-0', recording: 'dddddddddddddddddddddddddddddddd', start: null, end: null, text: '', frame, frame_hash: sha(frameBytes) },
    ],
    research: engine ? [] : [{ id: 'r-current', sources: ['cccccccccccccccccccccccccccccccc', 'dddddddddddddddddddddddddddddddd', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'] }, { id: 'r-stale', sources: ['dddddddddddddddddddddddddddddddd'], stale: true }],
  });
  const research = engine ? [engineResearch(engine, realData, ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'cccccccccccccccccccccccccccccccc', 'dddddddddddddddddddddddddddddddd'])] : [];
  if (engine) await fs.rm(path.join(legacy, 'fixture-models'), { recursive: true, force: true });
  if (settings) {
    const { openMediaWellSettings } = await import('../../mediawell-settings.mjs');
    const store = await openMediaWellSettings({ support: legacy, version: '0.2.0', watch: false });
    for (const [key, value] of [['dark', true], ['dimensions', 256], ['getStartedVisible', false]]) if (!(await store.set(key, value)).ok) throw new Error('fixture settings');
    if (!(await store.rebind('refresh', '⌘⌥G')).ok) throw new Error('fixture shortcut');
    await store.close();
  }
  const { SafeStorageSlots } = await import('@app-patterns/settings-electron');
  const slots = new SafeStorageSlots({ dir: path.join(legacy, 'keys'), root: legacy, cipher: legacyCipher, slots: [{ id: 'remote_token', label: 'Worker credential' }] });
  if (!slots.set('remote_token', JSON.stringify({ url: 'https://worker.invalid', token: 'synthetic-worker-secret' })).ok) throw new Error('fixture key');
  // A committed, open teaching example with its own catalogue of seed copies.
  const teaching = path.join(legacy, 'teaching');
  await fs.mkdir(teaching, { mode: 0o700 });
  const example = path.join(teaching, 'example');
  const seed = Buffer.from('synthetic seed png');
  const seedFile = await write(path.join(example, 'inputs/synthetic-harbour-map.png'), seed);
  const id = 'e'.repeat(32);
  await write(path.join(example, 'owned.json'), JSON.stringify({ format: 'mediawell-teaching-owned/1', id, files: [{ name: 'synthetic-harbour-map.png', size: seed.length, sha256: sha(seed) }] }));
  const seedPath = path.join(real, 'teaching/example/inputs/synthetic-harbour-map.png');
  await catalogue(path.join(example, 'data'), { recordings: [{ id: 'ffffffffffffffffffffffffffffffff', path: seedPath, sha256: sha(seed), duration: null, kind: 'image', width: 8, height: 8 }], passages: [{ id: 'p-seed', recording: 'ffffffffffffffffffffffffffffffff', start: null, end: null, text: '', frame: seedPath }], research: [] });
  void seedFile;
  const root = await fs.lstat(example, { bigint: true });
  await write(path.join(teaching, 'state.json'), JSON.stringify({ format: 'mediawell-teaching/1', revision: 4, example: 'open', project: 'library', tried: ['import', 'models'], exampleId: id, rootName: 'example', root: { dev: String(root.dev), ino: String(root.ino) }, pending: null, events: [{ at: '2026-10-24T10:00:00.000Z', kind: 'opened' }], visibility: null }));
  await write(path.join(legacy, 'research-exports/r-current.md'), '# Synthetic research\n');
  // Not copied: the old Chromium profile (with a stale singleton), runtime and models.
  await write(path.join(legacy, 'Local State'), '{}');
  await write(path.join(legacy, 'GPUCache/data_0'), 'cache');
  await fs.symlink('synthetic-host-999999', path.join(legacy, 'SingletonLock'));
  await write(path.join(legacy, 'runtime/0.2.0-0123456789abcdef/archive-runtime-ready.json'), '{}');
  await write(path.join(legacy, 'models/hub/models--synthetic/blobs/abc'), 'weights');
  await fs.mkdir(path.join(legacy, 'models/hub/models--synthetic/snapshots/rev'), { recursive: true });
  await fs.symlink('../../blobs/abc', path.join(legacy, 'models/hub/models--synthetic/snapshots/rev/model.safetensors'));
  await write(path.join(legacy, 'cache/uv/entry'), 'wheel');
  return { original, frame, seedPath, research };
}

// Every entry of a tree by relative path: type, mode, size, link target and content hash.
async function treeDigest(root) {
  const result = {};
  const visit = async (relative) => {
    const filename = path.join(root, relative);
    const stat = await fs.lstat(filename, { bigint: true });
    const key = relative || '.';
    if (stat.isSymbolicLink()) result[key] = `link:${await fs.readlink(filename)}`;
    else if (stat.isDirectory()) {
      result[key] = `dir:${stat.mode}:${stat.ino}`;
      for (const name of (await fs.readdir(filename)).sort()) await visit(path.join(relative, name));
    } else if (!stat.isFile()) result[key] = `special:${stat.mode}:${stat.ino}`;
    else result[key] = `file:${stat.mode}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${sha(await fs.readFile(filename))}`;
  };
  await visit('');
  return result;
}

module.exports = { buildLegacy, treeDigest, python, legacyCipher, renamedCipher, ROOT };
