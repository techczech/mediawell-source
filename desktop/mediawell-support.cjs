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

module.exports = { prepareSupport, SUPPORT_REFUSED };
