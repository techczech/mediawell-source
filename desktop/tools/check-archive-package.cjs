'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { satisfies } = require('semver');
const { RuntimeEnvironments, verifyTree } = require('../mediawell-runtime-environments.cjs');
const { nativeIdentity, readRegular } = require('../mediawell-native-identity.cjs');

async function inspectTree(root, current = root) {
  const files = [];
  for (const entry of await fs.readdir(current, { withFileTypes: true })) {
    // These are excluded by the runtime copy filter before they reach the app.
    if (entry.name === '__pycache__' || entry.name === '.DS_Store' || entry.name.endsWith('.pyc')) continue;
    const filename = path.join(current, entry.name);
    const relative = path.relative(root, filename);
    if (/^(?:\.env(?:\..*)?|\.data|\.venv|node_modules|__pycache__|\.git|\.DS_Store|\.cache|credentials?)$/i.test(entry.name) || /\.(?:pyc|key|sqlite3?)$/i.test(entry.name)) throw new Error(`Unshippable resource: ${relative}`);
    if (entry.name.endsWith('.pem') && (await fs.readFile(filename, 'utf8')).includes('PRIVATE KEY')) throw new Error(`Private key in resource: ${relative}`);
    if (entry.isSymbolicLink()) {
      const actual = await fs.realpath(filename);
      if (actual !== root && !actual.startsWith(`${root}${path.sep}`)) throw new Error(`Resource symlink escapes staging: ${relative}`);
    } else if (entry.isDirectory()) files.push(...await inspectTree(root, filename));
    else files.push(relative);
  }
  return files;
}

// Compare installed package bytes with the release contents digest, in addition to
// the archive/lock SHA-512. Packaging must not silently use a modified installation.
async function verifyFramework(root) {
  const read = async filename => JSON.parse(await fs.readFile(filename, 'utf8'));
  const receipt = await read(path.join(root, 'vendor/app-patterns/manifest-mediawell-app-patterns.json'));
  const ledger = await read(path.join(root, 'vendor/app-patterns/vendored.json'));
  const report = { sourceCommit: receipt.sourceCommit, packages: [] };
  for (const prefix of ['', 'web/']) {
    const manifest = await read(path.join(root, prefix, 'package.json'));
    const lock = await read(path.join(root, prefix, 'package-lock.json'));
    const framework = Object.keys(manifest.dependencies).filter(name => name.startsWith('@app-patterns/'));
    const locked = Object.keys(lock.packages).filter(name => name.includes('node_modules/@app-patterns/'));
    if (locked.length !== framework.length) throw new Error('Unexpected framework package graph.');
    for (const name of framework) {
      const release = receipt.packages[name];
      if (!release || release.commitDirty !== false || !/^[a-f0-9]{40}$/.test(release.commit)) throw new Error('Unverified framework source receipt.');
      const spec = `file:${prefix ? '../' : './'}vendor/app-patterns/${release.file}`;
      if (manifest.dependencies[name] !== spec || manifest.overrides?.[name] !== spec) throw new Error('Framework reference must use the same root vendor directory.');
      const pkg = lock.packages[`node_modules/${name}`];
      const archive = path.join(root, 'vendor/app-patterns', release.file);
      const integrity = 'sha512-' + createHash('sha512').update(await fs.readFile(archive)).digest('base64');
      if (integrity !== release.integrity || pkg?.integrity !== integrity || pkg?.version !== release.version || ledger.files[release.file]?.integrity !== integrity) throw new Error('Framework archive integrity mismatch.');
      if (path.resolve(root, prefix, pkg.resolved?.replace(/^file:/, '') || '') !== archive || pkg.link) throw new Error('Framework lock reference must use an immutable root archive.');
      const installed = path.join(root, prefix, 'node_modules', name);
      if ((await fs.lstat(installed)).isSymbolicLink()) throw new Error('Installed framework contents must not be linked.');
      const entries = [];
      async function visit(dir, relative = '') {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
          const file = path.join(dir,entry.name), rel = relative + entry.name;
          if (entry.isSymbolicLink()) throw new Error('Installed framework contents must not be linked.');
          if (entry.isDirectory()) await visit(file, rel + '/');
          else entries.push({ file: rel, data: await fs.readFile(file) });
        }
      }
      await visit(installed);
      const hash = createHash('sha256');
      for (const entry of entries.sort((a,b)=>a.file<b.file?-1:a.file>b.file?1:0)) hash.update(entry.file + '\0' + createHash('sha256').update(entry.data).digest('hex') + '\n');
      if ('sha256-' + hash.digest('base64') !== release.contentsDigest) throw new Error('Installed framework contents mismatch.');
      const archived = await read(path.join(installed,'package.json'));
      if (archived.name !== name || archived.version !== release.version) throw new Error('Installed framework identity mismatch.');
      for (const [peer, range] of Object.entries(archived.peerDependencies || {})) {
        const peerLock = lock.packages[`node_modules/${peer}`];
        if (!peerLock && archived.peerDependenciesMeta?.[peer]?.optional) continue;
        if (!peerLock || !satisfies(peerLock.version, range)) throw new Error(`Framework peer mismatch: ${name} requires ${peer} ${range}.`);
      }
      report.packages.push({ prefix, name, version: release.version, files: entries.length, integrity, commit: release.commit });
    }
  }
  return report;
}

// The staged basic engine before it is packaged: valid for the app's own check, every file
// byte-identical to its manifest entry, and every native file carrying the native
// identity of these exact bytes (packaging re-signs native files; without that record the
// packaged base would fail its startup check). Returns the number of native files.
async function verifyBundledBase(resources) {
  const root = path.join(resources, 'runtime/base-engine');
  const base = await new RuntimeEnvironments({ resources, support: path.join(resources, '.no-support') }).bundledBase({ full: true });
  if (!base || base.problem) throw new Error(`The staged basic engine does not verify (${base ? base.problem : 'no manifest'}); stage it again.`);
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'manifest-base-engine.json'), 'utf8'));
  if (await verifyTree(root, manifest.files, { full: true, ignore: rel => rel === 'manifest-base-engine.json' })) throw new Error('The staged basic engine differs from its manifest; stage it again.');
  let natives = 0;
  for (const [rel, entry] of Object.entries(manifest.files)) {
    const found = nativeIdentity(await readRegular(path.join(root, rel), 2 ** 31 - 1));
    if (!found) { if (entry.native) throw new Error(`Native identity recorded for a file that is not native: ${rel}`); continue; }
    const recorded = entry.native;
    if (!found.native || !recorded || recorded.format !== found.native.format || recorded.sha256 !== found.native.sha256 || recorded.covered !== found.native.covered) throw new Error(`Native file without its recorded native identity: ${rel}; stage the basic engine again.`);
    natives++;
  }
  return natives;
}

async function beforePack(context) {
  const root = context.packager.projectDir;
  await verifyFramework(root);
  const resources = path.join(root, 'desktop/resources');
  const files = await inspectTree(resources);
  await inspectTree(path.join(root, 'desktop/dist'));
  for (const file of ['settings.html', 'mediawell-settings-preload.cjs', 'mediawell-settings-window.js', 'mediawell-settings-window.css']) await fs.access(path.join(root, 'desktop/dist', file));
  for (const file of ['runtime/python/bin/python3', 'runtime/bin/uv', 'runtime/bin/ffmpeg', 'runtime/bin/ffprobe', 'runtime/manifest-runtime.json', 'engine/rag_worker/api.py', 'engine/rag_worker/desktop_relocation.py', 'engine/rag_worker/catalogue_identity.py', 'engine/web/dist/index.html', 'engine/web/dist/pdfjs/pdf.worker.min.mjs', 'engine/web/dist/pdfjs/standard_fonts/LiberationSans-Regular.ttf', 'engine/web/dist/pdfjs/wasm/openjpeg_nowasm_fallback.js', 'engine/web/dist/pdfjs/cmaps/UniGB-UTF16-H.bcmap', 'engine/requirements-desktop.txt', 'engine/runtime-catalogue-mediawell.json', 'runtime/base-engine/manifest-base-engine.json', 'runtime/base-engine/boot/sitecustomize.py']) await fs.access(path.join(resources, file));
  // The staged engine must belong to this release, and the icon to the locked design.
  const pkg = require(path.join(root, 'package.json'));
  const release = JSON.parse(await fs.readFile(path.join(resources, 'engine/release-mediawell.json'), 'utf8'));
  if (release.product !== pkg.productName || release.version !== pkg.version || release.contains_private_data !== false) throw new Error('Stage the engine for this release before packaging.');
  if (!(await fs.readFile(path.join(root, 'desktop/packaging/icon.icns'))).subarray(0, 4).equals(Buffer.from('icns'))) throw new Error('Generate the MediaWell icon before packaging.');
  await verifyBundledBase(resources);
  const runtimeFiles = files.filter(file => file.startsWith(`runtime${path.sep}`));
  if (!runtimeFiles.some(file => /licen[cs]e|copying/i.test(file))) throw new Error('Bundle the runtime licences before packaging.');
  for (const file of ['notice-archive-desktop.md', 'electron-LICENSE', 'electron-LICENSES.chromium.html', 'report-archive-dependencies.json']) await fs.access(path.join(root, 'desktop/packaging', file));
  const artifact = JSON.parse(await fs.readFile(path.join(root, 'desktop/packaging/report-archive-electron-artifact.json'), 'utf8'));
  if (artifact.version !== require(path.join(root, 'package.json')).devDependencies.electron || !/^[a-f0-9]{64}$/.test(artifact.sha256)) throw new Error('Run the checksum-verified Electron download before packaging.');
}

module.exports = { beforePack, inspectTree, verifyFramework, verifyBundledBase };
