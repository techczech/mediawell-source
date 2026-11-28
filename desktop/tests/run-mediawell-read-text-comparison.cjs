'use strict';
// Run via the laptop agent-run slot. Use a short private scratch path on macOS for the content socket.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { launchBounded } = require('../tools/smoke-launch.cjs');

const repo = path.resolve(__dirname, '../..');

async function main() {
  const [requestedScratch, shippedRuntime, testMode, benchmarkSize = '40000'] = process.argv.slice(2);
  const pdfModes = { '--pdf-review': '1', '--paged-pdf-review': 'paged', '--large-pdf-review': 'large',
    '--benchmark-review-count': 'benchmark', '--external-review-count': 'external' };
  assert.ok(testMode === undefined || Object.hasOwn(pdfModes, testMode));
  const pdfReview = pdfModes[testMode] ?? '0';
  if (pdfReview === 'benchmark') assert.ok(['40000', '100000'].includes(benchmarkSize));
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
    timeout: pdfReview === 'benchmark' ? 360_000 : 180_000,
    env: {
      HOME: profile, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: scratch, LANG: 'en_GB.UTF-8',
      ARCHIVE_SEARCH_RESOURCES: resources,
      ARCHIVE_SEARCH_SMOKE_ROOT: profile,
      ARCHIVE_SEARCH_SMOKE_MODE: 'read-text-comparison',
      // The production PDF reader applies its own sandbox. macOS refuses that profile
      // inside the comparison test's additional outer sandbox. Both readers are loopback fixtures.
      ARCHIVE_SEARCH_SMOKE_OFFLINE: pdfReview === '0' ? '1' : '0',
      ARCHIVE_SEARCH_SMOKE_PDF_REVIEW: pdfReview,
      ARCHIVE_SEARCH_SMOKE_BENCHMARK_RECORDS: benchmarkSize,
    },
  });
  console.log(JSON.stringify(run));
  assert.equal(run.code, 0);
  assert.equal(run.failure, null);
  assert.equal(run.result?.ok, true);
  const journeys = {
    '0': { readings: 3, queued: 1, acceptedThroughReview: 2 },
    '1': { pdfPagesInReview: 2 },
    paged: { pdfPagesInReview: 22, nextPage: 22, afterDiscard: 21 },
    large: { records: 1001, pdfPagesInReview: 42, nextPage: 42, afterDiscard: 41 },
    external: { records: 1001, beforeEdit: 43, afterEdit: 42 },
  };
  if (pdfReview === 'benchmark') {
    const { records, first, afterDiscard, pageTurn } = run.result.journey;
    assert.equal(records, Number(benchmarkSize));
    for (const [measure, expected] of [[first, 3000], [afterDiscard, 2999], [pageTurn, 2999]]) {
      assert.ok(Number.isFinite(measure.viewMs) && measure.countMs >= measure.viewMs);
      assert.ok(measure.waitingTotal === expected || measure.waitingTotal === null,
        'A missing count is a benchmark result, but a displayed count must be right.');
    }
  } else {
    assert.deepEqual(run.result.journey, journeys[pdfReview]);
  }
  assert.ok(run.stages.includes('quit-engine-stopped'));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
