// Files of the teaching example: bounded private reads, the bundled seed, and the
// typed checks that decide whether a folder holds only what MediaWell created. Only a
// verified tree is ever deleted, and deletion uses unlink/rmdir alone.
import fs from 'node:fs/promises';
import { constants, openSync, closeSync, fstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export const OWNED = 'mediawell-teaching-owned/1';
// The bundled examples. Each has its own manifest, the file names it may contain and a file
// count; nothing else is ever copied. Only one example folder exists at a time.
export const EXAMPLE_KINDS = {
  teaching: { format: 'mediawell-teaching-example/1', manifest: 'manifest-teaching-example.json', name: /^synthetic-[a-z0-9-]{1,80}\.(?:m4a|mp4|png)$/, max: 8 },
  newspaper: { format: 'mediawell-newspaper-example/1', manifest: 'manifest-newspaper-example.json', name: /^[A-Za-z0-9][A-Za-z0-9 ,.()'-]{0,150}\.(?:jpg|png)$/, max: 64 },
};
const MAX_SEED_FILES = Math.max(...Object.values(EXAMPLE_KINDS).map(kind => kind.max));
const MAX_SEED_BYTES = 16 * 1024 * 1024;
const MAX_TREE_ENTRIES = 200_000;
export const ID = /^[a-f0-9]{32}$/;
export const teachingRecoveryName = () => `state.damaged-${Date.now()}-${randomBytes(12).toString('hex')}.json`;
export const isTeachingRecovery = name => /^state\.damaged-\d+(?:-[a-f0-9]{24})?\.json$/.test(name);
const uid = () => process.getuid();
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Raised when a tree is not provably MediaWell's; callers turn it into fixed refusal text.
export class Unverified extends Error {}
const unverified = () => { throw new Unverified('unverified'); };

export function readBounded(filename, max) {
  let fd;
  try {
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max || stat.uid !== uid() || stat.nlink !== 1) throw new Error('unsafe');
    return readFileSync(fd, 'utf8');
  } catch (error) { if (error.code === 'ENOENT') return null; throw new Error('unsafe'); }
  finally { if (fd !== undefined) closeSync(fd); }
}

// Older work records may be empty. A recorded state or status, when present,
// must be text so a malformed record cannot stand in for idle work.
export function parseOperationRecord(raw, field) {
  const record = JSON.parse(raw);
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      (Object.hasOwn(record, field) && typeof record[field] !== 'string')) throw new Error('Invalid operation record.');
  return record;
}

// The engine's search/answer marker. Only an absent marker, an explicit zero
// count or a stale recorded PID establishes that it is idle.
export function inferenceState(data) {
  let fd, record;
  try {
    fd = openSync(path.join(data, 'desktop-inference-active.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16384) return 'unreadable';
    record = JSON.parse(readFileSync(fd, 'utf8'));
  } catch (error) { return error.code === 'ENOENT' ? 'idle' : 'unreadable'; }
  finally { if (fd !== undefined) closeSync(fd); }
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
      !Number.isSafeInteger(record.count) || record.count < 0) return 'unreadable';
  if (record.count === 0) return 'idle';
  try { process.kill(record.pid, 0); return 'active'; }
  catch (error) { return error.code === 'ESRCH' ? 'idle' : 'unreadable'; }
}

export function inferenceActive(data) {
  return inferenceState(data) !== 'idle';
}

async function writeOpenedFile(file, data) {
  try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
}

export async function writeExclusive(filename, data) {
  return writeOpenedFile(await fs.open(filename, 'wx', 0o600), data);
}

export async function withStagedPrivateFile(filename, data, publish) {
  const file = await fs.open(filename, 'wx', 0o600);
  try {
    await writeOpenedFile(file, data);
    return await publish(filename);
  } finally { await fs.rm(filename, { force: true }); }
}
export async function syncFolder(folder) { const handle = await fs.open(folder, 'r'); try { await handle.sync(); } finally { await handle.close(); } }

// The bundled seed: exact names, sizes and hashes from its manifest; nothing else is copied.
export async function readSeed(assets, kind = 'teaching') {
  const example = EXAMPLE_KINDS[kind] ?? unverified();
  const raw = await fs.readFile(path.join(assets, example.manifest), 'utf8').catch(() => unverified());
  let manifest;
  try { manifest = JSON.parse(raw); } catch { unverified(); }
  if (manifest?.format !== example.format || !Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > example.max) unverified();
  const names = new Set();
  for (const file of manifest.files) {
    if (!example.name.test(file?.name) || file.name.includes('..') || names.has(file.name) || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_SEED_BYTES || !/^[a-f0-9]{64}$/.test(file.sha256)) unverified();
    names.add(file.name);
  }
  return manifest.files.map(({ name, size, sha256: digest }) => ({ name, size, sha256: digest }));
}
// Exact bytes of an ownership record, so a partly written one is recognisable.
export const ownedBytes = (id, seed) => JSON.stringify({ format: OWNED, id, files: seed });

// What the desktop engine writes under its data root (rag_worker DATA writes): the
// catalogue database and its SQLite companions, desktop-*.json operation records and
// their private_json/write_json temporaries, lock and pause files, per-recording
// transcripts and frame folders, and the engine's own temporary folders. Recording
// IDs are 32 hex characters, frame keys 24; tempfile names are 8 of [a-z0-9_].
// ZIP extraction (imports/) cannot occur: the example engine accepts only its seed.
const TEMP = '[a-z0-9_]{8}';
const DATA_FILES = new RegExp('^(?:session-search\\.sqlite3(?:-wal|-shm|-journal)?|desktop-(?:job|import-preview|import-request|inference-active|settings-history|model-(?:embedding|transcription|generation))\\.json|private-desktop-config\\.json|progress-session-index\\.json(?:\\.tmp)?|desktop-pause-request|desktop-controller\\.lock|ingestion\\.lock|\\.archive-' + TEMP + ')$');
const DATA_DIRS = new RegExp('^(?:transcripts|frames|\\.audio-' + TEMP + '|\\.research-batch-' + TEMP + ')$');
const CHILD_FILES = {
  transcripts: /^[a-f0-9]{32}\.json(?:\.tmp)?$/,
  frame: new RegExp('^(?:[a-f0-9]{24}\\.jpg|image-v1(?:\\.partial)?\\.jpg|\\.frame-' + TEMP + '\\.jpg)$'),
  audio: /^segment\.wav$/,
  research: /^evidence\.jpg$/,
};
// The allowlist kind of a data entry from its relative path, or null when unknown.
export function engineEntry(parts, directory) {
  const [top, second, third] = parts, last = parts.at(-1);
  if (last === '.DS_Store') return directory ? null : 'file';
  if (parts.length === 1) return directory ? (DATA_DIRS.test(top) ? 'dir' : null) : (DATA_FILES.test(top) ? 'file' : null);
  if (top === 'transcripts') return parts.length === 2 && !directory && CHILD_FILES.transcripts.test(second) ? 'file' : null;
  if (top === 'frames') {
    if (parts.length === 2) return directory && /^[a-f0-9]{32}$/.test(second) ? 'dir' : null;
    return parts.length === 3 && !directory && CHILD_FILES.frame.test(third) ? 'file' : null;
  }
  const temporary = top.startsWith('.audio-') ? CHILD_FILES.audio : top.startsWith('.research-batch-') ? CHILD_FILES.research : null;
  return temporary && parts.length === 2 && !directory && temporary.test(second) ? 'file' : null;
}

async function checkDir(folder) {
  const item = await fs.lstat(folder);
  if (!item.isDirectory() || item.isSymbolicLink() || item.uid !== uid()) unverified();
}
async function checkFile(filename, accept) {
  const item = await fs.lstat(filename);
  if (!item.isFile() || item.nlink !== 1 || item.uid !== uid()) unverified();
  if (accept) {
    const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { if (!accept(await handle.readFile(), item)) unverified(); } finally { await handle.close(); }
  }
}

// Every entry of an example root, checked before anything is removed. `owned` is the
// root's ownership record (verified by the caller); `inputs` decides each seed copy;
// `data` false means the data folder must be empty (a staging copy).
async function verifyTree(root, { inputs, data }) {
  const files = [], dirs = [];
  let count = 0;
  const counted = () => { if (++count > MAX_TREE_ENTRIES) unverified(); };
  for (const entry of await fs.readdir(root)) {
    const filename = path.join(root, entry);
    counted();
    if (entry === 'owned.json') continue;
    if (entry === '.DS_Store') { await checkFile(filename); files.push(filename); continue; }
    if (entry !== 'inputs' && entry !== 'data') unverified();
    await checkDir(filename);
    if (entry === 'inputs') {
      for (const name of await fs.readdir(filename)) {
        counted();
        const accept = name === '.DS_Store' ? null : inputs(name);
        if (accept === undefined) unverified();
        await checkFile(path.join(filename, name), accept);
        files.push(path.join(filename, name));
      }
    } else {
      // Only enumerated engine artefacts; any other file or folder at any depth
      // (user notes, another tool's output, a newer engine's file) refuses removal.
      const walk = async (folder, parts) => {
        if (parts.length > 4) unverified();
        await checkDir(folder);
        for (const name of await fs.readdir(folder)) {
          counted();
          const child = path.join(folder, name), item = await fs.lstat(child), next = [...parts, name];
          const directory = item.isDirectory() && !item.isSymbolicLink();
          if (!data || engineEntry(next, directory) !== (directory ? 'dir' : 'file')) unverified();
          if (directory) await walk(child, next);
          else { await checkFile(child); files.push(child); }
        }
        dirs.push(folder);
      };
      await walk(filename, []);
    }
    if (entry === 'inputs') dirs.push(filename);
  }
  return { files, dirs };
}

async function rootStat(root) {
  const stat = await fs.lstat(root, { bigint: true }).catch(() => null);
  if (!stat) return null;
  if (!stat.isDirectory() || stat.isSymbolicLink() || Number(stat.uid) !== uid() || await fs.realpath(root) !== path.resolve(root)) unverified();
  return stat;
}

// A committed or retained example root: recorded identity, ownership record and a
// tree of seed copies (by hash) and engine artefacts only. Null when absent.
export async function verifyRoot(root, expected) {
  const stat = await rootStat(root);
  if (!stat) return null;
  if (expected.root && (String(stat.dev) !== expected.root.dev || String(stat.ino) !== expected.root.ino)) unverified();
  let owned;
  try { owned = JSON.parse(readBounded(path.join(root, 'owned.json'), 64 * 1024) ?? 'null'); } catch { unverified(); }
  if (owned?.format !== OWNED || owned.id !== expected.id || !Array.isArray(owned.files) || owned.files.length > MAX_SEED_FILES) unverified();
  const seed = new Map(owned.files.map(file => [file.name, file]));
  const tree = await verifyTree(root, { data: true, inputs: name => {
    const match = seed.get(name);
    return match ? (bytes, item) => item.size === match.size && sha256(bytes) === match.sha256 : undefined;
  } });
  return { stat, owned: path.join(root, 'owned.json'), ...tree };
}

// A staging copy interrupted at any write: its ownership record and seed copies must
// each be a prefix of the exact bytes MediaWell writes; its data folder is empty.
export async function verifyStaging(staging, id, seed, assets) {
  const stat = await rootStat(staging);
  if (!stat) return null;
  const owned = path.join(staging, 'owned.json');
  const prefix = expected => bytes => bytes.length <= expected.length && expected.subarray(0, bytes.length).equals(bytes);
  const present = await fs.lstat(owned).catch(() => null);
  if (present) await checkFile(owned, prefix(Buffer.from(ownedBytes(id, seed))));
  const bundled = new Map();
  for (const file of seed) bundled.set(file.name, file);
  const contents = new Map();
  for (const file of seed) contents.set(file.name, await fs.readFile(path.join(assets, file.name)).catch(() => null));
  const tree = await verifyTree(staging, { data: false, inputs: name => {
    const bytes = bundled.has(name) ? contents.get(name) : null;
    return bytes && sha256(bytes) === bundled.get(name).sha256 ? prefix(bytes) : undefined;
  } });
  if (!present && tree.files.length) unverified();
  return { stat, owned: present ? owned : null, ...tree };
}

// unlink/rmdir never follow links and rmdir refuses non-empty folders, so content
// appearing after verification is kept. The ownership record goes last: a removal
// interrupted at any point still verifies (a subset of owned entries) and resumes.
export async function removeVerified(root, verified) {
  for (const filename of verified.files) await fs.unlink(filename).catch(e => { if (e.code !== 'ENOENT') throw e; });
  for (const folder of verified.dirs) await fs.rmdir(folder).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (verified.owned) await fs.unlink(verified.owned).catch(e => { if (e.code !== 'ENOENT') throw e; });
  await fs.rmdir(root);
}
// An empty quarantine folder: the last step of an interrupted removal.
export async function emptyFolder(folder) {
  const stat = await rootStat(folder).catch(() => null);
  return !!stat && (await fs.readdir(folder)).length === 0;
}
