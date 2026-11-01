// Moves the existing library into the vault My library, with the old data left as it is.
// Plan: docs/plans/2026-10-31-mediawell-screen-redesign/note-22-one-index-per-vault-obstacles.md.
//
// Nothing starts this. No part of the app imports this module; it runs only from
// desktop/mediawell-library-cli.mjs, when a person gives the command. `start` builds and proves
// the new side and leaves the old side live. `useLibrarySide` is a second command, and it is the
// only thing that changes which side the app opens.
//
// The rules this module exists to hold:
// - The old folder is only read. The catalogue goes through SQLite's backup API on a read-only
//   connection; every other file is an APFS clone or a full copy, never a hard link, so no later
//   write to the new side can reach it. Nothing here deletes or renames anything in it.
// - Every stage is recorded whole in vaults/library-migration.json (temporary file, rename, folder
//   flush), and a stage repeats safely, so a crash anywhere resumes at the unrecorded stage.
// - The old folder is proven unchanged before the new side is called verified, and again before
//   the switch. If it changed, what was built is set aside, never deleted, and built again.
// - The app reads only the state's `live` field, once per run. Until it says `vault`, the app is as
//   it was. While this holds its lock the app will not open, and nothing is recorded while the app
//   is up (the claims are explained in desktop/mediawell-support.cjs).
// - Staging is a private folder of its own. Nothing is written into it until every level is proven
//   a real folder and not the old folder under another name.
// - Before the first switch the new side is proven again in full, as it now stands.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { MigrationDeferred, HELPER_LIMITS, appActive, freeBytes, helper, interruptedWork, privateFolder } from './mediawell-migration.mjs';
import { Unsafe, hashFile, inventory, replacePrivate, syncFile, syncFolder } from './mediawell-migration-files.mjs';
import { BrowseRefused } from './mediawell-browse.mjs';
import { keptVaultExists, registerKeptVault, volumeIdentity } from './mediawell-vaults.mjs';
import { LIBRARY_FORMAT, appRunning, libraryStateFile, migrationLockFile, vaultIndexFolder } from './mediawell-support.cjs';

export const LIBRARY_NAME = 'My library';
const DATABASE = 'session-search.sqlite3';
// Stages, in order. `ready` means built, proven and registered, with the old side still live.
export const STAGES = ['prepared', 'catalogue', 'files', 'relocated', 'verified', 'published', 'ready'];
const ID = /^[0-9a-f]{32}$/;
// The catalogue's own files, exactly: they reach the new side through the backup API. Any other
// file, whatever its name starts with, is copied and verified.
const CATALOGUE_FILES = new Set([DATABASE, `${DATABASE}-wal`, `${DATABASE}-shm`, `${DATABASE}-journal`]);
// Not part of the library: Finder metadata, SQLite's index, the leases and the live search marker.
const DERIVED = new Set([`${DATABASE}-shm`, 'desktop-controller.lock', 'ingestion.lock', 'desktop-inference-active.json']);
const MARGIN = 512 * 1024 * 1024;

// What the first switch checks, in order, for the command to show as it goes.
export const CHECKS = {
  'check:old-library': 'Checking that the old library has not changed.',
  'check:identity': 'Checking that this is the folder that was proven.',
  'check:catalogue': 'Comparing the schema, every table and saved research with the old catalogue.',
  'check:files': 'Reading every copied file against its original.',
  'check:last': 'Checking the old library one last time.',
};

export const REASONS = {
  active: 'MultiWell, or its engine, appears to be running. Quit MultiWell, then try again.',
  'app-up': 'MultiWell is open, or did not close cleanly, so nothing was switched. Quit it, or open and quit it once, then try again.',
  'staging-unsafe': 'The folder the new library is built in is not a private folder of its own, so nothing was copied. Your library is unchanged.',
  unbound: 'Some sources stored in your library could not be matched to their copies, so My library is not ready. The old library stays live. The sources are listed.',
  'stale-singleton': 'MultiWell may not have closed cleanly. Open MultiWell and quit it normally, then try again.',
  'interrupted-work': 'MultiWell has an unfinished import, processing job or model download. Open MultiWell, let it recover them, quit it, then try again.',
  busy: 'Another copy of this migration is running.',
  link: 'Your library folder contains links, so nothing was copied.',
  hardlink: 'Your library folder contains files with more than one name, so nothing was copied.',
  special: 'Your library folder contains items that are not ordinary files or folders, so nothing was copied.',
  ownership: 'Your library folder contains items owned by another user, so nothing was copied.',
  permissions: 'Your library folder contains items that other users can change, so nothing was copied.',
  depth: 'Your library folder is nested too deeply to copy safely.',
  size: 'Your library folder has too many items to copy safely.',
  space: 'There is not enough free disk space. Free some space, then try again.',
  changed: 'Your library changed during the migration. Quit MultiWell and start the migration again; the new copy will be rebuilt.',
  'copy-mismatch': 'A copied file did not match its original. The copy was set aside. Start the migration again.',
  'catalogue-mismatch': 'The copied catalogue did not match the original. The copy was set aside. Start the migration again.',
  catalogue: 'Your catalogue could not be checked, so nothing went live.',
  settings: 'A library record could not be read safely, so nothing was copied.',
  slow: 'Checking your catalogue did not finish in time. Try again; the migration resumes.',
  runtime: 'The tools needed to check your catalogue are missing.',
  support: 'The MultiWell support folder is not a private folder owned by you.',
  'state-damaged': 'The migration state could not be read. Nothing was changed.',
  'commit-damaged': 'The prepared library is not the one that was checked. Nothing went live.',
  collision: 'Something already exists where the new library belongs. Nothing was overwritten.',
  'name-taken': `You already have a vault called ${LIBRARY_NAME}. Rename it, then try again.`,
  'not-ready': 'The new library is not ready. Finish the migration first.',
  'not-migrated': 'There is no migration to switch.',
  'already-live': 'My library is already live. Nothing was changed.',
  'vault-missing': 'The vault My library is no longer in your vaults, so it cannot go live.',
  'index-damaged': 'The new library failed its check, so the old library stays live.',
  unexpected: 'The migration stopped. Your library is unchanged and the migration resumes when you start it again.',
};

export class LibraryDeferred extends Error {
  constructor(reason) { super(REASONS[reason] || REASONS.unexpected); this.reason = REASONS[reason] ? reason : 'unexpected'; }
}
const defer = reason => { throw new LibraryDeferred(reason); };

function placesOf(support) {
  const vaults = path.join(support, 'vaults'), staging = path.join(vaults, '.library-staging');
  return { support, vaults, staging, staged: path.join(staging, 'index'), partial: path.join(staging, 'partial'),
    data: path.join(support, 'data'), profile: path.join(support, 'browser'), content: path.join(support, 'cli', 'socket'),
    state: libraryStateFile(support), lock: migrationLockFile(support) };
}

async function readState(places) {
  let raw;
  try { raw = await fs.readFile(places.state, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; defer('state-damaged'); }
  let state;
  try { state = JSON.parse(raw); } catch { defer('state-damaged'); }
  if (state?.format !== LIBRARY_FORMAT || !STAGES.includes(state.phase) || !['old', 'vault'].includes(state.live) || !ID.test(state.vaultId ?? '')) defer('state-damaged');
  return state;
}

const appIsDown = places => { if (appRunning(places.support)) defer('app-up'); };

// `checked` runs between the last look for the app and the write: the narrowest gap there is, and
// the app closes it from its side by finding the lock. Tests stand in it.
async function writeState(places, state, checked = () => {}) {
  appIsDown(places);
  await checked('state:checked');
  await replacePrivate(places.state, JSON.stringify(state, null, 2) + '\n');
  await syncFolder(places.vaults);
  return state;
}

// One migration at a time, across processes. A lock whose process has gone is stale: that is
// the crash this design expects.
// It appears whole, by link, so the app starting at that moment never reads an empty lock.
async function exclusive(places, work) {
  const claim = `${places.lock}.${process.pid}`;
  await fs.writeFile(claim, String(process.pid), { mode: 0o600 });
  try {
    for (let attempt = 0; ; attempt++) {
      try { await fs.link(claim, places.lock); break; }
      catch (error) {
        if (error.code !== 'EEXIST' || attempt) throw error;
        const pid = Number(await fs.readFile(places.lock, 'utf8').catch(() => 0));
        let alive = false;
        if (pid > 0) try { process.kill(pid, 0); alive = true; } catch (failure) { alive = failure.code !== 'ESRCH'; }
        if (alive) defer('busy');
        await fs.unlink(places.lock).catch(() => {});
      }
    }
  } finally { await fs.unlink(claim).catch(() => {}); }
  try { return await work(); } finally { await fs.unlink(places.lock).catch(() => {}); }
}

async function refusals(work) {
  try { return await work(); } catch (error) {
    if (error instanceof LibraryDeferred) throw error;
    if (error instanceof MigrationDeferred || error instanceof Unsafe) throw new LibraryDeferred(error.reason);
    throw Object.assign(new LibraryDeferred('unexpected'), { cause: error });
  }
}

async function folders(places) {
  await privateFolder(places.support, 'support');
  await fs.mkdir(places.vaults, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  await privateFolder(places.vaults, 'support');
}

const sameFile = (one, other) => !!one && !!other && one.dev === other.dev && one.ino === other.ino;

// A real, private folder that is not the old folder under another name. Absent passes: the
// caller decides whether that matters.
async function ownFolder(places, folder) {
  const [seen, old] = await Promise.all([fs.lstat(folder, { bigint: true }).catch(() => null), fs.lstat(places.data, { bigint: true }).catch(() => null)]);
  if (seen && (seen.isSymbolicLink() || !seen.isDirectory() || Number(seen.uid) !== process.getuid() || Number(seen.mode) & 0o022 || sameFile(seen, old))) defer('staging-unsafe');
  return seen;
}

// Every level of staging, before anything is written there. A recursive mkdir would accept a link
// to a folder, and the copy would then land on the original. Each level is made alone, and only
// when asked. Support and vaults are proven by folders().
async function stagingSafe(places, { make = false } = {}) {
  for (const folder of [places.staging, places.staged]) {
    if (make) await fs.mkdir(folder, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (!await ownFolder(places, folder)) return;
  }
}

// The old folder's entries and their digest. Any later write, new file or removal changes it.
// Folder `data` itself is compared by its entries: opening the catalogue read-only adds SQLite's
// own -shm and an empty -wal beside it, and neither is library content. A non-empty -wal is
// content, and stays in. Reads stat results only: no file in the old folder is opened.
async function oldSide(places) {
  const skip = (parts, file) => file && (parts.at(-1) === '.DS_Store' || parts.length === 2 && DERIVED.has(parts[1]));
  const entries = (await inventory(places.support, ['data'], skip)).filter(entry => !(entry.parts.length === 2 && entry.parts[1] === `${DATABASE}-wal` && !entry.size));
  const sha = createHash('sha256');
  for (const entry of entries) sha.update(JSON.stringify([entry.parts.join('/'), entry.parts.length > 1 ? entry.identity : 'root']) + '\n');
  return { entries, digest: sha.digest('hex') };
}

// Whether the app is closed, and the old folder as it stands.
async function survey(places, tools) {
  if (!(await fs.lstat(path.join(places.data, DATABASE)).catch(() => null))?.isFile()) return null;
  const { entries, digest } = await oldSide(places);
  if (entries.some(entry => entry.file && entry.parts.length > 2 && CATALOGUE_FILES.has(entry.parts.at(-1)))) defer('catalogue');
  const busy = await appActive({ profile: places.profile, content: places.content, dataRoots: [places.data], tools });
  if (busy) defer(busy);
  if (interruptedWork([places.data])) defer('interrupted-work');
  const inCatalogue = entry => entry.parts.length === 2 && CATALOGUE_FILES.has(entry.parts[1]);
  const copies = entries.filter(entry => entry.parts.length > 1 && !inCatalogue(entry));
  const catalogueBytes = entries.filter(inCatalogue).reduce((sum, entry) => sum + entry.size, 0);
  return { digest, copies, catalogueBytes, fileBytes: copies.reduce((sum, entry) => sum + entry.size, 0), files: copies.filter(entry => entry.file).length };
}

// APFS clones share blocks until one side writes, and that write goes to new blocks, so it cannot
// reach the old file. Whether this disk can clone is asked of clonefile(2) itself: Node's
// COPYFILE_FICLONE_FORCE answers ENOSYS on current macOS, and plain COPYFILE_FICLONE falls back to a
// full copy without saying so. That fallback is safe, only larger: the answer here sets the space check.
async function strategyFor(places, sourceFile, wanted, tools) {
  if (!wanted || !sourceFile) return 'copy';
  const probe = path.join(places.vaults, '.library-clone-probe');
  await fs.rm(probe, { force: true });
  try { return (await helper(tools, { clone_probe: { source: sourceFile, target: probe } })).cloned ? 'clone' : 'copy'; } catch { return 'copy'; }
  finally { await fs.rm(probe, { force: true }); }
}

// Built, then renamed in, so a name in the staged folder means a whole file.
async function placeFile(source, target, partial, strategy) {
  await fs.rm(partial, { force: true });
  await fs.copyFile(source, partial, strategy === 'clone' ? constants.COPYFILE_FICLONE : 0);
  await fs.chmod(partial, 0o600);
  await syncFile(partial);
  await fs.rename(partial, target);
}

async function placeFiles(places, source, strategy, step) {
  // Entries come parents first, so a file's folder has been proven before anything lands in it.
  for (const entry of source.copies) {
    const target = path.join(places.staged, ...entry.parts.slice(1));
    if (!entry.file) {
      await fs.mkdir(target, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      await ownFolder(places, target);
      continue;
    }
    if (await fs.lstat(target).catch(() => null)) continue;
    await step('files:entry');
    await placeFile(path.join(places.support, ...entry.parts), target, places.partial, strategy);
  }
}

// Every old file against its copy in `folder`, read in full, and no extra entries. Returns false on
// any difference. A copy that shares an inode with its source would be a link, which is never allowed.
async function filesMatch(places, source, folder) {
  const expected = new Set([DATABASE, ...source.copies.map(entry => entry.parts.slice(1).join('/'))]);
  const found = (await inventory(path.dirname(folder), [path.basename(folder)])).slice(1).map(entry => entry.parts.slice(1).join('/'));
  if (found.length !== expected.size || found.some(name => !expected.has(name))) return false;
  for (const entry of source.copies) {
    if (!entry.file) continue;
    const from = path.join(places.support, ...entry.parts), to = path.join(folder, ...entry.parts.slice(1));
    const [one, other] = await Promise.all([fs.lstat(from, { bigint: true }), fs.lstat(to, { bigint: true })]);
    if (other.nlink !== 1n || one.ino === other.ino && one.dev === other.dev || await hashFile(from) !== await hashFile(to)) return false;
  }
  return true;
}

// Copied JSON files that still name the old folder, as 'path in the library' -> how many times.
// Reported with the catalogue's stored paths, never rewritten: these files are the app's own, and a
// byte-for-byte copy is what the check above proves. Python's JSON writes `/` plainly, others as `\/`.
async function oldPathsInJson(places, source, roots) {
  const needles = [...new Set(roots.flatMap(root => [`${root}/`, `${root}/`.replaceAll('/', '\\/')]))].map(text => Buffer.from(text));
  const found = {};
  for (const entry of source.copies) {
    if (!entry.file || !entry.parts.at(-1).toLowerCase().endsWith('.json')) continue;
    const bytes = await fs.readFile(path.join(places.staged, ...entry.parts.slice(1)));
    // The largest count, not the sum: one spelling can sit inside another.
    const times = Math.max(...needles.map(needle => {
      let count = 0;
      for (let at = bytes.indexOf(needle); at >= 0; at = bytes.indexOf(needle, at + needle.length)) count++;
      return count;
    }));
    if (times) found[entry.parts.slice(1).join('/')] = times;
  }
  return found;
}

/** `oldPathsLeft` in plain words. No absolute path: table columns and places inside the library. */
export function oldPathsNote(left) {
  const places = Object.entries(left ?? {});
  if (!places.length) return 'Nothing stored in the new library still names the old library folder.';
  const total = places.reduce((sum, [, times]) => sum + times, 0);
  const named = places.slice(0, 10).map(([place, times]) => `${place} (${times})`).join(', ');
  const more = places.length > 10 ? ` and ${places.length - 10} more places` : '';
  return `${total} stored ${total === 1 ? 'value still names' : 'values still name'} the old library folder, in ${named}${more}. They were not changed, and they work only while the old folder stays, so keep it.`;
}

async function syncTree(folder) {
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) if (entry.isDirectory()) await syncTree(path.join(folder, entry.name));
  await syncFolder(folder);
}

// What was built is kept for inspection under a new name; only the stage goes back. An index that
// was once live may hold later work, which is why nothing here is ever deleted.
async function setAside(places, state, now) {
  const kept = `.library-kept-${now().toISOString().replace(/[:.]/g, '-')}`, folder = path.join(places.vaults, kept);
  const index = vaultIndexFolder(places.support, state.vaultId);
  let used = false;
  for (const [from, name] of [[places.staging, 'staging'], [index, 'index']]) {
    if (!await fs.lstat(from).catch(() => null)) continue;
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    await fs.rename(from, path.join(folder, name));
    used = true;
  }
  return writeState(places, { ...state, phase: 'prepared', kept: [...state.kept, ...used ? [kept] : []], staged: null, counts: null, unbound: [], verifiedAt: null, switchedAt: null, updatedAt: now().toISOString() });
}

const reached = (state, stage) => !!state && STAGES.indexOf(state.phase) >= STAGES.indexOf(stage);
const helperTime = ({ limits }, bytes) => limits.baseMs + bytes / limits.bytesPerMs;

/**
 * Builds and proves My library, resuming wherever an earlier run stopped. The old side stays live.
 * Returns { outcome: 'none' | 'ready', state? }; throws LibraryDeferred (fixed text, `reason`) when
 * it must not proceed. `step` is the test seam, called at every stage's `:start`, `:done` (the work
 * is finished, not yet recorded) and `:recorded`, and before each file. `clone: false` forces
 * full copies. `free` and `volumeOf` are for tests.
 */
export async function startLibraryMigration({ support, python, engine, now = () => new Date(), step = () => {}, limits = HELPER_LIMITS, clone = true, free = freeBytes, volumeOf = volumeIdentity }) {
  if (typeof support !== 'string' || !path.isAbsolute(support)) throw new TypeError('The support folder must be absolute.');
  const places = placesOf(support), tools = { python, engine, limits };
  return refusals(async () => {
    if (!(await fs.lstat(path.join(places.data, DATABASE)).catch(() => null))) return { outcome: 'none' };
    await folders(places);
    return exclusive(places, async () => {
      let state = await readState(places);
      if (state?.live === 'vault') defer('already-live');
      appIsDown(places);
      await stagingSafe(places);
      const source = await survey(places, tools);
      if (!source) return { outcome: 'none' };
      const summary = { digest: source.digest, files: source.files, bytes: source.fileBytes + source.catalogueBytes };
      if (state && state.source.digest !== source.digest) state = await setAside(places, { ...state, source: summary }, now);
      // A run stopped after setting a bad copy aside, before recording it.
      const stagedDatabase = path.join(places.staged, DATABASE);
      if (reached(state, 'catalogue') && !reached(state, 'verified') && !await fs.lstat(stagedDatabase).catch(() => null)) state = await writeState(places, { ...state, phase: 'prepared' });
      const stage = async (name, work) => {
        if (reached(state, name)) return;
        await step(`${name}:start`);
        await stagingSafe(places);
        const fields = await work();
        await step(`${name}:done`);
        state = await writeState(places, { ...state, ...fields, phase: name, updatedAt: now().toISOString() }, step);
        await step(`${name}:recorded`);
      };

      if (!state) {
        await step('prepared:start');
        const first = source.copies.find(entry => entry.file);
        const strategy = await strategyFor(places, first && path.join(support, ...first.parts), clone, tools);
        // The catalogue is always a full copy, then relocated in a log beside it. Clones take
        // almost nothing; a full copy takes what the files take.
        const needed = source.catalogueBytes * 2.2 + (strategy === 'clone' ? 0 : source.fileBytes * 1.1) + MARGIN;
        if (await free(support) < needed) defer('space');
        const vaultId = randomBytes(16).toString('hex');
        await step('prepared:done');
        state = await writeState(places, { format: LIBRARY_FORMAT, vaultId, phase: 'prepared', live: 'old', strategy, startedAt: now().toISOString(), updatedAt: now().toISOString(),
          source: summary, counts: null, staged: null, unbound: [], verifiedAt: null, switchedAt: null, kept: [] }, step);
        await step('prepared:recorded');
      }

      const real = await fs.realpath(support), finalRoot = path.join(real, 'vaults', 'indexes', state.vaultId);
      const roots = [places.data, await fs.realpath(places.data)];
      // Spelled with no link in it: source bindings are opened one name at a time, links refused.
      const stagedReal = path.join(real, path.relative(support, places.staged));

      await stage('catalogue', async () => {
        await stagingSafe(places, { make: true });
        await helper(tools, { backup: { source: path.join(places.data, DATABASE), target: stagedDatabase } }, helperTime(tools, source.catalogueBytes));
      });
      await stage('files', async () => { await placeFiles(places, source, state.strategy, step); await fs.rm(places.partial, { force: true }); });
      await stage('relocated', async () => {
        await helper(tools, { databases: [{ path: stagedDatabase, old_roots: roots, new_root: finalRoot }] }, helperTime(tools, source.catalogueBytes));
        const { unbound } = await helper(tools, { rebind: { path: stagedDatabase, old_roots: roots, new_root: finalRoot, staged_root: stagedReal } }, helperTime(tools, state.source.bytes));
        if (unbound.length) {
          state = await writeState(places, { ...state, unbound, updatedAt: now().toISOString() }, step);
          throw Object.assign(new LibraryDeferred('unbound'), { unbound });
        }
        return { unbound: [] };
      });
      await stage('verified', async () => {
        const last = await survey(places, tools);
        if (last?.digest !== state.source.digest) defer('changed');
        const report = await helper(tools, { compare: { source: path.join(places.data, DATABASE), staged: stagedDatabase, source_roots: roots, staged_root: stagedReal, new_root: finalRoot } },
          helperTime(tools, state.source.bytes * 2));
        if (!report.same) { state = await setAside(places, state, now); defer('catalogue-mismatch'); }
        if (!await filesMatch(places, source, places.staged)) { state = await setAside(places, state, now); defer('copy-mismatch'); }
        await syncFile(stagedDatabase);
        await syncTree(places.staged);
        const seen = await fs.lstat(places.staged, { bigint: true });
        const oldPathsLeft = { ...report.oldPathsLeft, ...await oldPathsInJson(places, source, roots) };
        return { counts: report.counts, tables: report.tables, references: report.references, oldPathsLeft, verifiedAt: now().toISOString(), staged: { dev: String(seen.dev), ino: String(seen.ino) } };
      });
      await stage('published', async () => {
        const target = vaultIndexFolder(support, state.vaultId);
        const [from, to] = await Promise.all([fs.lstat(places.staged, { bigint: true }).catch(() => null), fs.lstat(target, { bigint: true }).catch(() => null)]);
        const recorded = seen => seen && String(seen.dev) === state.staged.dev && String(seen.ino) === state.staged.ino;
        if (from) {
          if (!recorded(from)) defer('commit-damaged');
          if (to) defer('collision');
          await fs.mkdir(path.dirname(target), { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
          await ownFolder(places, path.dirname(target));
          await fs.rename(places.staged, target);
          await syncFolder(path.dirname(target));
          await syncFolder(places.vaults);
        } else if (!recorded(to)) defer('commit-damaged');
      });
      await stage('ready', async () => {
        const folder = path.join(real, 'vaults', 'kept', state.vaultId), record = path.join(real, 'vaults', 'records', state.vaultId);
        for (const place of [folder, record]) await fs.mkdir(place, { recursive: true, mode: 0o700 });
        appIsDown(places);
        try { await registerKeptVault(support, { id: state.vaultId, name: LIBRARY_NAME, folder, record, volumeOf, now }); }
        catch (error) { if (error instanceof BrowseRefused) defer('name-taken'); throw error; }
        await fs.rmdir(places.staging).catch(() => {});
      });
      return { outcome: 'ready', state };
    });
  });
}

// Everything `verified` proved, against the index as it now stands, and the folder it was proved
// on. Time is accepted here: this is the last moment the old side is the only copy that counts.
// After the first switch the index may rightly differ, so only its identity and integrity count.
async function proveIndex({ places, state, source, index, tools, step }) {
  await step('check:identity');
  const seen = await fs.lstat(index, { bigint: true }).catch(() => null);
  if (!seen?.isDirectory() || seen.isSymbolicLink() || String(seen.dev) !== state.staged.dev || String(seen.ino) !== state.staged.ino) defer('index-damaged');
  const database = path.join(index, DATABASE);
  if (state.switchedAt) {
    if (!(await helper(tools, { counts: { path: database } }, helperTime(tools, state.source.bytes))).intact) defer('index-damaged');
    return;
  }
  const damaged = differences => Object.assign(new LibraryDeferred('index-damaged'), { differences });
  const real = await fs.realpath(places.support), finalRoot = path.join(real, 'vaults', 'indexes', state.vaultId);
  await step('check:catalogue');
  const report = await helper(tools, { compare: { source: path.join(places.data, DATABASE), staged: database, source_roots: [places.data, await fs.realpath(places.data)], staged_root: finalRoot, new_root: finalRoot } },
    helperTime(tools, state.source.bytes * 2));
  if (!report.same) throw damaged(report.differences);
  await step('check:files');
  if (!await filesMatch(places, source, index)) throw damaged(['files']);
  // The checks above take a while, and an older build holds no lock.
  await step('check:last');
  if ((await survey(places, tools))?.digest !== state.source.digest) defer('changed');
}

/**
 * Chooses which side the app opens: 'vault' or 'old'. The change is one atomic write. The app must
 * be closed. The first move to the vault proves the whole new side again, reporting each check to
 * `step` under CHECKS, so a library used or damaged in between is never left behind. Going back
 * changes no data, but anything done on the vault side since is not in the old side: it stays in
 * the vault's index.
 */
export async function useLibrarySide({ support, side, python, engine, now = () => new Date(), step = () => {}, limits = HELPER_LIMITS }) {
  if (typeof support !== 'string' || !path.isAbsolute(support) || !['old', 'vault'].includes(side)) throw new TypeError('Choose the old side or the vault side.');
  const places = placesOf(support), tools = { python, engine, limits };
  return refusals(async () => {
    await privateFolder(support, 'support');
    if (!await fs.lstat(places.state).catch(() => null)) defer('not-migrated');
    await privateFolder(places.vaults, 'support');
    return exclusive(places, async () => {
      let state = await readState(places);
      if (state.phase !== 'ready') defer('not-ready');
      if (state.live === side) return { outcome: 'unchanged', state };
      appIsDown(places);
      const index = vaultIndexFolder(support, state.vaultId);
      let source = null;
      if (side === 'vault') {
        await step('check:old-library');
        source = await survey(places, tools);
        if (source?.digest !== state.source.digest) defer('changed');
        if (!await keptVaultExists(support, state.vaultId)) defer('vault-missing');
      }
      const busy = await appActive({ profile: places.profile, content: places.content, dataRoots: [places.data, index], tools });
      if (busy) defer(busy);
      if (interruptedWork([places.data, index])) defer('interrupted-work');
      if (side === 'vault') await proveIndex({ places, state, source, index, tools, step });
      await step('switch:start');
      state = await writeState(places, { ...state, live: side, updatedAt: now().toISOString(), switchedAt: side === 'vault' ? now().toISOString() : state.switchedAt }, step);
      await step('switch:recorded');
      return { outcome: 'switched', state };
    });
  });
}

const OLD_SIDE_CHANGED = 'The old library has changed since My library went live. An older copy of MultiWell may have been used on it. What was done there is not in My library, and the app opens My library. Nothing was changed.';
const OLD_SIDE_GONE = 'The old library folder could not be read, so MultiWell cannot say whether it changed since My library went live.';

// Reads only: no folder is created and no file in the old side is opened.
export async function libraryStatus({ support }) {
  const places = placesOf(support);
  const state = await refusals(() => readState(places));
  if (!state) return { phase: 'none', live: 'old' };
  const { format, staged, ...shown } = state;
  if (state.live === 'vault') {
    const digest = await oldSide(places).then(side => side.digest, () => null);
    if (digest !== state.source.digest) shown.warning = digest ? OLD_SIDE_CHANGED : OLD_SIDE_GONE;
  }
  return shown;
}
