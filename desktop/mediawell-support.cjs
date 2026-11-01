'use strict';
// MediaWell's application support folder, checked before anything uses it: before the
// Chromium profile path, the single-instance lock or any folder is created there. It
// runs synchronously at startup (Electron needs profile paths before it is ready).
// The same rule as the migration's private-folder check: a real folder, owned by this
// user, that nobody else can change. A missing folder is created without following a
// link: a non-recursive mkdir inside a parent that passes the same check.
const fs = require('node:fs');
const path = require('node:path');

const SUPPORT_REFUSED = {
  message: 'MultiWell cannot use its application support folder.',
  detail: 'The MediaWell folder in your Library’s Application Support folder, or the browser folder inside it, is not a private folder owned by you. MultiWell has not changed it or your Archive Search files. Move it aside, or make it a folder only you can change, then open MultiWell again.',
};

function privateDirectory(stat, uid) {
  return !!stat && stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === uid && !(stat.mode & 0o022);
}

// { ok: true, created } or { ok: false }. Never writes into an existing entry, never
// follows a link, never changes modes. The parent (Application Support, or a test's
// isolated root) must be a real folder owned by this user. Chromium's profile folder
// inside it (browser) is checked by the same rule before Electron is pointed at it: it
// may be absent (Chromium creates it), never a link, a file or a folder others can change.
function prepareSupport(support, { uid = process.getuid() } = {}) {
  try { return check(support, uid); } catch { return { ok: false }; }
}

function check(support, uid) {
  if (typeof support !== 'string' || !path.isAbsolute(support) || support.includes('\0')) return { ok: false };
  const parent = fs.lstatSync(path.dirname(support), { throwIfNoEntry: false });
  if (!parent || !parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== uid) return { ok: false };
  let stat = fs.lstatSync(support, { throwIfNoEntry: false });
  let created = false;
  if (!stat) {
    try { fs.mkdirSync(support, { mode: 0o700 }); created = true; }
    catch (error) { if (error.code !== 'EEXIST') return { ok: false }; }
    stat = fs.lstatSync(support, { throwIfNoEntry: false });
  }
  if (!privateDirectory(stat, uid)) return { ok: false };
  const browser = fs.lstatSync(path.join(support, 'browser'), { throwIfNoEntry: false });
  if (browser && !privateDirectory(browser, uid)) return { ok: false };
  return { ok: true, created };
}

// Where the library is, and which side of the My library migration is live. The state file is
// published whole by desktop/mediawell-library-migration.mjs. Without one, nothing has been
// migrated and the library is <support>/data, as it always was. A damaged state refuses rather
// than opening the wrong side.
//
// The app decides once per process: joinLibrary, at startup, resolves the side and pins it, and
// libraryData then returns that value, so main and the engine cannot disagree within a run. A
// process that never joins (a command-line tool) reads the state at each use.
//
// The app and the migration each publish a claim and then look for the other's, in that order: the
// app its marker then the lock, the migration its lock then the marker. Whichever comes second sees
// the first, so a pointer write can never pass an app that has already chosen a side.
const LIBRARY_FORMAT = 'multiwell-library-migration/1';
const VAULT_ID = /^[0-9a-f]{32}$/;
const libraryStateFile = support => path.join(support, 'vaults', 'library-migration.json');
const vaultIndexFolder = (support, id) => path.join(support, 'vaults', 'indexes', id);
const migrationLockFile = support => path.join(support, 'vaults', '.library-migration.lock');
// In the Chromium profile folder: it is not app data, so an Archive Search copy still sees an
// empty MediaWell, and it exists for exactly as long as an app can.
const appMarkerFile = support => path.join(support, 'browser', '.multiwell-app-running');
const LIBRARY_UNREADABLE = 'MultiWell could not tell where your library is. Nothing was changed.';
const LIBRARY_REFUSED = {
  migrating: { message: 'MultiWell cannot open while your library is being moved.', detail: 'The move into My library is running. Nothing has been changed by opening MultiWell. Let the move finish, then open MultiWell again.' },
  unreadable: { message: 'MultiWell could not tell where your library is.', detail: 'The record of which library is live could not be read, so MultiWell did not start. Nothing was changed.' },
};
const pinned = new Map();

function resolvedLibrary(support, uid) {
  let raw;
  try { raw = fs.readFileSync(libraryStateFile(support), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return path.join(support, 'data'); throw new Error(LIBRARY_UNREADABLE); }
  let state;
  try { state = JSON.parse(raw); } catch { throw new Error(LIBRARY_UNREADABLE); }
  if (state?.format !== LIBRARY_FORMAT || !['old', 'vault'].includes(state.live) || typeof state.vaultId !== 'string' || !VAULT_ID.test(state.vaultId)) throw new Error(LIBRARY_UNREADABLE);
  if (state.live === 'old') return path.join(support, 'data');
  const root = vaultIndexFolder(support, state.vaultId);
  if (!privateDirectory(fs.lstatSync(root, { throwIfNoEntry: false }), uid)) throw new Error(LIBRARY_UNREADABLE);
  return root;
}

function libraryData(support, { uid = process.getuid() } = {}) {
  return pinned.get(path.resolve(support)) ?? resolvedLibrary(support, uid);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

// Whether the process a claim file names is running. A claim whose process has gone is stale: that
// is the crash this design expects. One that cannot be read proves nothing closed, so it counts.
function claimHeld(filename) {
  let raw;
  try { raw = fs.readFileSync(filename, 'utf8'); }
  catch (error) { return error.code !== 'ENOENT' && error.code !== 'ENOTDIR'; }
  const pid = Number(raw);
  return !(Number.isSafeInteger(pid) && pid > 0) || alive(pid);
}

const migrationRunning = support => claimHeld(migrationLockFile(support));
const appRunning = support => claimHeld(appMarkerFile(support));

// Startup, before anything uses the library. { ok: true, data }, with the marker held and the side
// pinned, or { ok: false, reason } with neither: the app must then quit without starting an engine.
function joinLibrary(support, { uid = process.getuid() } = {}) {
  const root = path.resolve(support), marker = appMarkerFile(root), temporary = `${marker}.${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(marker), { mode: 0o700 });
  } catch (error) { if (error.code !== 'EEXIST') return { ok: false, reason: 'unreadable' }; }
  try {
    // A rename, so a link at the name or a reader mid-write sees only a whole marker.
    fs.writeFileSync(temporary, String(process.pid), { mode: 0o600 });
    fs.renameSync(temporary, marker);
  } catch {
    fs.rmSync(temporary, { force: true });
    return { ok: false, reason: 'unreadable' };
  }
  if (migrationRunning(root)) { leaveLibrary(root); return { ok: false, reason: 'migrating' }; }
  try {
    const data = resolvedLibrary(root, uid);
    pinned.set(root, data);
    return { ok: true, data };
  } catch {
    leaveLibrary(root);
    return { ok: false, reason: 'unreadable' };
  }
}

// At process exit. Only this process's own marker goes; a stale one is simply replaced by the next start.
function leaveLibrary(support) {
  const root = path.resolve(support), marker = appMarkerFile(root);
  pinned.delete(root);
  try { if (fs.readFileSync(marker, 'utf8') === String(process.pid)) fs.unlinkSync(marker); } catch { /* nothing to release */ }
}

module.exports = { prepareSupport, SUPPORT_REFUSED, libraryData, libraryStateFile, vaultIndexFolder, migrationLockFile, appMarkerFile, appRunning, joinLibrary, leaveLibrary, LIBRARY_FORMAT, LIBRARY_REFUSED };
