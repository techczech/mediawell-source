'use strict';
// A made-up MultiWell support folder for the My library migration: the engine's real current
// schema (built by the engine itself), recordings with passages and vectors, saved research with
// judgements, transcripts, frames, imported copies, and committed rows only the write-ahead log
// holds. Its path has a space in it, as Application Support does. No real app data is read.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '../../..');
const ENGINE_PYTHON = path.join(ROOT, '.venv/bin/python');

const BUILD = String.raw`
import json, os, sqlite3, struct, sys
from rag_worker.catalogue_identity import scope_fingerprint
from rag_worker.storage import initialise
data, recordings, passages_each = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
initialise()
db = sqlite3.connect(os.path.join(data, 'session-search.sqlite3'), isolation_level=None)
db.row_factory = sqlite3.Row
def recording(n):
    rid = f'{n:032x}'
    imported = n % 7 == 0
    path = os.path.join(data, 'imports', f'extract-{n}', 'copy.wav') if imported else f'/made-up/originals/{n}.wav'
    db.execute("""INSERT INTO recordings(id,title,path,sha256,duration,has_video,status,source_name,has_audio,media_kind,index_version,visual_complete)
                  VALUES(?,?,?,?,60,1,'indexed','x.wav',1,'video',3,1)""", (rid, f'Talk {n}', path, f'{n:064x}'))
    for p in range(passages_each):
        frame = os.path.join(data, 'frames', rid, f'{p}.jpg') if p == 0 else None
        vec = struct.pack('8f', *[float(n), float(p), 1, 2, 3, 4, 5, 6])
        db.execute('INSERT INTO passages(id,recording_id,start,end,text,frame,text_vector,frame_vector) VALUES(?,?,?,?,?,?,?,?)',
                   (f'{rid}-{p}', rid, p, p + 1, f'Spoken words {n} {p}', frame, vec, vec if frame else None))
    return rid
ids = [recording(n) for n in range(recordings - 1)]
for n in range(3):
    scope = sorted(ids[n:n + 8])
    rows = [dict(r) for r in db.execute(f"SELECT * FROM recordings WHERE id IN ({','.join('?' for _ in scope)})", scope)]
    chunks = [dict(public={'id': p['id']}, frame=p['frame'], frame_stat=[1, 2, 3, 4, 5]) for p in db.execute(
        f"SELECT id, frame FROM passages WHERE frame IS NOT NULL AND recording_id IN ({','.join('?' for _ in scope)})", scope)]
    sources = [dict(id=r['id'], path=r['path'], sha256=r['sha256'], stat=[1, 2, 3, 4, 5]) for r in rows]
    snapshot = dict(source_ids=scope, scope_ids=scope, index={'identity': None}, chunks=chunks, sources=sources)
    snapshot['scope_fingerprint'] = scope_fingerprint(db, snapshot)
    db.execute("INSERT INTO research_operations VALUES(?,?,?,?,?)", (f'research-{n}', 'complete', 1000.0 + n, json.dumps({'id': f'research-{n}', 'state': 'complete'}), json.dumps(snapshot)))
    db.execute('INSERT INTO research_judgements VALUES(?,?,?,?)', (f'research-{n}', 0, f'j-{n}', json.dumps({'id': f'j-{n}'})))
db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
db.execute('PRAGMA wal_autocheckpoint=0')
recording(recordings - 1)  # committed, and only in the write-ahead log
os._exit(0)
`;

function engine(support, code, args, data = path.join(support, 'data')) {
  return execFileSync(ENGINE_PYTHON, ['-c', code, ...args], { cwd: ROOT, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', PYTHONPATH: ROOT, PYTHONDONTWRITEBYTECODE: '1',
    SESSION_SEARCH_DESKTOP: '1', SESSION_SEARCH_DATA: data, SESSION_SEARCH_VERSION: 'fixture', HF_HOME: path.join(support, 'models'),
    SESSION_SEARCH_VAULT_INDEXES: path.join(support, 'vaults', 'indexes') } });
}

const write = async (file, content) => { await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); await fs.writeFile(file, content, { mode: 0o600 }); };

// { base, support, data }. `recordings`, each with `passages` passages; one file per kind of
// derived data for each recording, so the file stage has real work.
async function buildSupport(t, { recordings = 40, passages = 6 } = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'library migration ')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const support = path.join(base, 'Application Support', 'MediaWell'), data = path.join(support, 'data');
  await fs.mkdir(data, { recursive: true, mode: 0o700 });
  await fs.chmod(path.dirname(support), 0o700);
  engine(support, BUILD, [data, String(recordings), String(passages)]);
  for (let n = 0; n < recordings; n++) {
    const id = n.toString(16).padStart(32, '0');
    await write(path.join(data, 'transcripts', `${id}.json`), JSON.stringify({ cues: [{ text: `Spoken words ${n}` }], engine: 'made-up' }));
    await write(path.join(data, 'frames', id, '0.jpg'), Buffer.alloc(2048, n));
    if (n % 7 === 0) await write(path.join(data, 'imports', `extract-${n}`, 'copy.wav'), Buffer.alloc(4096, n));
  }
  await write(path.join(data, 'private-desktop-config.json'), JSON.stringify({ inference_mode: 'local' }));
  await write(path.join(data, 'desktop-job.json'), JSON.stringify({ state: 'idle' }));
  return { base, support, data, recordings, passages };
}

// A checked source binding, as the engine stores one, to a file in the old folder. Writing it folds
// the log in, so this is for tests about bindings, not the write-ahead log.
function bindSource(fixture, recording, relative) {
  engine(fixture.support, String.raw`
import hashlib, json, os, sqlite3, sys
from rag_worker.source_handles import revision_of
data, recording, relative = sys.argv[1:4]
names, key, ancestors, here = relative.split('/'), b'made-up-key-0123456789abcdef0123', [], data
for name in names[:-1]:
    here = os.path.join(here, name)
    seen = os.stat(here)
    ancestors.append([seen.st_dev, seen.st_ino])
leaf = os.path.join(here, names[-1])
root = os.stat(data)
binding = dict(root=data, device=root.st_dev, inode=root.st_ino, key=key.hex(), names=names, ancestors=ancestors, revision=revision_of(key, os.stat(leaf)))
db = sqlite3.connect(os.path.join(data, 'session-search.sqlite3'), isolation_level=None)
db.execute('INSERT INTO canonical_source_bindings VALUES(?,?,?)', (recording, hashlib.sha256(open(leaf, 'rb').read()).hexdigest(), json.dumps(binding)))
db.close()
`, [fixture.data, recording, relative]);
}

// Every file's bytes, mode, inode and times, and every folder's name. SQLite's -shm index, an empty
// -wal and the data folder's own times are what a read-only connection is allowed to touch.
async function oldTree(data) {
  const lines = [];
  const visit = async folder => {
    for (const name of (await fs.readdir(folder)).sort()) {
      const file = path.join(folder, name), stat = await fs.lstat(file, { bigint: true });
      if (name.endsWith('-shm') || name.endsWith('-wal') && stat.size === 0n) continue;
      const where = path.relative(data, file);
      if (stat.isDirectory()) { lines.push(`${where}/ ${stat.mode} ${stat.ino} ${stat.mtimeNs}`); await visit(file); }
      else lines.push(`${where} ${stat.mode} ${stat.ino} ${stat.mtimeNs} ${stat.ctimeNs} ${stat.nlink} ${createHash('sha256').update(await fs.readFile(file)).digest('hex')}`);
    }
  };
  await visit(data);
  return lines;
}

function sql(file, query) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(query).all(); } finally { db.close(); }
}

module.exports = { ROOT, ENGINE_PYTHON, bindSource, buildSupport, engine, oldTree, sql };
