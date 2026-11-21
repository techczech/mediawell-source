'use strict';
// The bundled basic engine after packaging re-signs its native libraries: the app's own
// check (RuntimeEnvironments.bundledBase), the package inspector's comparison and the
// packaging preflight, with native identities recorded by the staging tool's own path.
// Natives are APFS clones of real staged libraries, re-signed ad hoc as electron-builder
// does; corrupted copies are only read. Synthetic folders under .build.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { RuntimeEnvironments, environmentIdentity, pythonIdentity, ENVIRONMENT_FORMAT } = require('../mediawell-runtime-environments.cjs');
const { nativeIdentity, NATIVE_FORMAT, MAX_SIGNATURE_BYTES } = require('../mediawell-native-identity.cjs');
const { compareResources, sameNative } = require('../tools/package-integrity.cjs');
const { verifyBundledBase } = require('../tools/check-archive-package.cjs');
const { scratch, manifestOf, writeCatalogue } = require('./fixtures/runtime-wheels.cjs');

const ROOT = path.resolve(__dirname, '../..');
const BASE = path.join(ROOT, 'desktop/resources/runtime/base-engine');
const PYTHON = path.join(ROOT, 'desktop/resources/runtime/python/bin/python3');
const ENTITLEMENTS = path.join(ROOT, 'node_modules/@electron/osx-sign/entitlements/default.darwin.plist');
const SO = 'site-packages/yaml/_yaml.cpython-312-darwin.so', DYLIB = 'site-packages/PIL/.dylibs/libXau.6.dylib';
const NATIVES = [SO, DYLIB];
const skip = !(NATIVES.every(rel => fss.existsSync(path.join(BASE, rel))) && fss.existsSync(ENTITLEMENTS)) && 'staged base engine absent';
const sha = data => createHash('sha256').update(data).digest('hex');
const target = { os: 'darwin', architecture: 'arm64', python_abi: 'cp312', minimum_os: '14.0' };
const wheel = (name, version, seed) => ({ name, version, filename: `${name}-${version}-py3-none-any.whl`, sha256: sha(seed), download_bytes: 4, source: `https://files.pythonhosted.org/packages/fixture/${name}-${version}-py3-none-any.whl` });
const baseArtifacts = [wheel('mw_base', '1', 'base')], searchArtifact = wheel('mw_search', '1', 'search');
const resign = file => execFileSync('/usr/bin/codesign', ['--sign', '-', '--force', '--timestamp=none', '--entitlements', ENTITLEMENTS, file], { stdio: 'pipe' });
const clone = (from, to) => execFileSync('/bin/cp', ['-c', from, to]);

// Native identities exactly as staging records them: the recording tool, run by Node.
function recorded(root, rels) {
  return JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'desktop/tools/record-mediawell-native-identity.cjs'), root], { input: JSON.stringify(rels), env: { PATH: '/usr/bin:/bin' } }));
}

// Resources holding a bundled base with two real natives, two source files and a manifest
// whose native entries carry their recorded identity (`natives: false`: a historical one).
async function baseFixture(t, { natives = true } = {}) {
  const dir = await scratch(t, 'bn-');
  const resources = path.join(dir, 'resources'), base = path.join(resources, 'runtime/base-engine');
  await fs.mkdir(path.join(resources, 'runtime/python/bin'), { recursive: true });
  await fs.writeFile(path.join(resources, 'runtime/python/bin/python3'), '', { mode: 0o700 });
  await fs.copyFile(path.join(ROOT, 'desktop/resources/runtime/manifest-runtime.json'), path.join(resources, 'runtime/manifest-runtime.json'));
  await fs.mkdir(path.join(resources, 'engine'), { recursive: true });
  await fs.writeFile(path.join(resources, 'engine/requirements-desktop.txt'), 'x');
  await writeCatalogue(resources, manifestOf({ base: baseArtifacts, local_search: [searchArtifact] }));
  const files = {};
  for (const [rel, text] of [['boot/sitecustomize.py', '# boot\n'], ['site-packages/mw_base/__init__.py', 'X = 1\n']]) {
    await fs.mkdir(path.dirname(path.join(base, rel)), { recursive: true });
    await fs.writeFile(path.join(base, rel), text);
    files[rel] = { sha256: sha(text), bytes: Buffer.byteLength(text) };
  }
  for (const rel of NATIVES) {
    await fs.mkdir(path.dirname(path.join(base, rel)), { recursive: true });
    clone(path.join(BASE, rel), path.join(base, rel));
    const bytes = await fs.readFile(path.join(base, rel));
    files[rel] = { sha256: sha(bytes), bytes: bytes.length };
  }
  if (natives) for (const [rel, item] of Object.entries(recorded(base, Object.keys(files)))) files[rel].native = item.native;
  const python = await pythonIdentity(resources);
  const manifest = { format: 'mediawell-base-engine/1', target, engine_contract: 'archive-search/1', python, groups: ['base'], artifacts: baseArtifacts, files, regular_bytes: 1 };
  const writeManifest = value => fs.writeFile(path.join(base, 'manifest-base-engine.json'), JSON.stringify(value));
  await writeManifest(manifest);
  const environments = () => new RuntimeEnvironments({ resources, support: path.join(dir, 'support') });
  const problems = async () => { const e = environments(); return [(await e.bundledBase()).problem, (await e.bundledBase({ full: true })).problem]; };
  // Puts back the staged clone of one native file.
  const restore = rel => { fss.rmSync(path.join(base, rel)); clone(path.join(BASE, rel), path.join(base, rel)); };
  return { dir, resources, base, files, manifest, writeManifest, environments, problems, restore, python };
}

test('the bundled base opens with natives re-signed ad hoc, at the quick and the full check; raw provenance stays recorded', { skip }, async t => {
  const fixture = await baseFixture(t);
  assert.deepEqual(await fixture.problems(), [null, null], 'as staged');
  for (const rel of NATIVES) resign(path.join(fixture.base, rel));
  const resigned = await fs.readFile(path.join(fixture.base, SO));
  assert.notEqual(resigned.length, fixture.files[SO].bytes, 'packaging changed the length');
  assert.notEqual(sha(resigned), fixture.files[SO].sha256, 'and the raw hash, which the manifest still records');
  assert.deepEqual(await fixture.problems(), [null, null], 're-signed');
  const { selection } = await fixture.environments().select();
  assert.equal(selection?.kind, 'bundled-base', 'startup selects the bundled base, not needs-install');
});

test('re-signed natives with changed code, data, header or covered load commands are refused', { skip }, async t => {
  const fixture = await baseFixture(t);
  const file = path.join(fixture.base, SO);
  const original = await fs.readFile(file);
  const ncmds = original.readUInt32LE(16);
  let at = 32, uuid = null, text = null, data = null;
  for (let n = 0; n < ncmds; n++) {
    const cmd = original.readUInt32LE(at), name = original.toString('latin1', at + 8, at + 24).replace(/\0+$/, '');
    if (cmd === 0x1b) uuid = at + 8;
    if (cmd === 0x19 && name === '__TEXT') text = original.readUInt32LE(at + 72 + 48) + 64;
    if (cmd === 0x19 && name === '__DATA') data = Number(original.readBigUInt64LE(at + 40)) + 8;
    at += original.readUInt32LE(at + 4);
  }
  for (const [name, offset] of [['code', text], ['data', data], ['header', 24], ['load command', uuid]]) {
    fixture.restore(SO);
    const bytes = await fs.readFile(file);
    bytes[offset] ^= 0x01;
    await fs.writeFile(file, bytes);
    resign(file);
    assert.deepEqual(await fixture.problems(), ['changed', 'changed'], name);
  }
  // A native swapped for another real, validly signed native.
  fixture.restore(SO);
  await fs.rm(file);
  clone(path.join(BASE, 'site-packages/PIL/_imagingmath.cpython-312-darwin.so'), file);
  assert.deepEqual(await fixture.problems(), ['changed', 'changed'], 'swapped');
});

test('a re-signed native with bytes appended, cut off or a signature grown past the read bound is refused', { skip }, async t => {
  const fixture = await baseFixture(t);
  const file = path.join(fixture.base, SO);
  resign(file);
  const signed = await fs.readFile(file);
  await fs.writeFile(file, Buffer.concat([signed, Buffer.alloc(16)]));
  assert.deepEqual(await fixture.problems(), ['changed', 'changed'], 'appended');
  await fs.writeFile(file, signed.subarray(0, signed.length - 16));
  assert.deepEqual(await fixture.problems(), ['changed', 'changed'], 'truncated');
  await fs.writeFile(file, Buffer.alloc(0));
  assert.deepEqual(await fixture.problems(), ['changed', 'changed'], 'emptied');
  // A consistently declared signature larger than any signing needs is never read.
  const covered = fixture.files[SO].native.covered, extra = MAX_SIGNATURE_BYTES + 16;
  const grown = Buffer.concat([signed, Buffer.alloc(extra)]);
  let at = 32;
  for (let n = 0; n < grown.readUInt32LE(16); n++) {
    const cmd = grown.readUInt32LE(at);
    if (cmd === 0x1d) grown.writeUInt32LE(grown.readUInt32LE(at + 12) + extra, at + 12);
    if (cmd === 0x19 && grown.toString('latin1', at + 8, at + 18) === '__LINKEDIT') {
      const filesize = Number(grown.readBigUInt64LE(at + 48)) + extra;
      grown.writeBigUInt64LE(BigInt(filesize), at + 48);
      grown.writeBigUInt64LE(BigInt(Math.ceil(filesize / 0x4000) * 0x4000), at + 32);
    }
    at += grown.readUInt32LE(at + 4);
  }
  assert.equal(nativeIdentity(grown).native.sha256, fixture.files[SO].native.sha256, 'the grown signature region is outside the identity');
  assert.ok(grown.length > covered + MAX_SIGNATURE_BYTES);
  await fs.writeFile(file, grown);
  assert.deepEqual(await fixture.problems(), ['changed', 'changed'], 'beyond the read bound');
});

test('a manifest without native records keeps the strict raw check (an earlier staging)', { skip }, async t => {
  const fixture = await baseFixture(t, { natives: false });
  assert.deepEqual(await fixture.problems(), [null, null]);
  resign(path.join(fixture.base, SO));
  assert.deepEqual(await fixture.problems(), ['changed', 'changed']);
});

test('a native record of any other shape makes the base manifest damaged', { skip }, async t => {
  const fixture = await baseFixture(t);
  const record = fixture.files[SO].native;
  for (const bad of [{ ...record, format: 'other/1' }, { ...record, extra: true }, { ...record, covered: fixture.files[SO].bytes }, { ...record, sha256: 'x' }, true, {}]) {
    await fixture.writeManifest({ ...fixture.manifest, files: { ...fixture.files, [SO]: { ...fixture.files[SO], native: bad } } });
    assert.deepEqual(await fixture.problems(), ['manifest', 'manifest'], JSON.stringify(bad));
  }
});

test('non-native files get no allowance, even with a native record attached', { skip }, async t => {
  const fixture = await baseFixture(t);
  const source = 'site-packages/mw_base/__init__.py', file = path.join(fixture.base, source);
  await fs.writeFile(file, 'X = 2\n');
  assert.deepEqual(await fixture.problems(), [null, 'changed'], 'same length: the full check sees it');
  await fs.writeFile(file, 'X = 22\n');
  assert.deepEqual(await fixture.problems(), ['changed', 'changed']);
  // A record copied from a native entry cannot make a source file acceptable.
  const text = 'X = 1\n' + '#'.repeat(57) + '\n';
  await fs.writeFile(file, text);
  await fixture.writeManifest({ ...fixture.manifest, files: { ...fixture.files, [source]: { sha256: sha(text), bytes: 64, native: { ...fixture.files[SO].native, covered: 48 } } } });
  assert.deepEqual(await fixture.problems(), [null, null], 'unchanged bytes still verify');
  await fs.writeFile(file, text.replace('1', '9'));
  assert.deepEqual(await fixture.problems(), [null, 'changed'], 'same length: the full check sees it');
  await fs.writeFile(file, text + '\n');
  assert.deepEqual(await fixture.problems(), ['changed', 'changed'], 'a native record never accepts other content');
});

test('missing, extra, linked, special and bytecode entries stay refused alongside native records', { skip }, async t => {
  const fixture = await baseFixture(t);
  const file = path.join(fixture.base, SO);
  resign(file);
  const signed = await fs.readFile(file);
  await fs.rm(file);
  assert.deepEqual(await fixture.problems(), ['missing', 'missing']);
  await fs.writeFile(path.join(fixture.dir, 'outside.so'), signed);
  await fs.symlink(path.join(fixture.dir, 'outside.so'), file);
  assert.deepEqual(await fixture.problems(), ['link', 'link']);
  await fs.rm(file);
  execFileSync('/usr/bin/mkfifo', [file]);
  assert.deepEqual(await fixture.problems(), ['special', 'special']);
  await fs.rm(file);
  await fs.writeFile(file, signed);
  assert.deepEqual(await fixture.problems(), [null, null]);
  await fs.writeFile(path.join(fixture.base, 'site-packages/extra.so'), signed);
  assert.deepEqual(await fixture.problems(), ['extra', 'extra']);
  await fs.rm(path.join(fixture.base, 'site-packages/extra.so'));
  await fs.mkdir(path.join(fixture.base, 'site-packages/mw_base/__pycache__'));
  await fs.writeFile(path.join(fixture.base, 'site-packages/mw_base/__pycache__/__init__.cpython-312.pyc'), 'cache');
  assert.deepEqual(await fixture.problems(), ['bytecode', 'bytecode']);
});

test('a prepared optional environment gets no native allowance, even with native records in its receipt', { skip }, async t => {
  const fixture = await baseFixture(t);
  const support = path.join(fixture.dir, 'support'), id = 'c'.repeat(32);
  const folder = path.join(support, 'runtime/environments', id), environment = path.join(folder, 'environment');
  await fs.mkdir(path.join(environment, 'site-packages'), { recursive: true, mode: 0o700 });
  for (const part of ['', 'runtime', 'runtime/environments', `runtime/environments/${id}`]) await fs.chmod(path.join(support, part), 0o700);
  await fs.mkdir(path.join(environment, 'boot'));
  await fs.writeFile(path.join(environment, 'boot/sitecustomize.py'), '# boot\n');
  clone(path.join(BASE, SO), path.join(environment, 'site-packages/_yaml.so'));
  const native = await fs.readFile(path.join(environment, 'site-packages/_yaml.so'));
  const files = { 'boot/sitecustomize.py': { sha256: sha('# boot\n'), bytes: 7 }, 'site-packages/_yaml.so': { sha256: sha(native), bytes: native.length, native: fixture.files[SO].native } };
  const artifacts = [...baseArtifacts, searchArtifact].map(a => ({ name: a.name, version: a.version, sha256: a.sha256 }));
  const identity = environmentIdentity({ target, python: fixture.python, artifacts });
  await fs.writeFile(path.join(folder, 'environment.json'), JSON.stringify({ format: ENVIRONMENT_FORMAT, id, identity, target, python: fixture.python, engineContract: 'archive-search/1', groups: ['base', 'local_search'], artifacts, files, regularBytes: 1 }));
  const environments = fixture.environments();
  assert.equal((await environments.staged(id, { full: true })).problem, null, 'as prepared');
  resign(path.join(environment, 'site-packages/_yaml.so'));
  assert.equal((await environments.staged(id)).problem, 'changed');
  assert.equal((await environments.staged(id, { full: true })).problem, 'changed');
});

test('staging, the app and the package inspector agree on native identities', { skip }, async t => {
  const fixture = await baseFixture(t);
  // The recording tool and the app's implementation give the same records.
  for (const rel of NATIVES) assert.deepEqual(fixture.files[rel].native, nativeIdentity(await fs.readFile(path.join(fixture.base, rel))).native, rel);
  assert.equal(fixture.files[SO].native.format, NATIVE_FORMAT);
  assert.equal(fixture.files['boot/sitecustomize.py'].native, undefined, 'non-native files get none');
  // Packaging preflight: the staged base with its records passes, raw bytes required.
  assert.equal(await verifyBundledBase(fixture.resources), 2);
  // Inspector: a packaged copy with re-signed natives against the staged tree.
  const packaged = path.join(fixture.dir, 'packaged');
  execFileSync('/bin/cp', ['-cR', path.join(fixture.resources, 'runtime'), packaged]);
  for (const rel of NATIVES) resign(path.join(packaged, 'base-engine', rel));
  const runtimeManifest = {};
  const compare = files => compareResources({ packaged, staged: path.join(fixture.resources, 'runtime'), patterns: ['**/*'], manifest: runtimeManifest, native: { prefix: 'base-engine/', files } });
  const result = await compare(fixture.files);
  assert.equal(result.ok, true, JSON.stringify(result));
  const resigned = [];
  for (const rel of NATIVES) {
    if (sha(await fs.readFile(path.join(packaged, 'base-engine', rel))) !== fixture.files[rel].sha256) resigned.push(rel);
  }
  assert.ok(resigned.includes(SO), 'the extension needs the native identity check');
  assert.equal(result.nativeVerified, resigned.length, 'every byte-changing signature was verified by native identity');
  // Without a recorded identity a re-signed base native is a difference, although the
  // generic comparison alone would call the two files the same native code.
  const withoutRecord = { ...fixture.files, [SO]: { sha256: fixture.files[SO].sha256, bytes: fixture.files[SO].bytes } };
  assert.ok(sameNative(await fs.readFile(path.join(packaged, 'base-engine', SO)), await fs.readFile(path.join(fixture.base, SO))));
  assert.deepEqual((await compare(withoutRecord)).differing, ['base-engine/' + SO]);
  const bytes = await fs.readFile(path.join(packaged, 'base-engine', SO));
  bytes[bytes.readUInt32LE(20) + 64] ^= 0x01;
  await fs.writeFile(path.join(packaged, 'base-engine', SO), bytes);
  resign(path.join(packaged, 'base-engine', SO));
  assert.deepEqual((await compare(fixture.files)).differing, ['base-engine/' + SO]);
  // The app's own check on the packaged copy agrees with the inspector both times.
  const packagedResources = path.join(fixture.dir, 'packaged-resources');
  await fs.mkdir(packagedResources);
  await fs.rename(packaged, path.join(packagedResources, 'runtime'));
  assert.equal((await new RuntimeEnvironments({ resources: packagedResources, support: path.join(fixture.dir, 'support') }).bundledBase({ full: true })).problem, 'changed');
  // The preflight refuses a staged tree that lost its records or was itself re-signed.
  await fixture.writeManifest({ ...fixture.manifest, files: withoutRecord });
  await assert.rejects(verifyBundledBase(fixture.resources), /without its recorded native identity/);
  await fixture.writeManifest(fixture.manifest);
  resign(path.join(fixture.base, SO));
  await assert.rejects(verifyBundledBase(fixture.resources), /differs from its manifest/);
});

test('the staging tool records the same identities and stops on an unsupported native layout', { skip: skip || (!fss.existsSync(PYTHON) && 'bundled Python absent') }, async t => {
  const dir = await scratch(t, 'bs-');
  const tree = path.join(dir, 'tree');
  await fs.mkdir(path.join(tree, 'lib'), { recursive: true });
  clone(path.join(BASE, SO), path.join(tree, 'lib/_yaml.so'));
  await fs.writeFile(path.join(tree, 'lib/source.py'), 'X = 1\n');
  // Loads stage-mediawell-base-engine.py by path and calls its record_native on `tree`.
  const program = `import hashlib, importlib.util, json, sys
spec = importlib.util.spec_from_file_location('stage', sys.argv[1]); stage = importlib.util.module_from_spec(spec); spec.loader.exec_module(stage)
root = sys.argv[2]
files = {rel: {'sha256': hashlib.sha256(open(root + '/' + rel, 'rb').read()).hexdigest(), 'bytes': len(open(root + '/' + rel, 'rb').read())} for rel in json.loads(sys.argv[3])}
try:
    count = stage.record_native(stage.Path(root), files, sys.argv[4])
    print(json.dumps({'count': count, 'files': files}))
except ValueError as error:
    print(json.dumps({'refused': str(error)}))
`;
  const run = rels => JSON.parse(execFileSync(PYTHON, ['-I', '-B', '-c', program, path.join(ROOT, 'desktop/tools/stage-mediawell-base-engine.py'), tree, JSON.stringify(rels), process.execPath], { env: { PATH: '/usr/bin:/bin' } }));
  const result = run(['lib/_yaml.so', 'lib/source.py']);
  assert.equal(result.count, 1);
  assert.deepEqual(result.files['lib/_yaml.so'].native, nativeIdentity(await fs.readFile(path.join(tree, 'lib/_yaml.so'))).native);
  assert.equal(result.files['lib/source.py'].native, undefined);
  const fat = Buffer.alloc(64); fat.writeUInt32BE(0xcafebabe, 0); fat.writeUInt32BE(1, 4);
  await fs.writeFile(path.join(tree, 'lib/universal.so'), fat);
  assert.match(run(['lib/_yaml.so', 'lib/universal.so']).refused, /Unsupported native file layout \(format\): lib\/universal\.so/);
});
