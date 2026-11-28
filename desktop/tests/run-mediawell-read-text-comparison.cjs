'use strict';
// Run via the laptop agent-run slot. Use a short private scratch path on macOS for the content socket.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { launchBounded } = require('../tools/smoke-launch.cjs');

const repo = path.resolve(__dirname, '../..');

async function main() {
  const [requestedScratch, shippedRuntime, testMode] = process.argv.slice(2);
  assert.ok(testMode === undefined || testMode === '--pdf-review' || testMode === '--paged-pdf-review');
  const pdfReview = testMode === '--paged-pdf-review' ? 22 : testMode === '--pdf-review' ? 2 : 0;
  assert.ok(path.isAbsolute(requestedScratch ?? '') && path.isAbsolute(shippedRuntime ?? ''),
    'Supply an absolute empty scratch directory and an absolute staged runtime directory.');
  const mode = await fs.lstat(requestedScratch);
  assert.ok(mode.isDirectory() && mode.uid === process.getuid() && !(mode.mode & 0o077));
  // The vault authority requires a canonical original path. macOS /tmp is a link.
  const scratch = await fs.realpath(requestedScratch);
  assert.deepEqual(await fs.readdir(scratch), [], 'Use a fresh scratch directory.');
  assert.ok(Buffer.byteLength(path.join(scratch, 'profile/support/cli/socket')) <= 103, 'Use a short scratch path.');

  const resources = path.join(scratch, 'resources');
  const engine = path.join(resources, 'engine');
  const profile = path.join(scratch, 'profile');
  await fs.mkdir(engine, { recursive: true });
  await fs.mkdir(profile, { mode: 0o700 });
  await fs.symlink(shippedRuntime, path.join(resources, 'runtime'));
  // The engine resolves its web bundle relative to the real Python source path.
  await fs.cp(path.join(repo, 'rag_worker'), path.join(engine, 'rag_worker'), {
    recursive: true, filter: filename => path.basename(filename) !== '__pycache__',
  });
  await fs.copyFile(path.join(repo, 'desktop-runtime/requirements-desktop.txt'), path.join(engine, 'requirements-desktop.txt'));
  const { build } = await import('../../web/node_modules/vite/dist/node/index.js');
  await build({ root: path.join(repo, 'web'), build: { outDir: path.join(engine, 'web/dist'), emptyOutDir: false } });

  const run = await launchBounded(require('electron'), [repo, '--smoke-test'], {
    cwd: repo,
    timeout: 180_000,
    env: {
      HOME: profile, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: scratch, LANG: 'en_GB.UTF-8',
      ARCHIVE_SEARCH_RESOURCES: resources,
      ARCHIVE_SEARCH_SMOKE_ROOT: profile,
      ARCHIVE_SEARCH_SMOKE_MODE: 'read-text-comparison',
      // The production PDF reader applies its own sandbox. macOS refuses that profile
      // inside the comparison test's additional outer sandbox. Both readers are loopback fixtures.
      ARCHIVE_SEARCH_SMOKE_OFFLINE: pdfReview ? '0' : '1',
      ARCHIVE_SEARCH_SMOKE_PDF_REVIEW: pdfReview === 22 ? 'paged' : pdfReview ? '1' : '0',
    },
  });
  console.log(JSON.stringify(run));
  assert.equal(run.code, 0);
  assert.equal(run.failure, null);
  assert.equal(run.result?.ok, true);
  assert.deepEqual(run.result.journey, pdfReview === 22 ? { pdfPagesInReview: 22, nextPage: 22, afterDiscard: 21 }
    : pdfReview ? { pdfPagesInReview: 2 } : { readings: 3, queued: 1, acceptedThroughReview: 2 });
  assert.ok(run.stages.includes('quit-engine-stopped'));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
