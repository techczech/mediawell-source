'use strict';
// Packaged engine/runtime resources against the staged tree, in both directions, for
// inspect-mediawell-package.cjs. Every staged file the builder's filter admits must be in
// the package and nothing else may be; links must be links with the same target; regular
// files must be byte-identical, except native files electron-builder re-signs: those must
// have the same signature-independent identity (desktop/mediawell-native-identity.cjs,
// the implementation the app verifies with). A file under the bundled base (`native`)
// differing from its staged bytes must instead carry the identity its base manifest
// records; one without a recorded identity gets no exception. Runtime files also match the runtime manifest.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { nativeIdentity, matchesNative } = require('../mediawell-native-identity.cjs');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// Both files supported native files with the same identity.
function sameNative(a, b) {
  const [x, y] = [nativeIdentity(a)?.native, nativeIdentity(b)?.native];
  return Boolean(x && y) && x.sha256 === y.sha256 && x.covered === y.covered && x.format === y.format;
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

// { ok, compared, resigned, nativeVerified, missing, extra, differing, manifestMismatch }
// for one part (engine or runtime). `manifest` (runtime only) maps relative paths to
// staged SHA-256; `native` (runtime only) is { prefix: 'base-engine/', files } with the
// staged base manifest's entries ({ sha256, bytes, native? }) by base-relative path.
async function compareResources({ packaged, staged, patterns, manifest = null, native = null }) {
  const admit = filterOf(patterns);
  const [inside, source] = await Promise.all([entries(packaged, () => true), entries(staged, admit)]);
  const result = { compared: 0, resigned: 0, nativeVerified: 0, missing: [], extra: [], differing: [], manifestMismatch: [] };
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
    if (native && rel.startsWith(native.prefix)) {
      const key = rel.slice(native.prefix.length), entry = Object.hasOwn(native.files, key) ? native.files[key] : null;
      if (entry?.native && sha(b) === entry.sha256 && b.length === entry.bytes && matchesNative(a, entry.native)) result.nativeVerified++;
      else result.differing.push(rel);
      continue;
    }
    if (sameNative(a, b)) { result.resigned++; continue; }
    result.differing.push(rel);
  }
  if (manifest) for (const rel of Object.keys(manifest)) if (!source.has(rel) && admit(rel)) result.manifestMismatch.push(rel);
  result.ok = result.compared > 0 && !result.missing.length && !result.extra.length && !result.differing.length && !result.manifestMismatch.length;
  return result;
}

module.exports = { compareResources, sameNative, filterOf };
