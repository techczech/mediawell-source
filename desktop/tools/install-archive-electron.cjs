'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

async function install() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Build Archive Search on Apple Silicon macOS.');
  const root = path.resolve(__dirname, '../..');
  const version = require(path.join(root, 'package.json')).devDependencies.electron;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Electron must have an exact version.');
  const name = `electron-v${version}-darwin-arm64.zip`;
  const base = `https://github.com/electron/electron/releases/download/v${version}`;
  const response = await fetch(`${base}/SHASUMS256.txt`, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Cannot download official checksums (${response.status}).`);
  const sums = await response.text();
  const line = sums.split('\n').find(line => line.trim().endsWith(` ${name}`) || line.trim().endsWith(` *${name}`));
  const expected = line?.match(/^[a-f0-9]{64}/)?.[0];
  if (!expected) throw new Error('The official checksum list does not contain the selected Electron artifact.');
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-electron-download-'));
  try {
    const download = await fetch(`${base}/${name}`, { signal: AbortSignal.timeout(600_000) });
    if (!download.ok) throw new Error(`Cannot download Electron (${download.status}).`);
    const filename = path.join(folder, name);
    const file = await fs.open(filename, 'wx', 0o600);
    const hash = createHash('sha256');
    try { for await (const chunk of download.body) { hash.update(chunk); await file.write(chunk); } }
    finally { await file.close(); }
    const actual = hash.digest('hex');
    if (actual !== expected) throw new Error('Electron SHA-256 verification failed. Nothing was installed.');
    const destination = path.join(root, 'node_modules/electron/dist');
    await fs.rm(destination, { recursive: true, force: true });
    await fs.mkdir(destination, { recursive: true });
    execFileSync('/usr/bin/ditto', ['-xk', filename, destination]);
    await fs.writeFile(path.join(root, 'node_modules/electron/path.txt'), 'Electron.app/Contents/MacOS/Electron');
    const packaging = path.join(root, 'desktop/packaging');
    await fs.mkdir(packaging, { recursive: true });
    for (const license of ['LICENSE', 'LICENSES.chromium.html']) {
      await fs.copyFile(path.join(destination, license), path.join(packaging, `electron-${license}`));
    }
    await fs.writeFile(path.join(packaging, 'report-archive-electron-artifact.json'), `${JSON.stringify({ version, url: `${base}/${name}`, checksumURL: `${base}/SHASUMS256.txt`, sha256: actual, verifiedAt: new Date().toISOString() }, null, 2)}\n`);
    process.stdout.write(`Verified Electron ${version} darwin-arm64 SHA-256 ${actual}\n`);
  } finally { await fs.rm(folder, { recursive: true, force: true }); }
}

if (require.main === module) install().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
module.exports = { install };
