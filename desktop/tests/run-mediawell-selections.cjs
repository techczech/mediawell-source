'use strict';
// Hidden Selection journey using a newly built renderer and the bundled runtime.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');

async function main() {
  const [requestedScratch, shippedRuntime, job = 'add'] = process.argv.slice(2);
  assert.ok(path.isAbsolute(requestedScratch ?? '') && path.isAbsolute(shippedRuntime ?? '') &&
    ['add', 'play', 'compare'].includes(job),
    'Usage: node desktop/tests/run-mediawell-selections.cjs <absolute empty scratch> <absolute staged runtime> [add|play|compare]');
  const mode = await fs.lstat(requestedScratch);
  assert.ok(mode.isDirectory() && mode.uid === process.getuid() && !(mode.mode & 0o077),
    'Use a private scratch directory you own.');
  const scratch = await fs.realpath(requestedScratch);
  assert.deepEqual(await fs.readdir(scratch), [], 'Use a fresh scratch directory.');
  assert.ok(Buffer.byteLength(path.join(scratch, 'support/cli/socket')) <= 103, 'Use a short scratch path.');
  await fs.access(path.join(shippedRuntime, 'manifest-runtime.json'));

  const resources = path.join(scratch, 'resources');
  const engine = path.join(resources, 'engine');
  await fs.mkdir(engine, { recursive: true });
  await fs.symlink(await fs.realpath(shippedRuntime), path.join(resources, 'runtime'));
  // storage.py derives the static site root from its real path, so stage actual sources.
  await fs.cp(path.join(root, 'rag_worker'), path.join(engine, 'rag_worker'), {
    recursive: true, filter: filename => path.basename(filename) !== '__pycache__',
  });
  await fs.copyFile(path.join(root, 'desktop-runtime/requirements-desktop.txt'), path.join(engine, 'requirements-desktop.txt'));

  const dist = path.join(engine, 'web/dist');
  const { build } = await import('../../web/node_modules/vite/dist/node/index.js');
  await build({ root: path.join(root, 'web'), build: { outDir: dist, emptyOutDir: false } });
  const index = path.join(dist, 'index.html');
  assert.ok((await fs.stat(index).catch(() => null))?.isFile(), `Fresh Selection renderer build is missing: ${index}`);

  const child = spawn(require('electron'), [path.join(__dirname, 'mediawell-selections.electron.cjs')], {
    cwd: root, stdio: 'inherit',
    env: {
      HOME: scratch, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: process.env.TMPDIR,
      MW_SELECTION_TEST_ROOT: scratch, MW_SELECTION_TEST_RESOURCES: resources,
      MW_SELECTION_TEST_NODE: process.execPath, MW_SELECTION_TEST_JOB: job,
    },
  });
  const [code, signal] = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (status, reason) => resolve([status, reason]));
  });
  assert.equal(code, 0, `Hidden Selection ${job} journey exited with ${signal ?? code}.`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
