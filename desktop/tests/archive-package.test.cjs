'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { inspectTree } = require('../tools/check-archive-package.cjs');
const config = require('../archive-builder.cjs');
const manifest = require('../../package.json');

test('desktop identity, Apple Silicon target and packaging inputs are explicit', () => {
  assert.equal(manifest.productName, 'MultiWell');
  const lock = require('../../package-lock.json');
  assert.deepEqual([lock.name, lock.version, lock.packages[''].name, lock.packages[''].version], [manifest.name, manifest.version, manifest.name, manifest.version]);
  assert.equal(config.appId, 'uk.org.mediawell.desktop');
  assert.equal(config.productName, 'MultiWell');
  assert.equal(config.artifactName, 'MediaWell-${version}-${arch}.${ext}');
  assert.equal(config.mac.icon, 'desktop/packaging/icon.icns');
  assert.ok(config.extraResources.find(r => r.to === 'engine').filter.includes('release-mediawell.json'));
  // The runtime planner's pinned groups and model identities ship with the engine.
  assert.ok(config.extraResources.find(r => r.to === 'engine').filter.includes('runtime-catalogue-mediawell.json'));
  assert.equal(config.mac.identity, '-');
  assert.equal(config.mac.notarize, false);
  assert.equal(config.mac.minimumSystemVersion, '14.0');
  assert.ok(config.mac.target.every(target => target.arch.join() === 'arm64'));
  assert.ok(config.files.includes('desktop/archive-atomic-file.cjs'));
  const shellFiles = ['desktop/mediawell-task-bridge-contract.json', 'shared/document-read.mjs', 'shared/document-html.mjs', 'desktop/document-cli.mjs', 'shared/mediawell-registration.mjs', 'shared/mediawell-tasks.mjs', 'shared/mediawell-shell.mjs', 'desktop/mediawell-cli.mjs', 'desktop/mediawell-credentials.mjs', 'desktop/mediawell-settings.mjs', 'desktop/mediawell-settings-broker.mjs', 'desktop/mediawell-shell.mjs', 'desktop/mediawell-content.mjs', 'desktop/mediawell-content-cli.mjs', 'desktop/mediawell-research.cjs', 'desktop/mediawell-vaults.mjs', 'desktop/mediawell-kept-copies.mjs', 'desktop/mediawell-tasks.mjs', 'desktop/mediawell-page-xml.mjs', 'desktop/mediawell-transkribus.mjs', 'desktop/mediawell-model-keys.mjs', 'desktop/mediawell-vault-lock.mjs', 'desktop/mediawell-browse.mjs', 'desktop/mediawell-workspaces.mjs', 'desktop/mediawell-teaching.mjs', 'desktop/mediawell-teaching-files.mjs', 'desktop/mediawell-migration.mjs', 'desktop/mediawell-migration-files.mjs', 'desktop/mediawell-support.cjs', 'desktop/mediawell-lease.cjs', 'desktop/mediawell-runtime-environments.cjs', 'desktop/mediawell-native-identity.cjs', 'desktop/mediawell-runtime-preparation.cjs', 'desktop/mediawell-runtime-owned-files.cjs', 'desktop/mediawell-runtime-host.cjs', 'desktop/mediawell-runtime-planner.cjs', 'desktop/mediawell-runtime-inventory.cjs', 'desktop/mediawell-runtime-setup.mjs', 'desktop/mediawell-mark.png', 'desktop/mediawell-smoke-journeys.cjs', 'desktop/mediawell-smoke-models.cjs', 'desktop/mediawell-smoke-runtime-setup.cjs', 'desktop/dist/settings.html', 'desktop/dist/mediawell-settings-preload.cjs', 'desktop/dist/mediawell-settings-window.js', 'desktop/dist/mediawell-settings-window.css'];
  assert.ok(config.files.every(file => file === 'package.json' || file === 'node_modules/@app-patterns/{commands,settings,settings-electron,settings-react}/**/*' || file === 'node_modules/pdfjs-dist/{package.json,LICENSE,legacy/build/pdf.mjs,legacy/build/pdf.worker.mjs,cmaps/*,wasm/*,iccs/*}' || file === '!node_modules/@napi-rs/**' || file === 'node_modules/{sanitize-html,htmlparser2,domelementtype,domhandler,domutils,dom-serializer,entities,escape-string-regexp,is-plain-object,launder,dayjs,parse-srcset,postcss,nanoid,picocolors,source-map-js}/**/*' || shellFiles.includes(file) || /^desktop\/archive-[^/]+\.(?:cjs|js|html|css)$/.test(file)));
  for (const file of shellFiles) assert.ok(config.files.includes(file), 'Missing shared shell input: ' + file);
  assert.ok(config.extraResources.every(resource => resource.from.startsWith('desktop/') || resource.from === 'vendor/app-patterns/manifest-mediawell-app-patterns.json'));
});

test('the application icon is the recorded rendering of locked logo B', async () => {
  const { createHash } = require('node:crypto');
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const root = path.resolve(__dirname, '../..');
  const provenance = JSON.parse(await fs.readFile(path.join(root, 'desktop/packaging/provenance-mediawell-icon.json'), 'utf8'));
  assert.equal(sha(await fs.readFile(path.join(root, provenance.source))), provenance.sourceSha256);
  for (const [file, digest] of Object.entries(provenance.files)) assert.equal(sha(await fs.readFile(path.join(root, 'desktop/packaging', file))), digest, file);
  assert.equal(sha(await fs.readFile(path.join(root, 'desktop/mediawell-mark.png'))), provenance.files['icons/mediawell-64.png']);
  assert.deepEqual([...(await fs.readFile(path.join(root, 'desktop/packaging/icon.icns'))).subarray(0, 4)], [...Buffer.from('icns')]);
});

test('teaching example resource ships exactly its manifest-listed synthetic seed', async () => {
  const resource = config.extraResources.find(item => item.to === 'teaching-example');
  assert.equal(resource.from, 'desktop/teaching-example');
  const folder = path.join(__dirname, '..', 'teaching-example');
  const seed = JSON.parse(await fs.readFile(path.join(folder, 'manifest-teaching-example.json'), 'utf8'));
  assert.equal(seed.format, 'mediawell-teaching-example/1');
  assert.equal(seed.licence, 'CC0-1.0');
  assert.deepEqual(seed.files.map(file => file.kind).sort(), ['audio', 'image', 'video']);
  // Explicit names only: no globs that could pick up private media, caches or weights.
  assert.deepEqual([...resource.filter].sort(), ['README.md', 'manifest-teaching-example.json', ...seed.files.map(file => file.name)].sort());
  assert.ok(resource.filter.every(name => !/[*?{]/.test(name)));
  assert.deepEqual((await fs.readdir(folder)).sort(), [...resource.filter].sort());
  const { createHash } = require('node:crypto');
  for (const file of seed.files) {
    const bytes = await fs.readFile(path.join(folder, file.name));
    assert.equal(bytes.length, file.size);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
  }
  assert.deepEqual(await inspectTree(folder), [...resource.filter].sort());
});

test('package preflight rejects private state, private keys and escaping symlinks', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-package-unit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const name of ['.data', '.env', 'private.key', 'archive.sqlite3']) {
    await fs.writeFile(path.join(root, name), '');
    await assert.rejects(inspectTree(root), /Unshippable/);
    await fs.rm(path.join(root, name));
  }
  await fs.writeFile(path.join(root, 'private.pem'), '-----BEGIN PRIVATE KEY-----');
  await assert.rejects(inspectTree(root), /Private key/);
  await fs.rm(path.join(root, 'private.pem'));
  await fs.symlink(os.tmpdir(), path.join(root, 'escape'));
  await assert.rejects(inspectTree(root), /escapes/);
});

test('resolved packages match registry age evidence or explicitly pinned framework releases', async () => {
  const evidence = require('../packaging/report-archive-dependencies.json');
  const packages = require('../../package-lock.json').packages;
  assert.equal(evidence.packages.length, Object.keys(packages).filter(name => name.startsWith('node_modules/')).length);
  for (const pkg of evidence.packages) {
    if (manifest.devDependencies[pkg.name]) assert.equal(manifest.devDependencies[pkg.name], pkg.version);
    if (pkg.source === 'vendored-framework') {
      const pinned = require('../../vendor/app-patterns/manifest-mediawell-app-patterns.json').packages[pkg.name];
      assert.equal(pkg.releaseCommit, pinned.commit);
      assert.equal(pinned.commitDirty, false);
      assert.equal(pkg.integrity, pinned.integrity);
    } else assert.ok(Date.parse(evidence.checkedAt) - Date.parse(pkg.published) >= 7 * 86400000);
    assert.equal(packages[pkg.location].integrity, pkg.integrity);
    assert.equal(packages[pkg.location].version, pkg.version);
  }
});

test('framework preflight verifies both installs and refuses archive, installed-file and nested-reference tampering', async t => {
  const { verifyFramework } = require('../tools/check-archive-package.cjs');
  const project = path.resolve(__dirname, '../..');
  const report = await verifyFramework(project);
  assert.equal(report.packages.length, 7, 'Four root and three web framework installations');
  assert(report.packages.every(p => p.files > 0));
  const parent = path.join(project,'.build');
  await fs.mkdir(parent,{recursive:true});
  const fixture = await fs.mkdtemp(path.join(parent,'package-framework-test-'));
  t.after(()=>fs.rm(fixture,{recursive:true,force:true}));
  for (const prefix of ['', 'web/']) {
    await fs.mkdir(path.join(fixture,prefix,'node_modules/@app-patterns'),{recursive:true});
    for (const file of ['package.json','package-lock.json']) await fs.copyFile(path.join(project,prefix,file),path.join(fixture,prefix,file));
    const dependencies = require(path.join(project,prefix,'package.json')).dependencies;
    for (const name of Object.keys(dependencies).filter(n=>n.startsWith('@app-patterns/'))) await fs.cp(path.join(project,prefix,'node_modules',name),path.join(fixture,prefix,'node_modules',name),{recursive:true});
  }
  await fs.cp(path.join(project,'vendor'),path.join(fixture,'vendor'),{recursive:true});
  await verifyFramework(fixture);
  const installed=path.join(fixture,'web/node_modules/@app-patterns/commands/dist/index.js');
  const original=await fs.readFile(installed);
  await fs.appendFile(installed,'\n// changed');
  await assert.rejects(verifyFramework(fixture),/Installed framework contents/);
  await fs.writeFile(installed,original);
  const directory=path.dirname(path.dirname(installed));
  const held=directory+'-held';
  await fs.rename(directory,held);
  await fs.symlink(held,directory);
  await assert.rejects(verifyFramework(fixture),/must not be linked/);
  await fs.unlink(directory);
  await fs.rename(held,directory);
  const archive=path.join(fixture,'vendor/app-patterns/app-patterns-commands-0.4.2.tgz');
  const bytes=await fs.readFile(archive);
  await fs.appendFile(archive,'changed');
  await assert.rejects(verifyFramework(fixture),/Framework archive integrity/);
  await fs.writeFile(archive,bytes);
  const nested=path.join(fixture,'web/package.json');
  const manifest=JSON.parse(await fs.readFile(nested,'utf8'));
  manifest.dependencies['@app-patterns/commands']='file:vendor/app-patterns/app-patterns-commands-0.4.2.tgz';
  await fs.writeFile(nested,JSON.stringify(manifest));
  await assert.rejects(verifyFramework(fixture),/Framework reference/);
});


test('packaged module inputs include their mandatory local ESM imports', async () => {
  const root = path.resolve(__dirname, '../..');
  for (const file of config.files.filter(name => /\.(?:mjs|cjs)$/.test(name))) {
    const source = await fs.readFile(path.join(root, file), 'utf8');
    for (const match of source.matchAll(/(?:from\s*|import\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const dependency = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
      assert.ok(config.files.includes(dependency), `${file} requires missing package input ${dependency}`);
    }
  }
});

{
  const fs = require('node:fs/promises');
  const fss = require('node:fs');
  const path = require('node:path');
  const { createHash } = require('node:crypto');
  const { execFileSync } = require('node:child_process');
  const { compareResources } = require('../tools/package-integrity.cjs');
  const ROOT = path.resolve(__dirname, '../..');
  const BIN = path.join(ROOT, 'desktop/resources/runtime/bin');
  const sha = file => createHash('sha256').update(fss.readFileSync(file)).digest('hex');
  const patterns = ['**/*', '!**/__pycache__/**', '!**/*.pyc', '!**/.DS_Store'];
  async function trees(t) {
    await fs.mkdir(path.join(ROOT, '.build'), { recursive: true });
    const base = await fs.mkdtemp(path.join(ROOT, '.build/package-integrity-'));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const staged = path.join(base, 'staged'), packaged = path.join(base, 'packaged');
    for (const root of [staged, packaged]) {
      await fs.mkdir(path.join(root, 'bin'), { recursive: true });
      await fs.mkdir(path.join(root, 'python/lib/__pycache__'), { recursive: true });
      for (const name of ['ffmpeg', 'ffprobe']) execFileSync('/bin/cp', ['-c', path.join(BIN, name), path.join(root, 'bin', name)]);
      await fs.writeFile(path.join(root, 'python/lib/site.py'), 'print("synthetic")\n');
      await fs.symlink('site.py', path.join(root, 'python/lib/alias.py'));
    }
    await fs.writeFile(path.join(staged, 'python/lib/__pycache__/site.cpython-312.pyc'), 'filtered by the builder');
    const manifest = {};
    for (const rel of ['bin/ffmpeg', 'bin/ffprobe', 'python/lib/site.py']) manifest[rel] = sha(path.join(staged, rel));
    // As electron-builder does, with its own identifier and requirements: a new signature
    // (re-signing with identical parameters reproduces the same bytes).
    const resign = rel => execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'uk.org.mediawell.integrity-test', '--requirements', '=designated => cdhash H"' + '0'.repeat(40) + '"', path.join(packaged, rel)], { stdio: 'pipe' });
    const compare = () => compareResources({ packaged, staged, patterns, manifest });
    return { staged, packaged, manifest, resign, compare };
  }

  test('an omitted file, an extra file and a filtered file are judged by the builder filter in both directions', async t => {
    const { packaged, compare } = await trees(t);
    assert.equal((await compare()).ok, true, 'the filtered .pyc is not required');
    await fs.rm(path.join(packaged, 'python/lib/site.py'));
    const missing = await compare();
    assert.equal(missing.ok, false); assert.deepEqual(missing.missing, ['python/lib/site.py']);
    await fs.writeFile(path.join(packaged, 'python/lib/site.py'), 'print("synthetic")\n');
    await fs.writeFile(path.join(packaged, 'bin/extra'), 'not staged');
    const extra = await compare();
    assert.equal(extra.ok, false); assert.deepEqual(extra.extra, ['bin/extra']);
  });
}
