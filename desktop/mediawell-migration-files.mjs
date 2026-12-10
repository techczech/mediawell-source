// File-level steps of the Archive Search support migration: a checked inventory of the
// old folder, a verified private copy and its removal. The old folder is only read:
// every descriptor is read-only and no-follow, and nothing there is created, renamed,
// touched or deleted. Anything that is not a plain private folder or single-linked file
// owned by this user refuses the migration instead of being copied or skipped.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

// Fixed reason codes; the caller turns them into path-free text.
export class Unsafe extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}
const refuse = reason => { throw new Unsafe(reason); };
const MAX_ENTRIES = 1_000_000, MAX_DEPTH = 32, BLOCK = 1024 * 1024;

const identity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode, stat.nlink, stat.uid].map(String).join(':');

// The checks every entry of a copied folder must pass.
export function checkEntry(stat) {
  if (stat.isSymbolicLink()) refuse('link');
  if (!stat.isDirectory() && !stat.isFile()) refuse('special');
  if (Number(stat.uid) !== process.getuid()) refuse('ownership');
  if (Number(stat.mode) & 0o022) refuse('permissions');
  if (stat.isFile() && Number(stat.nlink) !== 1) refuse('hardlink');
}

// Every folder and file below `root/name` (inclusive), in creation order, with the stat
// identity that the after-copy check compares. `skip(parts, isFile)` leaves out derived
// files (Finder metadata, SQLite shared-memory index); they are still checked for type.
export async function inventory(root, names, skip = () => false) {
  const entries = [];
  const visit = async (parts) => {
    if (parts.length > MAX_DEPTH) refuse('depth');
    if (entries.length >= MAX_ENTRIES) refuse('size');
    const filename = path.join(root, ...parts);
    const stat = await fs.lstat(filename, { bigint: true });
    checkEntry(stat);
    const file = stat.isFile();
    if (skip(parts, file)) return;
    entries.push({ parts, file, size: file ? Number(stat.size) : 0, identity: identity(stat) });
    if (!file) for (const name of (await fs.readdir(filename)).sort()) await visit([...parts, name]);
  };
  for (const name of names) await visit([name]);
  return entries;
}

// The same entries, unchanged: no write, rename, new or removed entry anywhere below.
export async function unchanged(root, entries, names, skip) {
  const now = await inventory(root, names, skip).catch(error => { if (error instanceof Unsafe || error.code === 'ENOENT') return null; throw error; });
  if (!now || now.length !== entries.length) return false;
  return now.every((entry, i) => entry.identity === entries[i].identity && entry.parts.join('/') === entries[i].parts.join('/'));
}

export async function hashFile(filename) {
  const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(BLOCK);
    for (;;) { const { bytesRead } = await handle.read(buffer, 0, BLOCK, null); if (!bytesRead) break; hash.update(buffer.subarray(0, bytesRead)); }
    return hash.digest('hex');
  } finally { await handle.close(); }
}

// Copies one checked file into a new private file, hashing what was read, then reads
// the copy back. The source must still be the inventoried inode with the same size.
async function copyFile(source, target, entry) {
  const input = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  let output;
  try {
    const stat = await input.stat({ bigint: true });
    if (identity(stat) !== entry.identity) refuse('changed');
    output = await fs.open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(BLOCK);
    let total = 0;
    for (;;) {
      const { bytesRead } = await input.read(buffer, 0, BLOCK, null);
      if (!bytesRead) break;
      total += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
      let offset = 0;
      while (offset < bytesRead) offset += (await output.write(buffer, offset, bytesRead - offset)).bytesWritten;
    }
    if (total !== entry.size) refuse('changed');
    await output.sync();
    const digest = hash.digest('hex');
    await output.close(); output = null;
    if (await hashFile(target) !== digest) refuse('copy-mismatch');
    return digest;
  } finally { await input.close(); await output?.close(); }
}

// Copies the inventory under `target`, recording each created path in `created` (in
// creation order) so that a refused attempt removes exactly what it made.
export async function copyTree(root, target, entries, created, step = () => {}) {
  let bytes = 0;
  const digests = new Map();
  for (const entry of entries) {
    const destination = path.join(target, ...entry.parts);
    if (entry.file) {
      created.push({ file: true, path: destination });
      digests.set(entry.parts.join('/'), await copyFile(path.join(root, ...entry.parts), destination, entry));
      bytes += entry.size;
    } else {
      await fs.mkdir(destination, { mode: 0o700 });
      created.push({ file: false, path: destination });
    }
    await step(entry);
  }
  return { bytes, files: digests.size, digests };
}

// Removes only what this attempt created, newest first, with unlink/rmdir: a folder
// that gained content from elsewhere is kept. Returns whether everything was removed.
export async function removeCreated(created) {
  let complete = true;
  for (const item of [...created].reverse()) {
    try { if (item.file) await fs.unlink(item.path); else await fs.rmdir(item.path); }
    catch (error) { if (error.code !== 'ENOENT') complete = false; }
  }
  return complete;
}

function createPrivate(filename) {
  return fs.open(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
}

async function writeAndClose(handle, data) {
  try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
}

export async function writePrivate(filename, data) {
  const handle = await createPrivate(filename);
  await writeAndClose(handle, data);
}

// fsync(2) of a folder or file (macOS: to the drive, not a forced cache flush; see the
// ADR's durability note). A missing file is skipped.
export async function syncFolder(folder) {
  const handle = await fs.open(folder, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
export async function syncFile(filename) {
  let handle;
  try { handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  try { await handle.sync(); } finally { await handle.close(); }
}

// Replaces a file inside the private staging copy (never the old folder).
export async function replacePrivate(filename, data) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  const handle = await createPrivate(temporary);
  try {
    await writeAndClose(handle, data);
    await fs.rename(temporary, filename);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
