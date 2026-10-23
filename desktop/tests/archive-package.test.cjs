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
  assert.equal(manifest.version, '0.2.0');
  assert.equal(config.appId, 'uk.org.archive-search.desktop');
  assert.equal(config.productName, 'Archive Search');
  assert.equal(config.mac.identity, '-');
  assert.equal(config.mac.notarize, false);
  assert.equal(config.mac.minimumSystemVersion, '14.0');
  assert.ok(config.mac.target.every(target => target.arch.join() === 'arm64'));
  const shellFiles = ['shared/mediawell-shell.mjs', 'desktop/mediawell-cli.mjs', 'desktop/mediawell-credentials.mjs', 'desktop/mediawell-settings.mjs', 'desktop/mediawell-settings-broker.mjs', 'desktop/mediawell-shell.mjs', 'desktop/dist/settings.html', 'desktop/dist/mediawell-settings-preload.cjs', 'desktop/dist/mediawell-settings-window.js', 'desktop/dist/mediawell-settings-window.css'];
  assert.ok(config.files.every(file => file === 'package.json' || shellFiles.includes(file) || /^desktop\/archive-[^/]+\.(?:cjs|js|html|css)$/.test(file)));
  for (const file of shellFiles) assert.ok(config.files.includes(file), 'Missing shared shell input: ' + file);
  assert.ok(config.extraResources.every(resource => resource.from.startsWith('desktop/')));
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
