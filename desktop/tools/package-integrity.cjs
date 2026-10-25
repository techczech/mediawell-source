'use strict';
// Packaged engine/runtime resources against the staged tree, in both directions, for
// inspect-mediawell-package.cjs. Every staged file the builder's filter admits must be in
// the package and nothing else may be; links must be links with the same target; regular
// files must be byte-identical, except Mach-O files, which electron-builder re-signs ad
// hoc: those must be identical outside their code signature (the signature blob and the
// three size fields that describe it). Runtime files also match the runtime manifest.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const MH_MAGIC_64 = 0xfeedfacf, LC_SEGMENT_64 = 0x19, LC_CODE_SIGNATURE = 0x1d;

// A thin 64-bit Mach-O with its code signature excluded: the bytes before the signature
// blob, with __LINKEDIT's vmsize/filesize and the signature's datasize zeroed. Null when
// the file is not such a Mach-O (fat or 32-bit files are compared byte for byte; a
// Mach-O without a signature cannot have been re-signed and is also compared whole).
function withoutSignature(bytes) {
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== MH_MAGIC_64) return null;
  const ncmds = bytes.readUInt32LE(16), sizeofcmds = bytes.readUInt32LE(20);
  if (32 + sizeofcmds > bytes.length || ncmds > 4096) return null;
  let offset = 32, linkedit = null, signature = null;
  for (let n = 0; n < ncmds; n++) {
    if (offset + 8 > 32 + sizeofcmds) return null;
    const cmd = bytes.readUInt32LE(offset), size = bytes.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > 32 + sizeofcmds) return null;
    if (cmd === LC_SEGMENT_64 && bytes.toString('latin1', offset + 8, offset + 24).replace(/\0+$/, '') === '__LINKEDIT') linkedit = offset;
    if (cmd === LC_CODE_SIGNATURE) signature = offset;
    offset += size;
  }
  if (signature === null || linkedit === null) return null;
  const dataoff = bytes.readUInt32LE(signature + 8), datasize = bytes.readUInt32LE(signature + 12);
  if (dataoff + datasize > bytes.length || dataoff < 32 + sizeofcmds) return null;
  const copy = Buffer.from(bytes.subarray(0, dataoff));
  copy.fill(0, linkedit + 32, linkedit + 40);  // vmsize
  copy.fill(0, linkedit + 48, linkedit + 56);  // filesize
  copy.fill(0, signature + 12, signature + 16); // datasize
  return copy;
}

// electron-builder's filter patterns ('**', '*', leading '!' excludes) as one predicate.
function filterOf(patterns = ['**/*']) {
  const regex = glob => new RegExp('^' + glob.split('/').map(part => part === '**' ? '\u0000' : part.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '[^/]*')).join('/').replace(/\u0000\//g, '(?:.*/)?').replace(/\/\u0000$/, '(?:/.*)?').replace(/^\u0000$/, '.*') + '$');
  const include = patterns.filter(p => !p.startsWith('!')).map(regex), exclude = patterns.filter(p => p.startsWith('!')).map(p => regex(p.slice(1)));
  return rel => include.some(r => r.test(rel)) && !exclude.some(r => r.test(rel));
}

async function entries(root, admit) {
  const out = new Map();
  const walk = async rel => {
    for (const entry of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(child);
      else if (admit(child)) out.set(child, entry.isSymbolicLink() ? { link: await fs.readlink(path.join(root, child)) } : entry.isFile() ? { file: true } : { special: true });
    }
  };
  await walk('');
  return out;
}

// { ok, compared, resigned, missing, extra, differing, manifestMismatch } for one part
// (engine or runtime). `manifest` (runtime only) maps relative paths to staged SHA-256.
async function compareResources({ packaged, staged, patterns, manifest = null }) {
  const admit = filterOf(patterns);
  const [inside, source] = await Promise.all([entries(packaged, () => true), entries(staged, admit)]);
  const result = { compared: 0, resigned: 0, missing: [], extra: [], differing: [], manifestMismatch: [] };
  for (const rel of source.keys()) if (!inside.has(rel)) result.missing.push(rel);
  for (const rel of inside.keys()) if (!source.has(rel)) result.extra.push(rel);
  for (const [rel, item] of inside) {
    const expected = source.get(rel);
    if (!expected) continue;
    result.compared++;
    if (item.link || expected.link) { if (item.link !== expected.link) result.differing.push(rel); continue; }
    if (!item.file || !expected.file) { result.differing.push(rel); continue; }
    const [a, b] = await Promise.all([fs.readFile(path.join(packaged, rel)), fs.readFile(path.join(staged, rel))]);
    if (manifest && Object.hasOwn(manifest, rel) && sha(b) !== manifest[rel]) result.manifestMismatch.push(rel);
    if (sha(a) === sha(b)) continue;
    const [x, y] = [withoutSignature(a), withoutSignature(b)];
    if (x && y && x.equals(y)) { result.resigned++; continue; }
    result.differing.push(rel);
  }
  if (manifest) for (const rel of Object.keys(manifest)) if (!source.has(rel) && admit(rel)) result.manifestMismatch.push(rel);
  result.ok = result.compared > 0 && !result.missing.length && !result.extra.length && !result.differing.length && !result.manifestMismatch.length;
  return result;
}

module.exports = { compareResources, withoutSignature, filterOf };
