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
import { inventory, unchanged, copyTree, removeCreated, replacePrivate, writePrivate, syncFolder, syncFile, Unsafe } from './mediawell-migration-files.mjs';
import { readBounded, inferenceActive, verifyRoot, OWNED, ID, parseOperationRecord, isTeachingRecovery } from './mediawell-teaching-files.mjs';
import { parseTeachingRecord } from './mediawell-teaching.mjs';
import { readPrivateJSON, seededSettings } from './mediawell-settings.mjs';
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
// Not copied, but still checked for type: Finder metadata, SQLite's shared-memory index,
// and the engine's live search marker (a running-process record, checked separately;
// absent means no search is running, which is true of a new copy).
const DERIVED = (parts, file) => file && ['.DS_Store', 'session-search.sqlite3-shm', 'desktop-inference-active.json'].includes(parts.at(-1));
const DATABASE = 'session-search.sqlite3';

export const REASONS = {
  active: 'Archive Search, or its engine, appears to be running. Quit Archive Search, then try again.',
  'stale-singleton': 'Archive Search may not have closed cleanly, or another program now uses its old process number. Open Archive Search and quit it normally, then try again; if Archive Search is no longer installed, restart this Mac and try again.',
  'interrupted-work': 'Archive Search has an unfinished import, processing job or model download. Open Archive Search once so that it can recover them, quit it, then try again.',
  teaching: 'Archive Search was part-way through opening or removing its teaching example. Open Archive Search once to let it finish, then try again.',
  'teaching-unknown': 'The Archive Search teaching example contains files MultiWell does not recognise, so nothing was copied. Remove the teaching example in Archive Search, then try again.',
  unknown: 'The Archive Search folder contains items MultiWell does not recognise, so nothing was copied.',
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
  slow: 'Checking the Archive Search catalogue did not finish in time, so nothing was copied. Try again.',
  runtime: 'MultiWell is missing the tools it needs to check the Archive Search catalogue. Reinstall MultiWell.',
  collision: 'MultiWell data appeared while the Archive Search library was being copied. Nothing was overwritten.',
  'commit-damaged': 'An interrupted copy of the Archive Search library could not be completed safely. Nothing was overwritten.',
  support: 'The MultiWell support folder is not a private folder owned by you.',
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
// A copy being assembled or committed (or interrupted) is finished only by the app; no
// command writes beside it, whatever MediaWell data already exists there. An explicit
// MEDIAWELL_SUPPORT is checked the same way, and no other folder is read for it.
export async function cliSupport(env, home) {
  const pending = text => { const error = new Error(text); error.code = 'MEDIAWELL_MIGRATION_PENDING'; return error; };
  let support;
  if (env.MEDIAWELL_SUPPORT !== undefined) {
    if (!path.isAbsolute(env.MEDIAWELL_SUPPORT)) throw new Error('MEDIAWELL_SUPPORT must be an absolute app support path.');
    support = env.MEDIAWELL_SUPPORT;
  } else {
    const locations = supportLocations(path.join(home, 'Library/Application Support'));
    support = locations.support;
    if (!await fs.lstat(path.join(support, STAGING)).catch(() => null) && !await hasAppData(support) && (await legacyPlan(locations.legacy))?.copy.length)
      throw pending('Open MultiWell once so that it can bring over your Archive Search library, then run this command again.');
  }
  if (await fs.lstat(path.join(support, STAGING)).catch(() => null))
    throw pending('MultiWell has not finished bringing over your Archive Search library. Open MultiWell once so that it can finish, then run this command again.');
  return support;
}

// Helper deadlines: a lock probe is instant; relocation reads every catalogue several
// times (integrity check, digests before and after), allowed 10 MB/s plus 10 minutes.
export const HELPER_LIMITS = { input: 1024 * 1024, output: 1024 * 1024, probeMs: 60_000, baseMs: 10 * 60_000, bytesPerMs: 10_000 };

// The bundled base interpreter runs the engine's standard-library catalogue helper. It
// is bounded in input, output and time; on a timeout or an output flood it is killed and
// the refusal waits for its exit, so it never writes while a new attempt starts.
export function helper({ python, engine, limits = HELPER_LIMITS }, plan, timeout = limits.probeMs) {
  const input = JSON.stringify(plan);
  if (Buffer.byteLength(input) > limits.input) return Promise.reject(new MigrationDeferred('catalogue'));
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(python, ['-I', '-B', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); from rag_worker.desktop_relocation import main; main()', engine], {
        env: { PATH: '/usr/bin:/bin', LANG: 'en_GB.UTF-8', PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['pipe', 'pipe', 'ignore'], shell: false,
      });
    } catch { reject(new MigrationDeferred('runtime')); return; }
    let output = '', failure = null;
    const stop = reason => { if (!failure) { failure = reason; child.kill('SIGKILL'); } };
    const timer = setTimeout(() => stop('slow'), timeout);
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; if (output.length > limits.output) stop('catalogue'); });
    // The helper may exit before reading its plan (EPIPE); its exit decides.
    child.stdin.on('error', () => {});
    child.once('error', () => { clearTimeout(timer); reject(new MigrationDeferred(failure || 'runtime')); });
    child.once('exit', () => {
      clearTimeout(timer);
      if (failure) { reject(new MigrationDeferred(failure)); return; }
      try { const result = JSON.parse(output); result.ok ? resolve(result) : reject(new MigrationDeferred(result.error === 'database-busy' ? 'active' : 'catalogue')); }
      catch { reject(new MigrationDeferred('catalogue')); }
    });
    child.stdin.end(input);
  });
}

async function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

// Whether a Unix socket answers: refused or absent is no; anything else (including no
// reply in time, or a path too long to connect to) is treated as yes. Chromium's
// SingletonSocket is a link to a short temporary path, which is connected to directly.
// Connecting changes no file.
async function answers(socket) {
  const stat = await fs.lstat(socket).catch(() => null);
  if (!stat) return false;
  const target = stat.isSymbolicLink() ? path.resolve(path.dirname(socket), await fs.readlink(socket)) : socket;
  return new Promise(resolve => {
    const connection = net.connect({ path: target });
    const done = value => { connection.destroy(); resolve(value); };
    connection.once('connect', () => done(true));
    connection.once('error', error => done(error.code !== 'ECONNREFUSED' && error.code !== 'ENOENT'));
    connection.setTimeout(1500, () => done(true));
  });
}

// The old app (its Chromium singleton or content socket), or an engine holding its
// controller/ingestion lock or recording an active search: the deferral reason, or null.
// A running Archive Search always answers on its singleton socket. A live process number
// in the singleton lock without that answer is a stale lock or a reused number: still
// refused (nothing proves Archive Search closed), with guidance of its own.
const legacyActive = (legacy, dataRoots, tools) => appActive({ profile: legacy, content: path.join(legacy, 'cli', 'socket'), dataRoots, tools });

// `profile` holds the app's Chromium singleton, `content` its content socket.
export async function appActive({ profile, content, dataRoots, tools }) {
  const singleton = await fs.readlink(path.join(profile, 'SingletonLock')).catch(() => null);
  const pid = Number(singleton?.match(/-(\d+)$/)?.[1]);
  if (Number.isSafeInteger(pid) && pid > 0 && await alive(pid))
    return await answers(path.join(profile, 'SingletonSocket')) ? 'active' : 'stale-singleton';
  if ((await fs.lstat(content).catch(() => null))?.isSocket() && await answers(content)) return 'active';
  for (const data of dataRoots) if (inferenceActive(data)) return 'active';
  const locks = dataRoots.flatMap(data => ['desktop-controller.lock', 'ingestion.lock'].map(name => path.join(data, name)));
  return locks.length && (await helper(tools, { locks })).held ? 'active' : null;
}

// Engine operation records the new copy must not inherit as unfinished work: the engine
// recovers them itself on its next start, so Archive Search is asked to do that first.
// An unreadable record would block MediaWell's own guards, so it refuses as well.
export function interruptedWork(dataRoots) {
  const record = (filename, field) => {
    let raw;
    try { raw = readBounded(filename, 16 * 1024); } catch { defer('settings'); }
    if (raw === null) return null;
    try { return parseOperationRecord(raw, field); } catch { defer('settings'); }
  };
  for (const data of dataRoots) {
    if (['importing', 'processing', 'pausing'].includes(record(path.join(data, 'desktop-job.json'), 'state')?.state)) return true;
    for (const id of ['embedding', 'transcription', 'generation']) if (record(path.join(data, `desktop-model-${id}.json`), 'status')?.status === 'downloading') return true;
  }
  return false;
}

// Data roots (folders holding a catalogue) of the inventoried tree.
const catalogueFolders = entries => entries.filter(entry => entry.file && entry.parts.at(-1) === DATABASE).map(entry => entry.parts.slice(0, -1));

export async function freeBytes(folder) {
  for (let current = folder; ; current = path.dirname(current)) {
    const stat = await fs.statfs(current).catch(() => null);
    if (stat) return stat.bavail * stat.bsize;
    if (path.dirname(current) === current) return 0;
  }
}

// A real folder owned by this user that nobody else can change.
export async function privateFolder(folder, reason) {
  const stat = await fs.lstat(folder).catch(() => null);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || stat.mode & 0o022) defer(reason);
}

// Settings, old preferences and engine configuration of the staged copy are read with
// the app's own rules; nothing here repairs or rewrites them. A settings file the
// shared store would set aside as damaged, or one from a newer version, refuses the
// copy. Without a shared settings file, MediaWell seeds one from the old preferences
// and engine configuration when it first opens: that same seeding (and its write rule)
// runs here on the staged copy, so a refusal happens before commit, not after it.
// (A damaged Get started record is set aside by MediaWell itself, as before.)
async function validateStaged(staged, version) {
  try {
    const settings = await readPrivateJSON(path.join(staged, 'preferences/settings.json'));
    if (settings !== null && loadState(settings, { schema, appVersion: version, commands: commandAdapter, now: Date.now, newId: randomUUID }).problem) defer('settings');
    const preferences = await readPrivateJSON(path.join(staged, 'preferences/preferences-archive-search.json'));
    if (preferences !== null) validatePreferences(preferences);
    await readPrivateJSON(path.join(staged, 'data/private-desktop-config.json'));
    if (settings === null) await seededSettings({ support: staged, version });
  } catch (error) { if (error instanceof MigrationDeferred) throw error; defer('settings'); }
}

// Get started is read strictly by MediaWell: an example root must hold only its seed
// copies and the enumerated engine artefacts (the teaching module's own verifier), and
// the folder only the entries that module manages. The roots must also agree with the
// copied record as MediaWell's start-up reads it. A tracked example is at most one root,
// under its recorded name (or the removal name of the recorded example), owned by the
// recorded example and at the recorded folder identity, which the copy follows only when
// the record named the old folder exactly (retargetTeaching). Without a record (or with
// one MediaWell would set aside) MediaWell adopts one root by its own ownership record.
// Anything else would be an example MediaWell could neither open nor remove, so it
// refuses the copy before commit, while the old folder can still be tidied and retried.
async function checkTeaching(staged) {
  const folder = path.join(staged, 'teaching');
  const entries = await names(folder);
  if (!entries) return;
  const roots = [];
  for (const name of entries) {
    if (name === 'state.json' || name === '.DS_Store') continue;
    if (isTeachingRecovery(name)) {
      if (!(await fs.lstat(path.join(folder, name))).isFile()) defer('teaching-unknown');
      continue;
    }
    if (/^\.staging-[a-f0-9]{32}$/.test(name)) defer('teaching');
    if (name !== 'example' && !/^\.removing-[a-f0-9]{32}$/.test(name)) defer('teaching-unknown');
    roots.push(name);
  }
  let record;
  try { record = parseTeachingRecord(readBounded(path.join(folder, 'state.json'), 64 * 1024)); } catch { defer('settings'); }
  if (roots.length > 1) defer('teaching-unknown');
  if (!roots.length) return;
  const [name] = roots, root = path.join(folder, name);
  let expected;
  if (record?.exampleId) {
    const id = record.exampleId;
    if (name !== `.removing-${id}` && (name !== 'example' || record.rootName !== 'example')) defer('teaching-unknown');
    expected = { id, root: record.root };
  } else {
    let owned;
    try { owned = JSON.parse(readBounded(path.join(root, 'owned.json'), 64 * 1024) ?? 'null'); } catch { defer('teaching-unknown'); }
    if (owned?.format !== OWNED || !ID.test(owned.id) || name !== 'example' && name !== `.removing-${owned.id}`) defer('teaching-unknown');
    expected = { id: owned.id, root: null };
  }
  try { if (!await verifyRoot(root, expected)) defer('teaching-unknown'); } catch { defer('teaching-unknown'); }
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
  let raw, plan = null;
  try { raw = readBounded(path.join(staging, 'commit.json'), 1024 * 1024); } catch { defer('commit-damaged'); }
  if (raw !== null) {
    try { plan = JSON.parse(raw); } catch { plan = null; }
    if (plan?.format === FORMAT && Array.isArray(plan.entries) && plan.receipt) return { receipt: await commit(support, staging, plan, step) };
    // The record is published whole (temporary file, rename), so a process crash cannot
    // tear it. A damaged one is completed by no guess: if no copied folder was moved yet
    // it is an interrupted copy and is set aside below; otherwise nothing is touched.
    for (const name of COPIED) if (await fs.lstat(path.join(support, name)).catch(() => null)) defer('commit-damaged');
  }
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
export async function migrateLegacySupport({ legacy, support, python, engine, version, now = () => new Date(), step = () => {}, limits = HELPER_LIMITS }) {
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
  const tools = { python, engine, limits };
  let entries;
  try { entries = await inventory(legacy, plan.copy, DERIVED); } catch (error) { if (error instanceof Unsafe) defer(error.reason); throw error; }
  const dataRoots = catalogueFolders(entries).map(parts => path.join(legacy, ...parts));
  const busy = await legacyActive(legacy, dataRoots, tools);
  if (busy) defer(busy);
  if (teachingPending(legacy)) defer('teaching');
  if (interruptedWork(dataRoots)) defer('interrupted-work');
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
    const again = await legacyActive(legacy, dataRoots, tools);
    if (again) defer(again);
    await validateStaged(staged, version);
    const [given, resolved, target] = [path.resolve(legacy), await fs.realpath(legacy), await fs.realpath(support)];
    const databases = catalogueFolders(entries).map(parts => ({ path: path.join(staged, ...parts, DATABASE), old_roots: [given, resolved], new_root: target }));
    // Relocation writes only staged catalogues; created entries keep their names.
    const catalogueBytes = entries.filter(e => e.file && e.parts.at(-1).startsWith(DATABASE)).reduce((sum, e) => sum + e.size, 0);
    const catalogues = databases.length ? (await helper(tools, { databases }, limits.baseMs + catalogueBytes / limits.bytesPerMs)).databases : [];
    for (const name of await names(staged)) if (!plan.copy.includes(name)) defer('catalogue');
    const teachingRetargeted = await retargetTeaching(legacy, staged);
    await checkTeaching(staged);
    await step('validated');
    // Last source check, after every staged transformation and just before the commit
    // record exists: the copy is the old folder as it was at this time, recorded as such.
    if (!await unchanged(legacy, entries, plan.copy, DERIVED)) defer('changed');
    const last = await legacyActive(legacy, dataRoots, tools);
    if (last) defer(last);
    const checkedAt = now().toISOString();
    // Durability before the record: changed staged files, then every staged folder
    // (deepest first), with fsync. The receipt follows the folder renames (commit()).
    for (const database of databases) for (const suffix of ['', '-wal']) await syncFile(database.path + suffix);
    await syncFile(path.join(staged, 'teaching/state.json'));
    for (const item of [...created].reverse()) if (!item.file) await syncFolder(item.path);
    const receipt = {
      format: FORMAT, from: LEGACY_PRODUCT, to: PRODUCT, version, migratedAt: now().toISOString(),
      copied: plan.copy, notCopied: plan.regenerated, browserProfileEntries: plan.browser, kept: recovered.kept,
      files: copied.files, bytes: copied.bytes, credentialEnvelopes: entries.filter(e => e.file && e.parts[0] === 'keys' && e.parts.at(-1).endsWith('.key')).length,
      catalogues: catalogues.map(({ identity, ...counts }) => counts), teachingRetargeted,
      // MediaWell never writes the old folder. The copy is the old folder as it was when
      // last checked; later changes there (if Archive Search is used again) are not in it.
      sourceCheckedAt: checkedAt,
    };
    const commitPlan = { format: FORMAT, receipt, entries: [] };
    for (const name of plan.copy) {
      const stat = await fs.lstat(path.join(staged, name), { bigint: true });
      commitPlan.entries.push({ name, dev: String(stat.dev), ino: String(stat.ino) });
    }
    // Published whole: a temporary file, synced, renamed into place, folder synced.
    await replacePrivate(path.join(staging, 'commit.json'), JSON.stringify(commitPlan));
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
