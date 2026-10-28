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
// Durability: records are written to a new exclusive file, fsynced, renamed over the old
// one and the folder fsynced. macOS fsync does not force the drive's own cache
// (F_FULLFSYNC is unavailable to Node), so a power loss can still return the previous
// record. Nothing here deletes the previous working environment, so that older record
// always names an environment that still exists.
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { identity: canonicalIdentity } = require('./mediawell-runtime-planner.cjs');

const ENGINE_CONTRACT = 'archive-search/1';
const ENVIRONMENT_FORMAT = 'mediawell-runtime-environment/1';
const BASE_FORMAT = 'mediawell-base-engine/1';
const RECORD_FORMAT = 'mediawell-runtime-activation/1';
const STAGE_ID = /^[a-f0-9]{32}$/;
const MAX_RECORD = 256 * 1024, MAX_RECEIPT = 64 * 1024 * 1024, MAX_RECEIPTS = 20;
const sha = data => createHash('sha256').update(data).digest('hex');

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
  const handle = await fs.open(filename, fss.constants.O_RDONLY | fss.constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('Unexpected record.');
    return (await handle.readFile()).toString('utf8');
  } finally { await handle.close(); }
}

async function hashFile(filename) {
  const handle = await fs.open(filename, fss.constants.O_RDONLY | fss.constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error('Not a regular file.');
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return { sha256: hash.digest('hex'), bytes: before.size, nlink: before.nlink };
  } finally { await handle.close(); }
}

// Exact file set check of an environment folder: every recorded file present with its
// length (and, when `full`, its SHA-256); no other regular file, link or special entry.
// Bytecode caches are ignored (the engine runs with PYTHONDONTWRITEBYTECODE, and the
// packager excludes them). Returns null when intact, otherwise a short problem code.
async function verifyTree(root, files, { full = false, ignore = () => false } = {}) {
  const seen = new Set();
  const walk = async rel => {
    for (const entry of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (ignore(child)) continue;
      if (entry.name === '__pycache__' && entry.isDirectory()) continue;
      if (entry.isSymbolicLink()) throw Object.assign(new Error(), { problem: 'link' });
      if (entry.isDirectory()) { await walk(child); continue; }
      if (!entry.isFile()) throw Object.assign(new Error(), { problem: 'special' });
      if (entry.name.endsWith('.pyc')) continue;
      const expected = files[child];
      if (!expected) throw Object.assign(new Error(), { problem: 'extra' });
      seen.add(child);
      const stat = await fs.lstat(path.join(root, child));
      if (stat.size !== expected.bytes) throw Object.assign(new Error(), { problem: 'changed' });
      if (full && (await hashFile(path.join(root, child))).sha256 !== expected.sha256) throw Object.assign(new Error(), { problem: 'changed' });
    }
  };
  try {
    await walk('');
    for (const rel of Object.keys(files)) if (!seen.has(rel)) return 'missing';
    return null;
  } catch (error) { return error.problem || 'unreadable'; }
}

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
  constructor({ resources, support, uid = process.getuid() }) {
    this.resources = path.resolve(resources);
    this.support = path.resolve(support);
    this.uid = uid;
    this.root = path.join(this.support, 'runtime');
    this.stages = path.join(this.root, 'environments');
    this.recordFile = path.join(this.root, 'active-runtime.json');
    this.python = path.join(this.resources, 'runtime/python/bin/python3');
  }

  stagePath(id) { if (!STAGE_ID.test(id)) throw new TypeError('Invalid environment.'); return path.join(this.stages, id); }

  // The basic engine shipped in the app. Its complete file manifest is verified by
  // length at every start and by SHA-256 when `full` (before it is used as a fallback).
  async bundledBase({ full = false } = {}) {
    const root = path.join(this.resources, 'runtime/base-engine');
    let manifest;
    try { manifest = JSON.parse(await readBounded(path.join(root, 'manifest-base-engine.json'), MAX_RECEIPT)); } catch { return null; }
    const python = await pythonIdentity(this.resources).catch(() => null);
    if (manifest?.format !== BASE_FORMAT || !python || manifest.engine_contract !== ENGINE_CONTRACT || !Array.isArray(manifest.artifacts) || !manifest.files || typeof manifest.files !== 'object') return { kind: 'bundled-base', problem: 'manifest' };
    if (['version', 'build', 'archive_sha256'].some(key => manifest.python?.[key] !== python[key])) return { kind: 'bundled-base', problem: 'python' };
    const problem = await verifyTree(root, manifest.files, { full, ignore: rel => rel === 'manifest-base-engine.json' });
    const identity = environmentIdentity({ target: manifest.target, python, artifacts: manifest.artifacts });
    return { kind: 'bundled-base', id: 'bundled-base', identity, groups: ['base'], boot: path.join(root, 'boot'), root, regularBytes: manifest.regular_bytes ?? null, problem };
  }

  // An app-owned staged environment with a complete verified receipt.
  async staged(id, { full = false } = {}) {
    if (!STAGE_ID.test(id)) return { kind: 'staged', id, problem: 'id' };
    if (!await ownedChain(this.support, ['runtime', 'environments', id], this.uid)) return { kind: 'staged', id, problem: 'ownership' };
    const root = this.stagePath(id);
    let receipt;
    try { receipt = JSON.parse(await readBounded(path.join(root, 'environment.json'), MAX_RECEIPT)); } catch { return { kind: 'staged', id, problem: 'receipt' }; }
    const python = await pythonIdentity(this.resources).catch(() => null);
    if (receipt?.format !== ENVIRONMENT_FORMAT || receipt.id !== id || !python || receipt.engineContract !== ENGINE_CONTRACT || !Array.isArray(receipt.artifacts) || !receipt.files || typeof receipt.files !== 'object') return { kind: 'staged', id, problem: 'receipt' };
    const identity = environmentIdentity({ target: receipt.target, python, artifacts: receipt.artifacts });
    if (identity !== receipt.identity) return { kind: 'staged', id, problem: 'python' };
    const problem = await verifyTree(path.join(root, 'environment'), receipt.files, { full });
    return { kind: 'staged', id, identity, groups: receipt.groups, boot: path.join(root, 'environment/boot'), root, regularBytes: receipt.regularBytes ?? null, problem };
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
      if (selection.direct) return { executable: path.join(selection.environment, 'bin/python3'), prefix: [], env: {}, pathEntries: [path.join(selection.environment, 'bin')] };
      const boot = path.join(this.root, 'boot', selection.id);
      await fs.mkdir(boot, { recursive: true, mode: 0o700 });
      if (!await ownedChain(this.support, ['runtime', 'boot', selection.id], this.uid)) throw new Error('The runtime boot folder is not private.');
      const file = path.join(boot, 'sitecustomize.py');
      const text = `# Generated by MediaWell for an earlier runtime.\nimport site\nsite.addsitedir(${JSON.stringify(selection.site)})\n`;
      const current = await readBounded(file, 64 * 1024).catch(() => null);
      if (current !== text) await writeAtomic(file, text);
      return { executable: this.python, prefix: ['-s'], env: { PYTHONPATH: boot }, pathEntries: [] };
    }
    return { executable: this.python, prefix: ['-s'], env: { PYTHONPATH: selection.boot }, pathEntries: [] };
  }

  async readRecord() {
    try {
      const record = JSON.parse(await readBounded(this.recordFile, MAX_RECORD));
      if (record?.format === RECORD_FORMAT && Number.isSafeInteger(record.revision)) return record;
      return { damaged: true };
    } catch (error) { return error.code === 'ENOENT' ? null : { damaged: true }; }
  }

  async writeRecord(record) {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    if (!await ownedChain(this.support, ['runtime'], this.uid)) throw new Error('The runtime folder is not private.');
    const next = { ...record, format: RECORD_FORMAT, revision: (record.revision || 0) + 1, receipts: (record.receipts || []).slice(-MAX_RECEIPTS) };
    await writeAtomic(this.recordFile, JSON.stringify(next, null, 1) + '\n');
    return next;
  }

  async resolve(reference) {
    if (!reference || reference.kind === 'bundled-base') return this.bundledBase();
    if (reference.kind === 'staged') return this.staged(reference.id);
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
      const resolved = await this.resolve(candidate);
      if (resolved && !resolved.problem) { fallback = resolved; previous = slot === 'active' ? record.previous : null; break; }
    }
    if (!fallback && failed.kind !== 'bundled-base') {
      const base = await this.bundledBase({ full: true });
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
      const resolved = await this.resolve(candidate);
      if (resolved && !resolved.problem) { selection = resolved; from = slot; break; }
      note('environment-unusable', { target: candidate, problem: resolved?.problem || 'unknown' });
    }
    if (!selection && !record && requirements) {
      selection = await this.legacyFull({ requirements, runtimeManifest });
      if (selection) from = 'legacy';
    }
    if (!selection) {
      const base = await this.bundledBase();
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

function reference(selection) {
  if (!selection) return null;
  if (selection.kind === 'staged') return { kind: 'staged', id: selection.id, identity: selection.identity ?? null };
  if (selection.kind === 'legacy-full') return { kind: 'legacy-full', id: selection.id };
  return { kind: 'bundled-base', id: 'bundled-base', identity: selection.identity ?? null };
}

// New exclusive temporary file, fsync, rename over the target, fsync the folder.
async function writeAtomic(filename, text) {
  const temporary = path.join(path.dirname(filename), `.${path.basename(filename)}.${randomBytes(8).toString('hex')}.tmp`);
  const handle = await fs.open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally { await handle.close(); }
  try { await fs.rename(temporary, filename); }
  catch (error) { await fs.rm(temporary, { force: true }); throw error; }
  const folder = await fs.open(path.dirname(filename), 'r');
  try { await folder.sync(); } catch { /* Not all filesystems sync folders. */ } finally { await folder.close(); }
}

module.exports = { RuntimeEnvironments, environmentIdentity, pythonIdentity, verifyTree, hashFile, readBounded, writeAtomic, ownedChain, reference, ENGINE_CONTRACT, ENVIRONMENT_FORMAT, RECORD_FORMAT, STAGE_ID, sha };
