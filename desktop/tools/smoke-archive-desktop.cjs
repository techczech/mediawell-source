'use strict';
// Hidden checks of the real app (dev Electron, or a packaged MediaWell.app with --app).
// Every launch gets an isolated private root under the temporary folder; the app may use
// nothing else for profile, support or a synthetic Archive Search folder. The root is
// removed after success and after failure. A minimal environment is passed: no tokens,
// proxies or developer paths. Results (no media, no secrets) go to the log folder.
//
//   bootstrap | engine | recovery     one launch each
//   journeys                          import, views, Settings, CLI, Get started; then restart
//   migration                         synthetic Archive Search folder copied; then its engine
//   migration-refusal                 an open old app and a loosened file each defer the copy
//   refusal                           launches without a valid isolated root exit before setup
//   models                            pinned local models on the synthetic media (downloads)
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const CACHE = path.join(ROOT, '.build/cache');
const LOGS = path.join(ROOT, '.build/preview-delivery/logs');
const MODES = ['bootstrap', 'engine', 'recovery', 'journeys', 'migration', 'migration-refusal', 'refusal', 'models'];
const RUNTIME_MODES = ['engine', 'recovery', 'journeys', 'restart', 'migrated-engine', 'models'];

function target(args) {
  const index = args.indexOf('--app');
  if (index === -1) return { executable: require(path.join(ROOT, 'node_modules/electron')), prefix: [ROOT], packaged: false };
  const bundle = args[index + 1];
  if (!bundle || !path.isAbsolute(bundle) || !bundle.endsWith('.app')) throw new Error('--app requires the absolute path to the real packaged MediaWell.app.');
  return { executable: path.join(bundle, 'Contents/MacOS/MediaWell'), prefix: [], packaged: true };
}

function launch(app, mode, root, timeout = 3 * 60 * 60_000) {
  const env = { HOME: os.homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: os.tmpdir(), LANG: 'en_GB.UTF-8', ARCHIVE_SEARCH_SMOKE_MODE: mode };
  if (root !== undefined) env.ARCHIVE_SEARCH_SMOKE_ROOT = root;
  const child = spawn(app.executable, [...app.prefix, '--smoke-test'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  // Never forward unredacted engine or Electron diagnostics.
  child.stderr.resume();
  const timer = setTimeout(() => child.kill('SIGTERM'), timeout);
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      const line = output.split('\n').find(l => l.startsWith('ARCHIVE_SMOKE_RESULT '));
      const stages = output.split('\n').filter(l => l.startsWith('ARCHIVE_SMOKE_STAGE ')).map(l => l.slice(20));
      resolve({ code, signal, result: line ? JSON.parse(line.slice(21)) : null, stages, pid: child.pid });
    });
  });
}

function survivors(pids = []) {
  return pids.filter(pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } });
}

async function expectRun(app, mode, root, { ok = true } = {}) {
  const run = await launch(app, mode, root);
  if (!run.result) throw new Error(`${mode}: no structured result (exit ${run.code}, signal ${run.signal}, last stage ${run.stages.at(-1) || 'none'}).`);
  if (run.result.ok !== ok || (ok && run.code !== 0)) throw new Error(`${mode}: ${run.result.error || `exit ${run.code}, signal ${run.signal}`} (stages ${run.stages.slice(-4).join(' > ') || 'none'}).`);
  const alive = survivors(run.result.childPids);
  if (alive.length) throw new Error(`${mode}: ${alive.length} owned engine process(es) survived application quit.`);
  const socket = await fs.lstat(path.join(root, 'support/cli/socket')).catch(() => null);
  if (socket) throw new Error(`${mode}: the content socket remained after quit.`);
  return { ...run.result, exit: run.code, stages: run.stages, processCleanup: true };
}

// APFS clones of the verified project caches: same bytes, no extra space, no relaxed checks.
function clone(from, to) {
  if (!fss.existsSync(from)) return false;
  fss.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  execFileSync('/bin/cp', ['-c', '-R', from, to]);
  return true;
}
function seed(root, { models = false } = {}) {
  const support = path.join(root, 'support');
  const seeded = { uv: clone(path.join(CACHE, 'uv-wheels'), path.join(support, 'cache/uv')) };
  if (models) seeded.models = clone(path.join(CACHE, 'models/hub'), path.join(support, 'models/hub'));
  return seeded;
}
// After a successful run, keep newly verified downloads as reusable project caches.
function harvest(root, { models = false } = {}) {
  const support = path.join(root, 'support'), kept = {};
  const installed = fss.existsSync(path.join(support, 'runtime')) && fss.readdirSync(path.join(support, 'runtime')).some(name => fss.existsSync(path.join(support, 'runtime', name, 'archive-runtime-ready.json')));
  if (installed && !fss.existsSync(path.join(CACHE, 'uv-wheels'))) kept.uv = clone(path.join(support, 'cache/uv'), path.join(CACHE, 'uv-wheels'));
  if (models && fss.existsSync(path.join(support, 'models/hub'))) {
    // Rebuilt in the standard layout: each snapshot entry links to blobs/<content address>,
    // whose bytes are cloned from the final target (newer clients keep a shared store).
    for (const name of fss.readdirSync(path.join(support, 'models/hub')).filter(n => n.startsWith('models--'))) {
      const from = path.join(support, 'models/hub', name), to = path.join(CACHE, 'models/hub', name);
      let merged = 0;
      const visit = relative => {
        for (const entry of fss.readdirSync(path.join(from, relative), { withFileTypes: true })) {
          const rel = path.join(relative, entry.name);
          if (entry.isDirectory()) { visit(rel); continue; }
          if (!entry.isSymbolicLink() || fss.existsSync(path.join(to, rel))) continue;
          const blob = path.basename(fss.readlinkSync(path.join(from, rel)));
          const stored = path.join(to, 'blobs', blob);
          if (!fss.existsSync(stored)) clone(fss.realpathSync(path.join(from, rel)), stored);
          fss.mkdirSync(path.dirname(path.join(to, rel)), { recursive: true });
          fss.symlinkSync(path.relative(path.dirname(path.join(to, rel)), stored), path.join(to, rel));
          merged++;
        }
      };
      if (fss.existsSync(path.join(from, 'snapshots'))) visit('snapshots');
      if (merged) kept[name] = merged;
    }
  }
  return kept;
}

async function legacy(root) {
  const { buildLegacy, treeDigest } = require('../tests/fixtures/legacy-support.cjs');
  const external = path.join(root, 'originals');
  await fs.mkdir(external, { mode: 0o700 });
  // The engine test interpreter (when present) makes the saved research with the real engine.
  const engine = path.join(ROOT, '.build/engine-tests/bin/python');
  await buildLegacy(path.join(root, 'legacy-support'), external, { engine: fss.existsSync(engine) ? engine : null });
  return { digest: () => treeDigest(path.join(root, 'legacy-support')) };
}

async function sequence(app, mode, root) {
  const results = [];
  if (mode === 'refusal') {
    // No root, a relative root, a missing root: each exits 2 before any profile or support.
    for (const value of [undefined, 'relative/root', path.join(root, 'missing')]) {
      const run = await launch(app, 'bootstrap', value, 120_000);
      if (run.code !== 2 || run.result?.refused !== 'smoke-root') throw new Error(`refusal: a launch without a valid isolated root was not refused (exit ${run.code}).`);
      results.push({ root: value === undefined ? 'absent' : value.startsWith('relative') ? 'relative' : 'missing', exit: run.code, refused: run.result.refused });
    }
    if ((await fs.readdir(root)).length) throw new Error('refusal: a refused launch created files.');
    if (fss.existsSync(path.join(ROOT, 'relative'))) throw new Error('refusal: a relative root was created.');
    return results;
  }
  if (mode === 'migration-refusal') {
    for (const variant of ['open-old-app', 'loosened-permissions']) {
      const fixture = await legacy(root);
      const old = path.join(root, 'legacy-support');
      if (variant === 'open-old-app') { await fs.rm(path.join(old, 'SingletonLock')); await fs.symlink(`synthetic-host-${process.pid}`, path.join(old, 'SingletonLock')); }
      else await fs.chmod(path.join(old, 'data/desktop-job.json'), 0o666);
      const before = await fixture.digest();
      const run = await expectRun(app, 'migration-refusal', root);
      if (JSON.stringify(await fixture.digest()) !== JSON.stringify(before)) throw new Error(`migration-refusal: the Archive Search folder changed (${variant}).`);
      const support = await fs.readdir(path.join(root, 'support')).catch(() => []);
      if (support.length) throw new Error(`migration-refusal: MediaWell created data beside a deferred copy (${variant}).`);
      results.push({ variant, migration: run.migration, legacyUnchanged: true, supportEmpty: true });
      for (const name of await fs.readdir(root)) await fs.rm(path.join(root, name), { recursive: true, force: true });
    }
    return results;
  }
  if (mode === 'migration') {
    const fixture = await legacy(root);
    const before = await fixture.digest();
    results.push(await expectRun(app, 'migration', root));
    const seeded = seed(root);
    results.push({ ...(await expectRun(app, 'migrated-engine', root)), seeded });
    if (JSON.stringify(await fixture.digest()) !== JSON.stringify(before)) throw new Error('migration: the Archive Search folder changed.');
    results.push({ legacyUnchanged: true, harvested: harvest(root) });
    return results;
  }
  const models = mode === 'models';
  const seeded = RUNTIME_MODES.includes(mode) ? seed(root, { models }) : {};
  results.push({ ...(await expectRun(app, mode, root)), seeded });
  if (mode === 'journeys') results.push(await expectRun(app, 'restart', root));
  if (RUNTIME_MODES.includes(mode)) results.push({ harvested: harvest(root, { models }) });
  return results;
}

async function smoke() {
  const args = process.argv.slice(2);
  const mode = args.find(arg => MODES.includes(arg)) || 'bootstrap';
  const app = target(args);
  // The resolved path: app-owned folders refuse a support path that passes through a link.
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mediawell-smoke-')));
  let outcome;
  try {
    outcome = { ok: true, mode, packaged: app.packaged, results: await sequence(app, mode, root) };
  } catch (error) {
    outcome = { ok: false, mode, packaged: app.packaged, error: error.message };
  } finally {
    // Verified downloads are kept even when a later check failed: uv wheels once the
    // runtime install verified them; model files are checked by prepare_model_cache.py.
    try { if (fss.existsSync(path.join(root, 'support/runtime'))) outcome.harvested = harvest(root, { models: mode === 'models' }); } catch {}
    // Temporary profiles, support, sockets and synthetic folders go in every case.
    await fs.rm(root, { recursive: true, force: true });
    outcome.rootRemoved = !fss.existsSync(root);
  }
  await fs.mkdir(LOGS, { recursive: true });
  const log = path.join(LOGS, `smoke-${mode}-${app.packaged ? 'packaged' : 'dev'}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  await fs.writeFile(log, JSON.stringify(outcome, null, 2) + '\n');
  process.stdout.write(`${JSON.stringify({ ok: outcome.ok, mode, log: path.relative(ROOT, log), error: outcome.error })}\n`);
  if (!outcome.ok) process.exitCode = 1;
}

smoke().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
