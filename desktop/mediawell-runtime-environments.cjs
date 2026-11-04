'use strict';
// Which Python package environment the archive engine starts with, and the durable
// record of that choice. Three kinds exist:
//   bundled-base  the basic engine inside the app's resources (runtime/base-engine):
//                 opens the library offline, never installs or downloads anything;
//   staged        an app-owned environment composed by mediawell-runtime-preparation.cjs
//                 under <support>/runtime/environments/<id>, activated only at an idle
//                 boundary (mediawell-runtime-setup.cjs);
//   legacy-full   an earlier release's full virtualenv, kept while its locked inputs match.
// Every kind is started by the bundled interpreter. Bundled and staged environments are
// plain site-packages folders with a generated boot/sitecustomize.py, so neither the app's
// resource path nor its marketing version is part of their identity. Identity is the
// pinned artifact set, Python build, target and engine contract only.
//
// Every kind runs with PYTHONPYCACHEPREFIX=/dev/null (launchSpec): Python then never
// reads a __pycache__ folder beside a source, so executed bytes are the verified files.
// Any unrecorded file, a bytecode cache included, makes an environment unusable.
// One exception, for a staged environment at startup selection: when the only problems are
// unrecorded caches (`*.pyc`/`*.pyo` regular files directly inside a `__pycache__` folder,
// written by a Python run started without -B), those exact files are removed through the
// bundled interpreter (descriptors, no links followed) and the whole tree is verified again
// by SHA-256; it stays usable only then ('repaired' receipt). A cache that is a link or not
// a regular file, or any other extra, missing or changed file, keeps the 'bytecode' verdict
// and nothing is removed. A staged environment that an earlier start set aside for exactly
// that reason is restored the same way when its identity still matches ('restored').
//
// A staged environment is reused only while its receipt's artifact identity equals the
// current catalogue's closure for its groups (same Python, target and engine contract):
// a coherent dependency update makes an older stage unusable even when the app's
// marketing version is unchanged. Every persisted record is shape-checked; a damaged one
// is treated as unusable, kept on disk, and selection continues to the next candidate.
//
// Durability: records are written to a new exclusive file, fsynced, renamed over the old
// one and the folder fsynced. macOS fsync does not force the drive's own cache (the
// writer does not use F_FULLFSYNC), so a power loss can still return the previous
// record. Nothing here deletes the previous working environment, so that older
// record always names an environment that still exists.
//
// Writes under <support>/runtime (the activation record; an earlier full environment's
// boot file) go only through writeOwnedFile (mediawell-runtime-owned-files.cjs): the
// bundled interpreter opens support, runtime and any boot folder through descriptors
// without following links and writes through them. The runtime folder's [device, inode]
// is recorded the first time this instance sees it (startup selection, a stage check or
// its first write); a later write refuses unless that same folder is still in place. A
// write already under way follows that folder object if it is moved; a pathname is never
// treated as a stable identity. Reads stay path-based behind the ownership checks.
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { identity: canonicalIdentity, buildMediaWellRuntimeCatalog } = require('./mediawell-runtime-planner.cjs');
const { writeOwnedFile, runOwned, NO_BYTECODE } = require('./mediawell-runtime-owned-files.cjs');
const { validNativeRecord, matchesNative, readRegular, nativeReadLimit } = require('./mediawell-native-identity.cjs');

const ENGINE_CONTRACT = 'archive-search/1';
const ENVIRONMENT_FORMAT = 'mediawell-runtime-environment/1';
const BASE_FORMAT = 'mediawell-base-engine/1';
const RECORD_FORMAT = 'mediawell-runtime-activation/1';
const STAGE_ID = /^[a-f0-9]{32}$/;
const MAX_RECORD = 256 * 1024, MAX_RECEIPT = 64 * 1024 * 1024, MAX_RECEIPTS = 20;
const sha = data => createHash('sha256').update(data).digest('hex');
const HASH = /^[a-f0-9]{64}$/;
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isBytes = n => Number.isSafeInteger(n) && n >= 0;
const safeRelative = rel => typeof rel === 'string' && rel.length > 0 && rel.length <= 4096 && !rel.startsWith('/') && !rel.includes('\\') && !rel.includes('\0') && rel.split('/').every(part => part && part !== '.' && part !== '..');
// Executed-byte names: never read from a cache (prefix) and never accepted unrecorded.
const BYTECODE = rel => rel.endsWith('.pyc') || rel.split('/').includes('__pycache__');
// A removable cache: a .pyc/.pyo file directly inside a __pycache__ folder.
const CACHE = rel => { const parts = rel.split('/'); return parts.length >= 2 && parts.at(-2) === '__pycache__' && /\.py[co]$/.test(parts.at(-1)); };
// NO_BYTECODE (defined with the owned-file helper, re-exported here): engine processes
// look for bytecode caches only under a prefix where none can exist.
const CATALOGUE = 'engine/runtime-catalogue-mediawell.json';

// Persistent shapes. A record that parses but does not have exactly the expected types is
// damaged, never partly trusted.
const validArtifacts = list => Array.isArray(list) && list.length > 0 && list.length <= 4096 && list.every(a => isObject(a) && typeof a.name === 'string' && a.name && typeof a.version === 'string' && a.version && HASH.test(a.sha256));
const validFiles = files => isObject(files) && Object.entries(files).every(([rel, f]) => safeRelative(rel) && isObject(f) && HASH.test(f.sha256) && isBytes(f.bytes));
// The bundled base may also record a native file's signature-independent identity next to
// its raw hash and length; a record of any other shape makes the manifest damaged.
const validBaseFiles = files => validFiles(files) && Object.values(files).every(f => f.native === undefined || validNativeRecord(f.native, f.bytes));
const validTarget = target => isObject(target) && ['os', 'architecture', 'python_abi', 'minimum_os'].every(key => typeof target[key] === 'string');
const validGroups = groups => Array.isArray(groups) && groups.length > 0 && groups.every(g => typeof g === 'string' && /^[a-z_]{1,32}$/.test(g)) && groups.includes('base');
function validReceipt(receipt, id) {
  return isObject(receipt) && receipt.format === ENVIRONMENT_FORMAT && receipt.id === id && receipt.engineContract === ENGINE_CONTRACT && HASH.test(receipt.identity)
    && validTarget(receipt.target) && validGroups(receipt.groups) && validArtifacts(receipt.artifacts) && validFiles(receipt.files) && (receipt.regularBytes === undefined || receipt.regularBytes === null || isBytes(receipt.regularBytes));
}
function validBaseManifest(manifest) {
  return isObject(manifest) && manifest.format === BASE_FORMAT && manifest.engine_contract === ENGINE_CONTRACT && validTarget(manifest.target) && validArtifacts(manifest.artifacts) && validBaseFiles(manifest.files)
    && isObject(manifest.python) && (manifest.regular_bytes === undefined || manifest.regular_bytes === null || isBytes(manifest.regular_bytes));
}
const validReference = ref => isObject(ref) && (ref.kind === 'bundled-base' ? ref.id === 'bundled-base' : ref.kind === 'staged' ? STAGE_ID.test(ref.id) : ref.kind === 'legacy-full' && typeof ref.id === 'string' && /^legacy-[a-f0-9]{16}$/.test(ref.id))
  && (ref.identity === undefined || ref.identity === null || typeof ref.identity === 'string');
const optionalReference = ref => ref === undefined || ref === null || validReference(ref);
function validRecord(record) {
  return isObject(record) && record.format === RECORD_FORMAT && Number.isSafeInteger(record.revision) && optionalReference(record.active) && optionalReference(record.previous) && optionalReference(record.failed)
    && (record.pending === undefined || record.pending === null || (isObject(record.pending) && optionalReference(record.pending.target)))
    && (record.receipts === undefined || (Array.isArray(record.receipts) && record.receipts.every(isObject)));
}

// The reusable dependency identity. App version and resource location are excluded.
function environmentIdentity({ target, python, engineContract = ENGINE_CONTRACT, artifacts }) {
  return canonicalIdentity({ contract: ENVIRONMENT_FORMAT, target, python: { version: python.version, build: python.build, archive_sha256: python.archive_sha256 }, engineContract,
    artifacts: artifacts.map(a => ({ name: a.name, version: a.version, sha256: a.sha256 })).sort((a, b) => a.name.localeCompare(b.name)) });
}

// The bundled interpreter's identity, from the runtime manifest staged with it.
async function pythonIdentity(resources) {
  const manifest = JSON.parse(await readBounded(path.join(resources, 'runtime/manifest-runtime.json'), 16 * 1024 * 1024));
  if (typeof manifest.python_version !== 'string' || typeof manifest.python_build !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.python_archive_sha256)) throw new Error('Unknown bundled Python.');
  return { version: manifest.python_version, build: manifest.python_build, archive_sha256: manifest.python_archive_sha256 };
}

async function readBounded(filename, limit) {
  const handle = await fs.open(filename, fss.constants.O_RDONLY | fss.constants.O_NOFOLLOW | fss.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('Unexpected record.');
    return (await handle.readFile()).toString('utf8');
  } finally { await handle.close(); }
}

// `ident` is the [device, inode] of the file actually read (decimal strings).
async function hashFile(filename) {
  const handle = await fs.open(filename, fss.constants.O_RDONLY | fss.constants.O_NOFOLLOW | fss.constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw new Error('Not a regular file.');
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return { sha256: hash.digest('hex'), bytes: Number(before.size), nlink: Number(before.nlink), ident: [String(before.dev), String(before.ino)] };
  } finally { await handle.close(); }
}

// Exact file set check of an environment folder: every recorded file present with its
// length (and, when `full`, its SHA-256); no other regular file, link or special entry.
// A bytecode cache is executable bytes: unless recorded (and so hash-verified) it makes
// the tree unusable ('bytecode'), even though engines never read caches (NO_BYTECODE).
// With `native` (the bundled base only), a file whose record carries a native identity
// may instead differ from its raw hash only in its code signature: such a file is read
// and checked whenever its length differs, and in full whenever `full`.
// Returns null when intact, otherwise a short problem code.
async function verifyTree(root, files, { full = false, ignore = () => false, native = false, onProgress = () => {} } = {}) {
  const seen = new Set();
  const total = Object.keys(files).length;
  let checked = 0, reportedAt = 0;
  const report = () => {
    const now = Date.now();
    if (checked === 0 || checked === total || now - reportedAt >= 100) {
      reportedAt = now;
      onProgress({ checked, total });
    }
  };
  const checkFile = async child => {
    const expected = Object.hasOwn(files, child) ? files[child] : null;
    if (!expected) throw Object.assign(new Error(), { problem: BYTECODE(child) ? 'bytecode' : 'extra' });
    seen.add(child);
    const stat = await fs.lstat(path.join(root, child));
    if (native && expected.native) {
      if ((full || stat.size !== expected.bytes) && !await nativeIntact(path.join(root, child), expected)) throw Object.assign(new Error(), { problem: 'changed' });
    } else {
      if (stat.size !== expected.bytes) throw Object.assign(new Error(), { problem: 'changed' });
      if (full && (await hashFile(path.join(root, child))).sha256 !== expected.sha256) throw Object.assign(new Error(), { problem: 'changed' });
    }
    checked++;
    report();
  };
  // Only file checks overlap, at most four at once. Directory descent stays serial,
  // so nested folders cannot multiply the I/O bound. Drain every batch on refusal.
  const walk = async rel => {
    let pending = [];
    const drain = async () => {
      const results = await Promise.allSettled(pending);
      pending = [];
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    };
    try {
      for (const entry of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (ignore(child)) continue;
        if (entry.isDirectory()) { await drain(); await walk(child); continue; }
        if (entry.isSymbolicLink()) { await drain(); throw Object.assign(new Error(), { problem: 'link' }); }
        if (!entry.isFile()) { await drain(); throw Object.assign(new Error(), { problem: 'special' }); }
        pending.push(checkFile(child));
        if (pending.length === 4) await drain();
      }
      await drain();
    } finally { await Promise.allSettled(pending); }
  };
  try {
    report();
    await walk('');
    for (const rel of Object.keys(files)) if (!seen.has(rel)) return 'missing';
    return null;
  } catch (error) { return error.problem || 'unreadable'; }
}

// A recorded native file: its exact raw bytes, or the same content under another signature.
async function nativeIntact(filename, expected) {
  let bytes;
  try { bytes = await readRegular(filename, nativeReadLimit(expected.native, expected.bytes)); }
  catch (error) { if (error.tooLarge) return false; throw error; }
  if (bytes.length === expected.bytes && sha(bytes) === expected.sha256) return true;
  return matchesNative(bytes, expected.native);
}

// Unrecorded caches of a tree as [rel, device, inode], or null when any unrecorded cache
// name is a link or not a regular file (then nothing may be removed).
async function unrecordedCaches(root, files) {
  const found = [];
  const walk = async rel => {
    for (const entry of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { await walk(child); continue; }
      if (Object.hasOwn(files, child) || !CACHE(child)) continue;
      if (!entry.isFile()) throw new Error('not regular');
      const stat = await fs.lstat(path.join(root, child), { bigint: true });
      if (!stat.isFile()) throw new Error('not regular');
      found.push([child, String(stat.dev), String(stat.ino)]);
    }
  };
  try { await walk(''); return found; } catch { return null; }
}

// Removes listed caches inside <base>/<parts...>/environment: each folder is opened without
// following a link (the chain down to the stage must be private folders of this user), and a
// file is unlinked only while it is still the regular file [device, inode] that was listed
// and sits directly in a __pycache__ folder. Emptied __pycache__ folders are removed.
const REPAIR = String.raw`
import json, os, stat, sys
req = json.loads(sys.stdin.read())
F = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, 'O_CLOEXEC', 0)
def done(v):
    sys.stdout.write(json.dumps(v) + '\n'); sys.exit(0)
def mine(fd, private):
    st = os.fstat(fd)
    return stat.S_ISDIR(st.st_mode) and st.st_uid == req['uid'] and (not private or not (st.st_mode & 0o022))
try:
    fd = os.open(req['base'], F)
    if not mine(fd, True): done({'ok': False, 'removed': 0})
    for i, part in enumerate(req['parts']):
        nfd = os.open(part, F, dir_fd=fd); os.close(fd); fd = nfd
        if not mine(fd, i < len(req['parts']) - 1): done({'ok': False, 'removed': 0})
except OSError:
    done({'ok': False, 'removed': 0})
def within(rel, act):
    parts, opened, d = rel.split('/'), [], fd
    try:
        for p in parts[:-1]:
            d = os.open(p, F, dir_fd=d); opened.append(d)
        return act(d, parts[-1])
    except OSError:
        return False
    finally:
        for o in opened: os.close(o)
def unlink(d, name, dev, ino):
    st = os.stat(name, dir_fd=d, follow_symlinks=False)
    if not stat.S_ISREG(st.st_mode) or str(st.st_dev) != dev or str(st.st_ino) != ino: return False
    os.unlink(name, dir_fd=d); return True
removed, folders = 0, set()
for rel, dev, ino in req['files']:
    parts = rel.split('/')
    if len(parts) < 2 or parts[-2] != '__pycache__' or not parts[-1].endswith(('.pyc', '.pyo')) or any(p in ('', '.', '..') for p in parts): continue
    if within(rel, lambda d, n: unlink(d, n, dev, ino)):
        removed += 1; folders.add('/'.join(parts[:-1]))
def rmdir(d, name):
    # rmdir never follows a link and fails on a folder that is not empty.
    if stat.S_ISDIR(os.stat(name, dir_fd=d, follow_symlinks=False).st_mode):
        os.rmdir(name, dir_fd=d)
    return True
for folder in folders:
    within(folder, rmdir)
done({'ok': True, 'removed': removed})
`;

const privateDirectory = (stat, uid) => stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === uid && !(stat.mode & 0o022);

// Real folders owned by this user, protected from other writers, for each named ancestor.
async function ownedChain(base, parts, uid = process.getuid()) {
  let current = base;
  for (const part of ['', ...parts]) {
    current = part ? path.join(current, part) : current;
    const stat = await fs.lstat(current).catch(() => null);
    if (!stat || !privateDirectory(stat, uid)) return false;
  }
  return true;
}

class RuntimeEnvironments {
  constructor({ resources, support, uid = process.getuid(), spawnProcess = spawn, onProgress = () => {} }) {
    this.resources = path.resolve(resources);
    this.support = path.resolve(support);
    this.uid = uid;
    this.spawnProcess = spawnProcess;
    this.onProgress = onProgress;
    // The runtime folder this instance writes through (see the header); null until seen.
    this.rootIdent = null;
    this.root = path.join(this.support, 'runtime');
    this.stages = path.join(this.root, 'environments');
    this.recordFile = path.join(this.root, 'active-runtime.json');
    this.python = path.join(this.resources, 'runtime/python/bin/python3');
    this.closure = null;
  }

  // The current app's required package closure (its runtime catalogue). Null when it
  // cannot be read: then no staged environment can be shown to be current.
  async currentCatalog() {
    this.closure ??= (async () => {
      try {
        const source = JSON.parse(await readBounded(path.join(this.resources, CATALOGUE), 16 * 1024 * 1024));
        return buildMediaWellRuntimeCatalog({ manifest: source?.manifest, models: isObject(source?.models) ? source.models : {}, engineContract: ENGINE_CONTRACT });
      } catch { return null; }
    })();
    return this.closure;
  }

  stagePath(id) { if (!STAGE_ID.test(id)) throw new TypeError('Invalid environment.'); return path.join(this.stages, id); }

  // The basic engine shipped in the app. Its complete file manifest is verified by
  // length at every start and by SHA-256 when `full` (before it is used as a fallback).
  // Native files the manifest gives a native identity may carry the package's signature
  // instead of the staged one (verifyTree `native`); nothing else gets that allowance.
  async bundledBase({ full = false } = {}) {
    const root = path.join(this.resources, 'runtime/base-engine');
    let manifest;
    try { manifest = JSON.parse(await readBounded(path.join(root, 'manifest-base-engine.json'), MAX_RECEIPT)); } catch { return null; }
    const python = await pythonIdentity(this.resources).catch(() => null);
    if (!python || !validBaseManifest(manifest)) return { kind: 'bundled-base', problem: 'manifest' };
    if (['version', 'build', 'archive_sha256'].some(key => manifest.python?.[key] !== python[key])) return { kind: 'bundled-base', problem: 'python' };
    const problem = await verifyTree(root, manifest.files, { full, ignore: rel => rel === 'manifest-base-engine.json', native: true, onProgress: this.onProgress });
    const identity = environmentIdentity({ target: manifest.target, python, artifacts: manifest.artifacts });
    return { kind: 'bundled-base', id: 'bundled-base', identity, groups: ['base'], boot: path.join(root, 'boot'), root, regularBytes: manifest.regular_bytes ?? null, problem };
  }

  // An app-owned staged environment with a complete verified receipt whose artifacts are
  // still the current catalogue's closure for its groups.
  // With `repair` (startup selection only), unrecorded caches are removed as described in
  // the header; the result then carries `repaired` (how many files were removed). With
  // `identity`, a different environment identity is refused before anything is checked
  // or removed.
  async staged(id, { full = false, repair = false, identity: expected = null } = {}) {
    if (typeof id !== 'string' || !STAGE_ID.test(id)) return { kind: 'staged', id, problem: 'id' };
    await this.bindRoot();
    if (!await ownedChain(this.support, ['runtime', 'environments', id], this.uid)) return { kind: 'staged', id, problem: 'ownership' };
    const root = this.stagePath(id);
    let receipt;
    try { receipt = JSON.parse(await readBounded(path.join(root, 'environment.json'), MAX_RECEIPT)); } catch { return { kind: 'staged', id, problem: 'receipt' }; }
    const python = await pythonIdentity(this.resources).catch(() => null);
    if (!python || !validReceipt(receipt, id)) return { kind: 'staged', id, problem: 'receipt' };
    const identity = environmentIdentity({ target: receipt.target, python, artifacts: receipt.artifacts });
    if (identity !== receipt.identity) return { kind: 'staged', id, problem: 'python' };
    if (expected !== null && identity !== expected) return { kind: 'staged', id, problem: 'identity' };
    const catalog = await this.currentCatalog();
    if (!catalog) return { kind: 'staged', id, problem: 'catalogue' };
    if (requiredIdentity(catalog, python, receipt.groups) !== identity) return { kind: 'staged', id, problem: 'outdated' };
    let problem = await verifyTree(path.join(root, 'environment'), receipt.files, { full, onProgress: this.onProgress });
    let repaired = 0;
    if (problem === 'bytecode' && repair) {
      const removed = await this.removeCaches(id, receipt.files);
      if (removed > 0) {
        problem = await verifyTree(path.join(root, 'environment'), receipt.files, { full: true });
        if (!problem) repaired = removed;
      }
    }
    return { kind: 'staged', id, identity, groups: receipt.groups, boot: path.join(root, 'environment/boot'), root, regularBytes: receipt.regularBytes ?? null, problem, ...(repaired ? { repaired } : {}) };
  }

  // Removes a staged environment's unrecorded caches when they are its only problem (every
  // other file exactly as recorded, nothing else extra, no link). Returns how many files
  // were removed: 0 when refused or nothing could be removed.
  async removeCaches(id, files) {
    const folder = path.join(this.stagePath(id), 'environment');
    const caches = await unrecordedCaches(folder, files);
    if (!caches?.length) return 0;
    const listed = new Set(caches.map(([rel]) => rel));
    if (await verifyTree(folder, files, { full: true, ignore: rel => listed.has(rel) })) return 0;   // hashed: a same-size change refuses before anything goes
    try {
      const result = await runOwned(this.spawnProcess, this.python, ['-I', '-S', '-B', '-c', REPAIR], {
        cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'en_GB.UTF-8', ...NO_BYTECODE }, timeout: 60_000, capture: 64 * 1024,
        input: JSON.stringify({ base: this.support, parts: ['runtime', 'environments', id, 'environment'], uid: this.uid, files: caches }) });
      const answer = JSON.parse(result.output.trim().split('\n').at(-1));
      return result.code === 0 && answer?.ok === true && Number.isSafeInteger(answer.removed) ? answer.removed : 0;
    } catch { return 0; }
  }

  // An earlier release's full virtualenv whose lock and runtime manifest are unchanged.
  // Its marker binds the resource path and version it was built with; reuse checks the
  // digest of those locked inputs instead, so a version-only update keeps it. Started
  // through its own interpreter while that still resolves to the bundled one; otherwise
  // (the app moved) through the bundled interpreter with an owned boot folder.
  async legacyFull({ requirements, runtimeManifest }) {
    let names;
    try { names = await fs.readdir(this.root); } catch { return null; }
    const found = [];
    for (const name of names.filter(n => /^[0-9A-Za-z.+-]{1,64}-[a-f0-9]{16}$/.test(n)).sort()) {
      const environment = path.join(this.root, name);
      try {
        if (!await ownedChain(this.support, ['runtime', name], this.uid)) continue;
        const marker = JSON.parse(await readBounded(path.join(environment, 'archive-runtime-ready.json'), 64 * 1024));
        if (typeof marker?.resources !== 'string' || `${marker.version}-${marker.digest}` !== name) continue;
        const digest = createHash('sha256').update(requirements).update(runtimeManifest).update(marker.resources).digest('hex').slice(0, 16);
        if (digest !== marker.digest) continue;
        const site = path.join(environment, 'lib/python3.12/site-packages');
        const siteStat = await fs.lstat(site);
        if (!siteStat.isDirectory() || siteStat.isSymbolicLink()) continue;
        let direct = false;
        try { direct = await fs.realpath(path.join(environment, 'bin/python3')) === await fs.realpath(this.python); } catch {}
        found.push({ kind: 'legacy-full', id: 'legacy-' + digest, identity: 'legacy-' + digest, groups: ['base', 'local_search', 'local_speech', 'local_generation'], environment, site, direct, version: marker.version });
      } catch { /* Not a usable earlier environment. */ }
    }
    return found.at(-1) || null;
  }

  // Launch specification for a verified selection: always the bundled interpreter unless
  // a legacy virtualenv still resolves to it. Never Homebrew or a developer environment.
  async launchSpec(selection) {
    if (selection.kind === 'legacy-full') {
      if (selection.direct) return { executable: path.join(selection.environment, 'bin/python3'), prefix: ['-B'], env: { ...NO_BYTECODE }, pathEntries: [path.join(selection.environment, 'bin')] };
      const boot = path.join(this.root, 'boot', selection.id);
      const text = `# Generated by MediaWell for an earlier runtime.\nimport site\nsite.addsitedir(${JSON.stringify(selection.site)})\n`;
      // Made (private) when missing; left as it is when it already holds this text.
      await this.writeOwned(['runtime', 'boot', selection.id], 'sitecustomize.py', text, { same: true });
      return { executable: this.python, prefix: ['-s', '-B'], env: { PYTHONPATH: boot, ...NO_BYTECODE }, pathEntries: [] };
    }
    return { executable: this.python, prefix: ['-s', '-B'], env: { PYTHONPATH: selection.boot, ...NO_BYTECODE }, pathEntries: [] };
  }

  async readRecord() {
    await this.bindRoot();
    try {
      const record = JSON.parse(await readBounded(this.recordFile, MAX_RECORD));
      if (validRecord(record)) return record;
      return { damaged: true };
    } catch (error) { return error.code === 'ENOENT' ? null : { damaged: true }; }
  }

  // Intent, confirmation, refusal, recovery and fallback records alike (see the header).
  async writeRecord(record) {
    const next = { ...record, format: RECORD_FORMAT, revision: (record.revision || 0) + 1, receipts: (record.receipts || []).slice(-MAX_RECEIPTS) };
    await this.writeOwned(['runtime'], 'active-runtime.json', JSON.stringify(next, null, 1) + '\n');
    return next;
  }

  // Records the runtime folder's identity once, when it is a private folder of this user.
  async bindRoot() {
    if (this.rootIdent) return;
    const stat = await fs.lstat(this.root, { bigint: true }).catch(() => null);
    if (stat?.isDirectory() && Number(stat.uid) === this.uid && !(Number(stat.mode) & 0o022)) this.rootIdent ??= [String(stat.dev), String(stat.ino)];
  }

  // A missing runtime (or boot) folder is made; the first write records the runtime folder.
  async writeOwned(parts, name, text, { same = false } = {}) {
    let answer;
    try { answer = await writeOwnedFile({ python: this.python, base: this.support, parts, name, text, expect: this.rootIdent, create: true, same, spawnProcess: this.spawnProcess }); }
    catch { throw new Error('The runtime folder changed, is not private or could not be checked. Nothing was recorded.'); }
    this.rootIdent ??= answer.folder;
    return answer;
  }

  // One candidate's verified selection or its problem; a failure while resolving it (a
  // damaged file, an unreadable folder) is that candidate's problem, never the caller's.
  async resolveSafely(candidate, options = {}) {
    if (!validReference(candidate)) return { kind: 'unknown', problem: 'reference' };
    try { return await this.resolve(candidate, options); }
    catch { return { kind: candidate.kind, id: candidate.id, problem: 'unreadable' }; }
  }

  async resolve(reference, { repair = false, identity = null } = {}) {
    if (!reference || reference.kind === 'bundled-base') return this.bundledBase();
    if (reference.kind === 'staged') return this.staged(reference.id, { repair, identity });
    if (reference.kind === 'legacy-full') {
      const legacy = this.lockInputs?.requirements ? await this.legacyFull(this.lockInputs) : null;
      return legacy && legacy.id === reference.id ? legacy : { kind: 'legacy-full', id: reference.id, problem: 'changed' };
    }
    return null;
  }

  // After `failed` could not start (its engine proven stopped): the recorded confirmed
  // environment when that is a different one, else its predecessor, else the bundled
  // basic engine. The record names the failure; the failed folder is kept.
  async afterFailedStart(failed) {
    let record = await this.readRecord();
    if (record?.damaged) record = null;
    const failedId = reference(failed).id;
    let fallback = null, previous = null;
    for (const [slot, candidate] of [['active', record?.active], ['previous', record?.previous]]) {
      if (!candidate || reference(candidate).id === failedId) continue;
      const resolved = await this.resolveSafely(candidate);
      if (resolved && !resolved.problem) { fallback = resolved; previous = slot === 'active' ? record.previous : null; break; }
    }
    if (!fallback && failed.kind !== 'bundled-base') {
      const base = await this.bundledBase({ full: true }).catch(() => null);
      if (base && !base.problem) fallback = base;
    }
    if (!fallback) return null;
    const receipt = { at: new Date().toISOString(), event: 'start-failed', failed: reference(failed), to: reference(fallback) };
    await this.writeRecord({ ...(record || {}), pending: null, active: reference(fallback), previous: previous && reference(previous).id !== failedId ? previous : null, failed: reference(failed), receipts: [...(record?.receipts || []), receipt] });
    return fallback;
  }

  // Startup choice: the confirmed active environment, else its recorded predecessor, else
  // (with no record yet) a compatible earlier full environment, else the bundled basic
  // engine. An activation interrupted before confirmation keeps the earlier confirmed
  // environment. Each fallback is recorded. Never adopts an environment MediaWell did not
  // create; nothing is deleted here.
  async select({ requirements = null, runtimeManifest = Buffer.alloc(0) } = {}) {
    this.lockInputs = { requirements, runtimeManifest };
    let record = await this.readRecord();
    const receipts = [];
    const note = (event, detail = {}) => receipts.push({ at: new Date().toISOString(), event, ...detail });
    if (record?.damaged) { note('record-damaged'); record = null; }
    if (record?.pending) note('activation-interrupted', { target: record.pending.target ?? null });
    let selection = null, from = null;
    for (const [slot, candidate] of [['active', record?.active], ['previous', record?.previous]]) {
      if (!candidate) continue;
      const resolved = await this.resolveSafely(candidate, { repair: true });
      if (resolved?.repaired) note('repaired', { target: candidate, removed: resolved.repaired });
      if (resolved && !resolved.problem) { selection = resolved; from = slot; break; }
      note('environment-unusable', { target: candidate, problem: resolved?.problem || 'unknown' });
    }
    // An earlier start set aside a staged environment only for bytecode caches: restore it
    // when it now repairs and verifies and is still the environment that record named.
    if (from === 'active' && selection?.kind === 'bundled-base' && !receipts.length) {
      const target = bytecodeFallback(record);
      const resolved = target && await this.resolveSafely(target, { repair: true, identity: target.identity });
      if (resolved && !resolved.problem && resolved.kind === 'staged' && resolved.id === target.id && resolved.identity === target.identity) {
        note('restored', { from: reference(selection), to: reference(resolved), removed: resolved.repaired ?? 0 });
        const base = selection;
        selection = resolved;
        try { await this.writeRecord({ ...record, pending: null, active: reference(resolved), previous: reference(base), receipts: [...(record.receipts || []), ...receipts] }); }
        catch { /* The decision stands for this run. */ }
        return { selection, receipts };
      }
    }
    if (!selection && !record && requirements) {
      selection = await this.legacyFull({ requirements, runtimeManifest });
      if (selection) from = 'legacy';
    }
    if (!selection) {
      const base = await this.bundledBase().catch(() => ({ kind: 'bundled-base', problem: 'unreadable' }));
      if (base && !base.problem) { selection = base; from = 'base'; }
      else if (base) note('bundled-base-unusable', { problem: base.problem });
    }
    if (record && (receipts.length || from !== 'active')) {
      if (from && from !== 'active') note('fallback', { to: reference(selection) });
      try {
        await this.writeRecord({ ...record, pending: null, active: reference(selection), previous: from === 'active' ? record.previous ?? null : null,
          receipts: [...(record.receipts || []), ...receipts] });
      } catch { /* The decision stands for this run; the record is rewritten at the next change. */ }
    }
    return { selection, receipts };
  }
}

// The staged environment the record's latest change of environment set aside for bytecode
// caches alone: that change is a startup 'fallback' to the bundled basic engine, directly
// preceded (same startup) by the 'environment-unusable' receipts of that start, the first of
// which (the then active environment) is a staged one with problem 'bytecode' and a recorded
// identity. Anything else (an interrupted activation, a damaged record, a later
// activation, failed start or restore) returns null.
const CHANGES = new Set(['fallback', 'start-failed', 'activated', 'restored', 'activation-refused', 'activation-interrupted', 'record-damaged']);
function bytecodeFallback(record) {
  const receipts = Array.isArray(record?.receipts) ? record.receipts : [];
  let at = receipts.length - 1;
  while (at >= 0 && !CHANGES.has(receipts[at]?.event)) at--;
  const change = receipts[at];
  if (change?.event !== 'fallback' || change.to?.kind !== 'bundled-base' || record.active?.kind !== 'bundled-base') return null;
  let i = at - 1, first = null;
  while (i >= 0 && receipts[i]?.event === 'environment-unusable') first = receipts[i--];
  if (i >= 0 && ['activation-interrupted', 'record-damaged'].includes(receipts[i]?.event)) return null;
  const target = first?.target;
  if (first?.problem !== 'bytecode' || !validReference(target) || target.kind !== 'staged' || typeof target.identity !== 'string' || !HASH.test(target.identity)) return null;
  return { kind: 'staged', id: target.id, identity: target.identity };
}

// Identity of the current catalogue's closure for these groups (what a stage must equal).
function requiredIdentity(catalog, python, groups) {
  const artifacts = catalog.artifacts.filter(a => a.kind === 'wheel' && a.groups.some(g => groups.includes(g)));
  return environmentIdentity({ target: catalog.target, python, engineContract: catalog.engineContract, artifacts });
}

function reference(selection) {
  if (!selection) return null;
  if (selection.kind === 'staged') return { kind: 'staged', id: selection.id, identity: selection.identity ?? null };
  if (selection.kind === 'legacy-full') return { kind: 'legacy-full', id: selection.id };
  return { kind: 'bundled-base', id: 'bundled-base', identity: selection.identity ?? null };
}

module.exports = { RuntimeEnvironments, environmentIdentity, requiredIdentity, pythonIdentity, verifyTree, hashFile, readBounded, ownedChain, reference, validReceipt, validRecord, validReference, safeRelative, BYTECODE, NO_BYTECODE, ENGINE_CONTRACT, ENVIRONMENT_FORMAT, RECORD_FORMAT, STAGE_ID, sha };
