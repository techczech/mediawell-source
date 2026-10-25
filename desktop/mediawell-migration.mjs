// MediaWell's application support folder, and the one-time copy of an Archive Search
// folder into it (docs/adr/decision-mediawell-support-migration.md).
//
// The old folder is the recovery copy: it is only ever read. Existing MediaWell data
// always wins and is never merged. A copy is assembled and checked in a private staging
// folder inside the new support folder and becomes MediaWell's data only through a
// recorded commit of whole top-level folders, which a restart completes. Anything the
// migration cannot prove safe (an open Archive Search, an unfinished Get started change,
// unknown entries, links, hard links, other owners, loosened permissions, a source that
// changed while it was copied, an unreadable catalogue or settings file) defers the
// migration with fixed text, before MediaWell creates any data of its own.
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadState } from '@app-patterns/settings';
import { randomUUID } from 'node:crypto';
import { schema, commandAdapter } from '../shared/mediawell-shell.mjs';
import { inventory, unchanged, copyTree, removeCreated, writePrivate, replacePrivate, syncFolder, Unsafe } from './mediawell-migration-files.mjs';
import { readBounded, inferenceActive } from './mediawell-teaching-files.mjs';
import { readPrivateJSON } from './mediawell-settings.mjs';
import { createRequire } from 'node:module';
const { validatePreferences } = createRequire(import.meta.url)('./archive-preferences.cjs');

export const PRODUCT = 'MediaWell', LEGACY_PRODUCT = 'Archive Search';
export const STAGING = '.archive-search-migration', RECEIPT = 'migration-archive-search.json', KEPT = '.archive-search-migration-kept-';
const FORMAT = 'mediawell-support-migration/1';
// Copied: catalogues, evidence, settings, encrypted keys, Get started and research exports.
export const COPIED = ['data', 'preferences', 'keys', 'teaching', 'research-exports'];
// Not copied: the managed runtime and its package cache are tied to the old app's
// resources and are prepared again; downloaded models are verified and fetched again
// on request; cli/ holds only the old app's live socket.
export const REGENERATED = ['runtime', 'models', 'cache', 'cli'];
// The old app's Chromium profile shared its folder. Its sessions were in memory; the
// profile holds no app data and is not copied.
const BROWSER = new Set(['Cache', 'Code Cache', 'Cookies', 'Cookies-journal', 'Crashpad', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache',
  'GPUCache', 'GrShaderCache', 'ShaderCache', 'Local Storage', 'Local State', 'Network Persistent State', 'Partitions', 'Preferences',
  'Session Storage', 'Shared Dictionary', 'SharedStorage', 'SharedStorage-wal', 'SingletonCookie', 'SingletonLock', 'SingletonSocket',
  'TransportSecurity', 'Trust Tokens', 'Trust Tokens-journal', 'blob_storage', 'databases', 'IndexedDB', 'WebStorage', 'Service Worker',
  'Dictionaries', 'shared_proto_db', 'VideoDecodeStats', 'QuotaManager', 'QuotaManager-journal', 'DIPS', 'DIPS-journal', 'DIPS-wal',
  'Network', 'Session Storage', 'File System', 'Platform Notifications', 'first_party_sets.db', 'first_party_sets.db-journal',
  'component_crx_cache', 'BrowserMetrics', 'PersistentOriginTrials', 'MediaDeviceSalts', 'MediaDeviceSalts-journal',
  'Extension State', 'Local Extension Settings', 'Sync Data', 'Feature Engagement Tracker', 'Segmentation Platform']);
const IGNORED_IN_NEW = name => name === 'browser' || name === '.DS_Store' || name === STAGING || name === RECEIPT || name.startsWith(KEPT);
const DERIVED = (parts, file) => file && (parts.at(-1) === '.DS_Store' || parts.at(-1) === 'session-search.sqlite3-shm');
const DATABASE = 'session-search.sqlite3';

export const REASONS = {
  active: 'Archive Search, or its engine, appears to be running. Quit Archive Search, then try again.',
  teaching: 'Archive Search was part-way through opening or removing its teaching example. Open Archive Search once to let it finish, then try again.',
  unknown: 'The Archive Search folder contains items MediaWell does not recognise, so nothing was copied.',
  link: 'The Archive Search folder contains links, so nothing was copied.',
  hardlink: 'The Archive Search folder contains files with more than one name, so nothing was copied.',
  special: 'The Archive Search folder contains items that are not ordinary files or folders, so nothing was copied.',
  ownership: 'The Archive Search folder contains items owned by another user, so nothing was copied.',
  permissions: 'The Archive Search folder contains items that other users can change, so nothing was copied.',
  depth: 'The Archive Search folder is nested too deeply to copy safely.',
  size: 'The Archive Search folder has too many items to copy safely.',
  space: 'There is not enough free disk space to copy the Archive Search library. Free some space, then try again.',
  changed: 'Archive Search files changed while they were being copied. Quit Archive Search, then try again.',
  'copy-mismatch': 'A copied file did not match its original. Check the disk, then try again.',
  settings: 'Archive Search settings could not be read safely, so nothing was copied.',
  catalogue: 'The Archive Search catalogue could not be checked, so nothing was copied.',
  runtime: 'MediaWell is missing the tools it needs to check the Archive Search catalogue. Reinstall MediaWell.',
  collision: 'MediaWell data appeared while the Archive Search library was being copied. Nothing was overwritten.',
  'commit-damaged': 'An interrupted copy of the Archive Search library could not be completed safely. Nothing was overwritten.',
  support: 'The MediaWell support folder is not a private folder owned by you.',
  unexpected: 'The Archive Search library could not be copied.',
};

export class MigrationDeferred extends Error {
  constructor(reason) { super(REASONS[reason] || REASONS.unexpected); this.reason = REASONS[reason] ? reason : 'unexpected'; }
}
const defer = reason => { throw new MigrationDeferred(reason); };

// Application support for the native app: MediaWell, its Chromium profile inside it,
// and the Archive Search folder it may copy once.
export function supportLocations(appData) {
  const support = path.join(appData, PRODUCT);
  return { support, browser: path.join(support, 'browser'), legacy: path.join(appData, LEGACY_PRODUCT) };
}

async function names(folder) {
  try { return await fs.readdir(folder); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// Whether MediaWell has data of its own here (its Chromium profile and migration
// bookkeeping do not count).
export async function hasAppData(support) {
  return (await names(support) || []).some(name => !IGNORED_IN_NEW(name));
}

// The Archive Search folder's top-level entries by role; null when there is none.
export async function legacyPlan(legacy) {
  const entries = await names(legacy);
  if (!entries) return null;
  const plan = { copy: [], regenerated: [], browser: 0, unknown: [] };
  for (const name of entries.sort()) {
    if (COPIED.includes(name)) plan.copy.push(name);
    else if (REGENERATED.includes(name)) plan.regenerated.push(name);
    else if (BROWSER.has(name) || name === '.DS_Store') plan.browser++;
    else plan.unknown.push(name);
  }
  return plan;
}

// Support for the headless CLI: an explicit absolute MEDIAWELL_SUPPORT, else the same
// folder as the app. It never migrates; while an Archive Search library has not been
// brought over, it refuses rather than starting an empty MediaWell beside it.
export async function cliSupport(env, home) {
  if (env.MEDIAWELL_SUPPORT !== undefined) {
    if (!path.isAbsolute(env.MEDIAWELL_SUPPORT)) throw new Error('MEDIAWELL_SUPPORT must be an absolute app support path.');
    return env.MEDIAWELL_SUPPORT;
  }
  const { support, legacy } = supportLocations(path.join(home, 'Library/Application Support'));
  if (!await hasAppData(support) && (await legacyPlan(legacy))?.copy.length) {
    const error = new Error('Open MediaWell once so that it can bring over your Archive Search library, then run this command again.');
    error.code = 'MEDIAWELL_MIGRATION_PENDING';
    throw error;
  }
  return support;
}

// The bundled base interpreter runs the engine's standard-library catalogue helper.
function helper({ python, engine }, plan) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', '-B', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); from rag_worker.desktop_relocation import main; main()', engine], {
      env: { PATH: '/usr/bin:/bin', LANG: 'en_GB.UTF-8', PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['pipe', 'pipe', 'ignore'], shell: false,
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { if (output.length < 1_000_000) output += chunk; });
    child.once('error', () => reject(new MigrationDeferred('runtime')));
    child.once('exit', () => {
      try { const result = JSON.parse(output); result.ok ? resolve(result) : reject(new MigrationDeferred(result.error === 'database-busy' ? 'active' : 'catalogue')); }
      catch { reject(new MigrationDeferred('catalogue')); }
    });
    child.stdin.end(JSON.stringify(plan));
  });
}

async function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

// The old app (its Chromium singleton or content socket), or an engine holding its
// controller/ingestion lock or recording an active search. Read-only checks.
async function legacyActive(legacy, dataRoots, tools) {
  const singleton = await fs.readlink(path.join(legacy, 'SingletonLock')).catch(() => null);
  const pid = Number(singleton?.match(/-(\d+)$/)?.[1]);
  if (Number.isSafeInteger(pid) && pid > 0 && await alive(pid)) return true;
  const socket = path.join(legacy, 'cli', 'socket');
  if ((await fs.lstat(socket).catch(() => null))?.isSocket()) {
    const answered = await new Promise(resolve => {
      const connection = net.connect({ path: socket });
      const done = value => { connection.destroy(); resolve(value); };
      connection.once('connect', () => done(true));
      connection.once('error', error => done(error.code !== 'ECONNREFUSED' && error.code !== 'ENOENT'));
      connection.setTimeout(1500, () => done(true));
    });
    if (answered) return true;
  }
  for (const data of dataRoots) if (inferenceActive(data)) return true;
  const locks = dataRoots.flatMap(data => ['desktop-controller.lock', 'ingestion.lock'].map(name => path.join(data, name)));
  return locks.length ? (await helper(tools, { locks })).held : false;
}

// Data roots (folders holding a catalogue) of the inventoried tree.
const catalogueFolders = entries => entries.filter(entry => entry.file && entry.parts.at(-1) === DATABASE).map(entry => entry.parts.slice(0, -1));

async function freeBytes(folder) {
  for (let current = folder; ; current = path.dirname(current)) {
    const stat = await fs.statfs(current).catch(() => null);
    if (stat) return stat.bavail * stat.bsize;
    if (path.dirname(current) === current) return 0;
  }
}

// A real folder owned by this user that nobody else can change.
async function privateFolder(folder, reason) {
  const stat = await fs.lstat(folder).catch(() => null);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || stat.mode & 0o022) defer(reason);
}

// Settings, old preferences and engine configuration of the staged copy are read with
// the app's own rules; nothing here repairs or rewrites them. A settings file the
// shared store would set aside as damaged, or one from a newer version, refuses the
// copy. (A damaged Get started record is set aside by MediaWell itself, as before.)
async function validateStaged(staged, version) {
  try {
    const settings = await readPrivateJSON(path.join(staged, 'preferences/settings.json'));
    if (settings !== null && loadState(settings, { schema, appVersion: version, commands: commandAdapter, now: Date.now, newId: randomUUID }).problem) defer('settings');
    const preferences = await readPrivateJSON(path.join(staged, 'preferences/preferences-archive-search.json'));
    if (preferences !== null) validatePreferences(preferences);
    await readPrivateJSON(path.join(staged, 'data/private-desktop-config.json'));
  } catch (error) { if (error instanceof MigrationDeferred) throw error; defer('settings'); }
}

// An unfinished Open or Remove in the old record cannot be copied coherently.
function teachingPending(legacy) {
  let raw;
  try { raw = readBounded(path.join(legacy, 'teaching/state.json'), 64 * 1024); } catch { defer('settings'); }
  if (raw === null) return false;
  try { return !!JSON.parse(raw)?.pending; } catch { return false; }
}

// The Get started record names its example folder by device and inode. A copy has a
// new inode: the record follows it only when it named the old folder exactly; a record
// that no longer matched keeps its old identity and stays unverified, as before.
async function retargetTeaching(legacy, staged) {
  const filename = path.join(staged, 'teaching/state.json');
  let record;
  try { record = JSON.parse(readBounded(filename, 64 * 1024) ?? 'null'); } catch { return false; }
  if (!record?.root || typeof record.rootName !== 'string' || !/^(?:example|\.removing-[a-f0-9]{32})$/.test(record.rootName)) return false;
  const before = await fs.lstat(path.join(legacy, 'teaching', record.rootName), { bigint: true }).catch(() => null);
  if (!before || String(before.dev) !== record.root.dev || String(before.ino) !== record.root.ino) return false;
  const after = await fs.lstat(path.join(staged, 'teaching', record.rootName), { bigint: true });
  await replacePrivate(filename, JSON.stringify({ ...record, root: { dev: String(after.dev), ino: String(after.ino) } }));
  return true;
}

async function writeReceipt(support, receipt) {
  await replacePrivate(path.join(support, RECEIPT), JSON.stringify(receipt, null, 2) + '\n');
  await syncFolder(support);
}

// Moves the staged top-level folders into place. Each is renamed only if its target
// is absent; one already moved is recognised by its recorded inode, so an interrupted
// commit is completed by the next start and never overwrites anything.
async function commit(support, staging, plan, step = () => {}) {
  for (const entry of plan.entries) {
    await step('commit-entry', entry.name);
    const staged = path.join(staging, 'staged', entry.name), target = path.join(support, entry.name);
    const [from, to] = await Promise.all([fs.lstat(staged, { bigint: true }).catch(() => null), fs.lstat(target, { bigint: true }).catch(() => null)]);
    const recorded = stat => stat && String(stat.dev) === entry.dev && String(stat.ino) === entry.ino;
    if (from) {
      if (!recorded(from)) defer('commit-damaged');
      if (to) defer('collision');
      await fs.rename(staged, target);
    } else if (!recorded(to)) defer('commit-damaged');
  }
  await syncFolder(support);
  await writeReceipt(support, plan.receipt);
  await fs.unlink(path.join(staging, 'commit.json'));
  await fs.rmdir(path.join(staging, 'staged'));
  await fs.unlink(path.join(staging, 'owner.json')).catch(() => {});
  await fs.rmdir(staging);
  return plan.receipt;
}

// A staging folder left by an earlier start: a recorded commit is completed; anything
// else is an interrupted copy, set aside under a new name and never deleted.
async function recoverStaging(support, step) {
  const staging = path.join(support, STAGING);
  if (!await fs.lstat(staging).catch(() => null)) return { kept: [] };
  await privateFolder(staging, 'commit-damaged');
  let plan = null;
  try { plan = JSON.parse(readBounded(path.join(staging, 'commit.json'), 1024 * 1024) ?? 'null'); } catch { defer('commit-damaged'); }
  if (plan?.format === FORMAT && Array.isArray(plan.entries) && plan.receipt) return { receipt: await commit(support, staging, plan, step) };
  const kept = KEPT + new Date().toISOString().replace(/[:.]/g, '-');
  await fs.rename(staging, path.join(support, kept));
  return { kept: [kept] };
}

/**
 * Brings an Archive Search folder into an empty MediaWell support folder, once.
 * Returns { outcome: 'migrated' | 'existing' | 'none', receipt? }; throws
 * MigrationDeferred (fixed text, `reason`) when it must not proceed yet. The old
 * folder's bytes are never changed. `python`/`engine` locate the bundled base
 * interpreter and the engine source; `step` is a test seam called between stages.
 */
export async function migrateLegacySupport({ legacy, support, python, engine, version, now = () => new Date(), step = () => {} }) {
  if (![legacy, support].every(p => typeof p === 'string' && path.isAbsolute(p))) throw new TypeError('Support folders must be absolute.');
  const relation = path.relative(path.resolve(legacy), path.resolve(support));
  if (!relation || !relation.startsWith('..') || !path.relative(path.resolve(support), path.resolve(legacy)).startsWith('..')) throw new TypeError('Support folders must be separate.');
  if (await fs.lstat(support).catch(() => null)) await privateFolder(support, 'support');
  const recovered = await recoverStaging(support, step);
  if (recovered.receipt) return { outcome: 'migrated', resumed: true, receipt: recovered.receipt };
  if (await hasAppData(support)) return { outcome: 'existing' };
  const plan = await legacyPlan(legacy);
  if (!plan || !plan.copy.length) return { outcome: 'none' };
  if (plan.unknown.length) defer('unknown');
  const root = await fs.lstat(legacy);
  if (!root.isDirectory() || root.isSymbolicLink() || root.uid !== process.getuid()) defer('ownership');
  if (root.mode & 0o022) defer('permissions');
  const tools = { python, engine };
  let entries;
  try { entries = await inventory(legacy, plan.copy, DERIVED); } catch (error) { if (error instanceof Unsafe) defer(error.reason); throw error; }
  const dataRoots = catalogueFolders(entries).map(parts => path.join(legacy, ...parts));
  if (await legacyActive(legacy, dataRoots, tools)) defer('active');
  if (teachingPending(legacy)) defer('teaching');
  const bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  await fs.mkdir(support, { recursive: true, mode: 0o700 });
  await privateFolder(support, 'support');
  if (await freeBytes(support) < bytes * 1.1 + 512 * 1024 * 1024) defer('space');
  const staging = path.join(support, STAGING), staged = path.join(staging, 'staged');
  const created = [];
  let committing = false;
  try {
    await fs.mkdir(staging, { mode: 0o700 });
    created.push({ file: false, path: staging });
    created.push({ file: true, path: path.join(staging, 'owner.json') });
    await writePrivate(path.join(staging, 'owner.json'), JSON.stringify({ format: FORMAT, startedAt: now().toISOString() }));
    await fs.mkdir(staged, { mode: 0o700 });
    created.push({ file: false, path: staged });
    let copied;
    try { copied = await copyTree(legacy, staged, entries, created, entry => step('copy', entry)); }
    catch (error) { if (error instanceof Unsafe) defer(error.reason); throw error; }
    await step('copied');
    if (!await unchanged(legacy, entries, plan.copy, DERIVED)) defer('changed');
    if (await legacyActive(legacy, dataRoots, tools)) defer('active');
    await validateStaged(staged, version);
    const [given, resolved, target] = [path.resolve(legacy), await fs.realpath(legacy), await fs.realpath(support)];
    const databases = catalogueFolders(entries).map(parts => ({ path: path.join(staged, ...parts, DATABASE), old_roots: [given, resolved], new_root: target }));
    // Relocation writes only staged catalogues; created entries keep their names.
    const catalogues = databases.length ? (await helper(tools, { databases })).databases : [];
    for (const name of await names(staged)) if (!plan.copy.includes(name)) defer('catalogue');
    const teachingRetargeted = await retargetTeaching(legacy, staged);
    await step('validated');
    const receipt = {
      format: FORMAT, from: LEGACY_PRODUCT, to: PRODUCT, version, migratedAt: now().toISOString(),
      copied: plan.copy, notCopied: plan.regenerated, browserProfileEntries: plan.browser, kept: recovered.kept,
      files: copied.files, bytes: copied.bytes, credentialEnvelopes: entries.filter(e => e.file && e.parts[0] === 'keys' && e.parts.at(-1).endsWith('.key')).length,
      catalogues: catalogues.map(({ identity, ...counts }) => counts), teachingRetargeted, originalUnchanged: true,
    };
    const commitPlan = { format: FORMAT, receipt, entries: [] };
    for (const name of plan.copy) {
      const stat = await fs.lstat(path.join(staged, name), { bigint: true });
      commitPlan.entries.push({ name, dev: String(stat.dev), ino: String(stat.ino) });
    }
    await writePrivate(path.join(staging, 'commit.json'), JSON.stringify(commitPlan));
    await syncFolder(staging);
    committing = true;
    await step('commit');
    return { outcome: 'migrated', receipt: await commit(support, staging, commitPlan, step) };
  } catch (error) {
    // A refusal before the commit record removes exactly this attempt's own copy;
    // an unexpected failure leaves it for the next start to set aside.
    if (error instanceof MigrationDeferred && !committing) await removeCreated(created);
    throw error;
  }
}
