'use strict';
// Hidden checks of the real app (dev Electron, or a packaged MultiWell.app with --app).
// Every launch gets an isolated private root in this project's .build folder; the app may
// use nothing else for profile, support or a synthetic Archive Search folder. The root's
// name is short, so its content socket (support/cli/socket) fits the 103-byte limit for
// socket paths; the harness checks that before it starts. The root is removed after
// success and after failure once its engine leases are proven released; otherwise it is
// kept and named in the failed run's log (finishRoot). A minimal environment is passed: no
// tokens, proxies or developer paths. Results (no media, no secrets) go to the log folder.
//
//   bootstrap | engine | recovery     one launch each; the bundled basic engine opens the Library
//                                     with no download, as the app starts it (no setup button)
//   journeys                          import, views, Settings, CLI, Get started; then restart
//   runtime-setup                     optional local packages through the real bridge and CLI:
//                                     review, begin, pause/resume, verify, activate, Library
//                                     reconnection on the same synthetic sources (real pinned
//                                     wheels from the pinned host; no model file); then a
//                                     restart on the activated runtime (runtime-setup-restart)
//   migration                         synthetic Archive Search folder copied; then its engine
//   migration-refusal                 an open old app and a loosened file each defer the copy
//   library-refusal                   a move into My library under way, and an unreadable library record,
//                                     each stop launch() at joinLibrary: no engine, no marker left, no data
//   refusal                           launches without a valid isolated root exit before setup
//   support-refusal                   a file, a link to the old folder or a shared folder in place
//                                     of MediaWell's support folder, or of the browser profile folder
//                                     inside a valid one: refused before anything is written
//   models                            optional packages (as runtime-setup), then pinned local models
//                                     on the synthetic media (downloads; not run for 0.3.0-alpha.2)
//
// Every launch except runtime-setup and models asks the app (ARCHIVE_SEARCH_SMOKE_OFFLINE)
// to start its engine and their helpers under a macOS sandbox profile that denies all
// network except loopback and local sockets (archive-smoke.cjs, after a positive control):
// the basic engine, recovery, journeys and the restart on an activated runtime must need no
// network. (Chromium's own sandbox cannot start inside a sandbox profile, so the app
// itself is not wrapped; it makes no request the session blocker does not cancel.)
//   --recover <absolute log>          a later check of a root a failed run kept
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { launchBounded } = require('./smoke-launch.cjs');
const { leasesReleased, LEASE_RELEASE_MS } = require('../mediawell-lease.cjs');

const ROOT = path.resolve(__dirname, '../..');
const CACHE = path.join(ROOT, '.build/cache');
const LOGS = path.join(ROOT, '.build/preview-delivery/logs');
const MODES = ['bootstrap', 'engine', 'recovery', 'journeys', 'migration', 'migration-refusal', 'library-refusal', 'refusal', 'support-refusal', 'runtime-setup', 'models'];
const RUNTIME_MODES = ['engine', 'recovery', 'journeys', 'restart', 'migrated-engine', 'runtime-setup', 'runtime-setup-restart', 'models'];
// The two modes that fetch from the network by design (pinned package host, model hosts).
const NETWORK_MODES = ['runtime-setup', 'models'];
const offline = mode => !NETWORK_MODES.includes(mode);
// macOS socket paths hold 103 bytes; the app refuses a longer content socket path.
const SOCKET_BYTES = 103, CONTENT_SOCKET = 'support/cli/socket';

function target(args) {
  const index = args.indexOf('--app');
  if (index === -1) return { executable: require(path.join(ROOT, 'node_modules/electron')), prefix: [ROOT], packaged: false, resources: process.env.ARCHIVE_SEARCH_RESOURCES || path.join(ROOT, 'desktop/resources') };
  const bundle = args[index + 1];
  if (!bundle || !path.isAbsolute(bundle) || !bundle.endsWith('.app')) throw new Error('--app requires the absolute path to the real packaged MultiWell.app.');
  return { executable: path.join(bundle, 'Contents/MacOS/MultiWell'), prefix: [], packaged: true, resources: path.join(bundle, 'Contents/Resources') };
}

// Bounded: a hang or output flood ends in the owned engines' and then the app's kill.
async function launch(app, mode, root, timeout = 3 * 60 * 60_000) {
  const env = { HOME: os.homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: os.tmpdir(), LANG: 'en_GB.UTF-8', ARCHIVE_SEARCH_SMOKE_MODE: mode, ...(offline(mode) ? { ARCHIVE_SEARCH_SMOKE_OFFLINE: '1' } : {}) };
  if (root !== undefined) env.ARCHIVE_SEARCH_SMOKE_ROOT = root;
  const run = await launchBounded(app.executable, [...app.prefix, '--smoke-test'], { cwd: ROOT, env, timeout });
  if (run.failure) throw new Error(`${mode}: the app ${run.failure === 'launch' ? 'could not start' : run.failure === 'output' ? 'wrote too much output' : 'timed out'} (last stage ${run.stages.at(-1) || 'none'}; killed ${run.killed.length} owned engine group(s)).`);
  return run;
}

function survivors(pids = []) {
  return pids.filter(pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } });
}

// The engine's job supervisor and worker run outside its reported process group. They hold
// the data roots' engine leases until they have stopped, so every data root under this
// run's support folder must have its leases released (after the supervisor's bounded
// cleanup) before the app counts as stopped. The app's own bundled interpreter probes them.
async function leasesFree(app, root, { waitMs = LEASE_RELEASE_MS } = {}) {
  const support = path.join(root, 'support'), roots = [path.join(support, 'data')];
  const teaching = path.join(support, 'teaching');
  for (const name of await fs.readdir(teaching).catch(() => [])) if (name === 'example' || /^\.removing-[a-f0-9]{32}$/.test(name)) roots.push(path.join(teaching, name, 'data'));
  const tools = { python: path.join(app.resources, 'runtime/python/bin/python3'), engine: path.join(app.resources, 'engine') };
  const held = [];
  for (const data of roots) if (!await leasesReleased(data, tools, { waitMs })) held.push(path.relative(root, data));
  return held;
}

async function expectRun(app, mode, root, { ok = true } = {}) {
  const run = await launch(app, mode, root);
  if (!run.result) throw new Error(`${mode}: no structured result (exit ${run.code}, signal ${run.signal}, last stage ${run.stages.at(-1) || 'none'}).`);
  if (run.result.ok !== ok || (ok && run.code !== 0)) throw new Error(`${mode}: ${run.result.error || `exit ${run.code}, signal ${run.signal}`} (stages ${run.stages.slice(-4).join(' > ') || 'none'}).`);
  const alive = survivors([...new Set([...(run.result.childPids || []), ...run.owned])]);
  if (alive.length) throw new Error(`${mode}: ${alive.length} owned engine process(es) survived application quit.`);
  const held = await leasesFree(app, root);
  if (held.length) throw new Error(`${mode}: an engine lease stayed held after quit (${held.join(', ')}): a job supervisor or worker outlived the engine.`);
  const socket = await fs.lstat(path.join(root, CONTENT_SOCKET)).catch(() => null);
  if (socket) throw new Error(`${mode}: the content socket remained after quit.`);
  return { ...run.result, exit: run.code, stages: run.stages, processCleanup: true, leasesReleased: true };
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
  // The bundled basic engine needs no package cache; a retained uv wheel cache is not seeded.
  const seeded = {};
  if (models) seeded.models = clone(path.join(CACHE, 'models/hub'), path.join(support, 'models/hub'));
  return seeded;
}
// After a successful run, keep newly verified model downloads as reusable project caches.
function harvest(root, { models = false } = {}) {
  const support = path.join(root, 'support'), kept = {};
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

// What sits at a path, without following a link: type, mode, target or bytes, entries.
async function entryState(filename) {
  const stat = await fs.lstat(filename).catch(() => null);
  if (!stat) return null;
  if (stat.isSymbolicLink()) return { link: await fs.readlink(filename) };
  if (stat.isFile()) return { file: (await fs.readFile(filename)).toString('base64'), mode: stat.mode };
  return { folder: (await fs.readdir(filename)).sort(), mode: stat.mode };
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
    for (const variant of ['open-old-app', 'stale-singleton', 'loosened-permissions']) {
      const fixture = await legacy(root);
      const old = path.join(root, 'legacy-support');
      let server = null;
      if (variant !== 'loosened-permissions') { await fs.rm(path.join(old, 'SingletonLock')); await fs.symlink(`synthetic-host-${process.pid}`, path.join(old, 'SingletonLock')); }
      if (variant === 'open-old-app') {
        // An open app answers on its singleton socket (a link to a short temporary path).
        const socket = path.join(root, `mw-${process.pid}.sock`);
        await fs.rm(socket, { force: true });
        server = require('node:net').createServer(connection => connection.destroy());
        await new Promise(resolve => server.listen(socket, resolve));
        await fs.symlink(socket, path.join(old, 'SingletonSocket'));
      }
      if (variant === 'loosened-permissions') await fs.chmod(path.join(old, 'data/desktop-job.json'), 0o666);
      const before = await fixture.digest();
      let run;
      try { run = await expectRun(app, 'migration-refusal', root); }
      finally { if (server) { server.close(); await fs.rm(path.join(root, `mw-${process.pid}.sock`), { force: true }); } }
      const expected = { 'open-old-app': 'active', 'stale-singleton': 'stale-singleton', 'loosened-permissions': 'permissions' }[variant];
      if (run.migration?.reason !== expected) throw new Error(`migration-refusal: ${variant} deferred as ${run.migration?.reason}, expected ${expected}.`);
      if (JSON.stringify(await fixture.digest()) !== JSON.stringify(before)) throw new Error(`migration-refusal: the Archive Search folder changed (${variant}).`);
      // Its Chromium profile (inside support, as in the product) is not MediaWell data.
      const support = (await fs.readdir(path.join(root, 'support')).catch(() => [])).filter(name => name !== 'browser');
      if (support.length) throw new Error(`migration-refusal: MediaWell created data beside a deferred copy (${variant}).`);
      results.push({ variant, migration: run.migration, legacyUnchanged: true, supportEmpty: true });
      for (const name of await fs.readdir(root)) await fs.rm(path.join(root, name), { recursive: true, force: true });
    }
    return results;
  }
  if (mode === 'library-refusal') {
    // launch() joins the library before anything else. A live migration lock (this harness's own pid is a live
    // process) and a damaged state file must each refuse, leave no app marker and start no engine or data folder.
    const { migrationLockFile, libraryStateFile, appMarkerFile } = require('../mediawell-support.cjs');
    const support = path.join(root, 'support');
    for (const [variant, expected] of [['migrating', 'migrating'], ['unreadable', 'unreadable']]) {
      await fs.rm(support, { recursive: true, force: true });
      await fs.mkdir(path.join(support, 'browser'), { recursive: true, mode: 0o700 });
      await fs.mkdir(path.join(support, 'vaults'), { mode: 0o700 });
      if (variant === 'migrating') await fs.writeFile(migrationLockFile(support), String(process.pid), { mode: 0o600 });
      else await fs.writeFile(libraryStateFile(support), '{ not json', { mode: 0o600 });
      const run = await launch(app, 'library-refusal', root, 120_000);
      if (run.code !== 0 || run.result?.ok !== true || run.result?.library !== expected) throw new Error(`library-refusal: ${variant} was not refused as ${expected} (exit ${run.code}, result ${JSON.stringify(run.result)}).`);
      if (run.owned.length || run.result.childPids?.length) throw new Error(`library-refusal: an engine was started (${variant}).`);
      if (await fs.lstat(appMarkerFile(support)).then(() => true, () => false)) throw new Error(`library-refusal: the app marker was left behind (${variant}).`);
      if (await fs.lstat(path.join(support, 'data')).then(() => true, () => false)) throw new Error(`library-refusal: a data folder was created (${variant}).`);
      if (await fs.lstat(path.join(root, CONTENT_SOCKET)).then(() => true, () => false)) throw new Error(`library-refusal: a content socket exists (${variant}).`);
      results.push({ variant, exit: run.code, library: run.result.library, noEngine: true, markerReleased: true, noDataFolder: true });
    }
    return results;
  }
  if (mode === 'support-refusal') {
    for (const variant of ['file', 'link-to-old-folder', 'shared-folder', 'browser-link-to-old-folder', 'browser-file', 'browser-shared-folder']) {
      const fixture = await legacy(root);
      const support = path.join(root, 'support'), browser = path.join(support, 'browser');
      // The profile variants: a valid private support folder whose browser entry is unusable.
      const entry = variant.startsWith('browser-') ? browser : support, kind = variant.replace(/^browser-/, '');
      if (entry === browser) await fs.mkdir(support, { mode: 0o700 });
      if (kind === 'file') await fs.writeFile(entry, 'not a folder', { mode: 0o600 });
      else if (kind === 'link-to-old-folder') await fs.symlink(path.join(root, 'legacy-support'), entry);
      else { await fs.mkdir(entry, { mode: 0o700 }); await fs.chmod(entry, 0o775); }
      const before = { legacy: await fixture.digest(), support: await entryState(support), browser: await entryState(browser) };
      const run = await launch(app, 'support-refusal', root, 120_000);
      if (run.code !== 0 || run.result?.refused !== 'support') throw new Error(`support-refusal: the unusable support folder was not refused (${variant}, exit ${run.code}).`);
      if (JSON.stringify(await fixture.digest()) !== JSON.stringify(before.legacy)) throw new Error(`support-refusal: the Archive Search folder changed (${variant}).`);
      if (JSON.stringify(await entryState(support)) !== JSON.stringify(before.support)) throw new Error(`support-refusal: the support entry changed (${variant}).`);
      if (JSON.stringify(await entryState(browser)) !== JSON.stringify(before.browser)) throw new Error(`support-refusal: the browser entry changed (${variant}).`);
      // Only the refusal's own private temporary Chromium profile may exist beside them
      // (Chromium writes its last shutdown state there after the app's exit handler).
      const leftovers = (await fs.readdir(root)).filter(name => !['legacy-support', 'originals', 'support'].includes(name));
      const profiles = leftovers.filter(name => /^mediawell-refused-[0-9A-Za-z]{6}$/.test(name));
      for (const name of profiles) {
        const stat = await fs.lstat(path.join(root, name));
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error(`support-refusal: the refusal profile is not private (${variant}).`);
      }
      if (leftovers.length !== profiles.length || profiles.length > 1) throw new Error(`support-refusal: files were left beside the refused folder (${variant}).`);
      results.push({ variant, exit: run.code, refused: run.result.refused, legacyUnchanged: true, supportUnchanged: true, onlyPrivateRefusalProfile: profiles.length <= 1 });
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
  // The activated runtime is recorded in the root: a new launch must start on it by itself.
  if (mode === 'runtime-setup') results.push(await expectRun(app, 'runtime-setup-restart', root));
  if (RUNTIME_MODES.includes(mode)) results.push({ harvested: harvest(root, { models }) });
  return results;
}

// A new private root in the project's .build folder with a short random name ('m' and two
// hex digits), created exclusively; never an existing folder. Resolved, because app-owned
// folders refuse a support path through a link. Refused if its socket would not fit.
async function smokeRoot() {
  const parent = path.join(ROOT, '.build');
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 64; attempt++) {
    const candidate = path.join(parent, 'm' + require('node:crypto').randomBytes(1).toString('hex'));
    try { await fs.mkdir(candidate, { mode: 0o700 }); } catch (error) { if (error.code === 'EEXIST') continue; throw error; }
    const root = await fs.realpath(candidate);
    const bytes = Buffer.byteLength(path.join(root, CONTENT_SOCKET));
    if (bytes > SOCKET_BYTES) { await fs.rmdir(root); throw new Error(`The project path is too long for the app's content socket (${bytes} > ${SOCKET_BYTES} bytes).`); }
    return { root, socketBytes: bytes, owned: await identity(root) };
  }
  throw new Error('No free smoke root name in .build.');
}

// The folder at a path as this run knows it: device and inode (as strings), not following a link.
async function identity(root) {
  const stat = await fs.lstat(root, { bigint: true });
  return { path: root, dev: String(stat.dev), ino: String(stat.ino) };
}

/**
 * The end of every run, and of a later --recover. `owned` is the private root this run
 * created ({ path, dev, ino }); `unreleased` resolves to the data roots whose engine leases
 * are still held (it may reject: an unreadable probe counts as held). The root is removed
 * only when every lease is proven released and the path is still that same real folder.
 * Otherwise nothing is deleted and no process is signalled: the run fails, the original
 * error is kept, and the receipt names the retained root for a later --recover once the
 * supervisor or worker has stopped. Never throws, so the receipt and exit code follow.
 */
async function finishRoot(owned, outcome, unreleased) {
  let held, probeError;
  try { held = await unreleased(); } catch (error) { held = ['unreadable']; probeError = error.message; }
  outcome.leasesReleasedBeforeRemoval = !held.length;
  let problem = held.length ? `An engine lease stayed held (${held.join(', ')}${probeError ? `: ${probeError}` : ''}).` : null;
  const stat = await fs.lstat(owned.path, { bigint: true }).catch(error => (error.code === 'ENOENT' ? null : error));
  if (stat instanceof Error) problem ??= `The private root could not be inspected (${stat.code || stat.message}).`;
  else if (stat && !(stat.isDirectory() && String(stat.dev) === owned.dev && String(stat.ino) === owned.ino && stat.uid === BigInt(process.getuid()))) problem ??= 'The private root is no longer the folder this run created.';
  else if (stat && !problem) {
    // Temporary profiles, support, sockets and synthetic folders go together.
    try { await fs.rm(owned.path, { recursive: true, force: true }); } catch (error) { problem = `The private root could not be removed (${error.code || error.message}).`; }
  }
  outcome.rootRemoved = !await fs.lstat(owned.path).then(() => true, error => error.code !== 'ENOENT');
  if (!outcome.rootRemoved) {
    outcome.ok = false;
    outcome.retainedRoot = { ...owned, unreleased: held, ...(probeError ? { probeError } : {}) };
    outcome.cleanupError = `${problem} The private root was kept for a later --recover: ${owned.path}`;
    outcome.error = outcome.error ? `${outcome.error} ${outcome.cleanupError}` : outcome.cleanupError;
  } else if (problem) {
    // Removed meanwhile by something else after a failed check: report, do not claim the proof.
    outcome.ok = false;
    outcome.cleanupError = problem;
    outcome.error = outcome.error ? `${outcome.error} ${problem}` : problem;
  }
  return outcome;
}

// The root a failed run's receipt kept: only a direct `m` + two hex digits child of the
// project's .build folder, with its recorded identity (finishRoot checks it again).
function retainedRoot(receipt, parent = path.join(ROOT, '.build')) {
  const kept = receipt?.retainedRoot;
  if (!kept || typeof kept.path !== 'string' || typeof kept.dev !== 'string' || typeof kept.ino !== 'string') throw new Error('The receipt names no retained private root.');
  if (path.dirname(kept.path) !== parent || !/^m[0-9a-f]{2}$/.test(path.basename(kept.path))) throw new Error('The retained root is not a smoke root in this project\'s .build folder.');
  return { path: kept.path, dev: kept.dev, ino: kept.ino };
}

async function writeReceipt(outcome, name) {
  await fs.mkdir(LOGS, { recursive: true });
  const log = path.join(LOGS, `smoke-${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  await fs.writeFile(log, JSON.stringify(outcome, null, 2) + '\n');
  process.stdout.write(`${JSON.stringify({ ok: outcome.ok, mode: outcome.mode, log: path.relative(ROOT, log), error: outcome.error })}\n`);
  if (!outcome.ok) process.exitCode = 1;
}

// A later check of a retained root: removed only once its leases are proven released.
async function recover(args) {
  const receipt = args[args.indexOf('--recover') + 1];
  if (!receipt || !path.isAbsolute(receipt)) throw new Error('--recover requires the absolute path to a failed run\'s receipt.');
  const app = target(args), owned = retainedRoot(JSON.parse(await fs.readFile(receipt, 'utf8')), await fs.realpath(path.join(ROOT, '.build')));
  const outcome = await finishRoot(owned, { ok: true, mode: 'recover', packaged: app.packaged, receipt: path.relative(ROOT, receipt) }, () => leasesFree(app, owned.path));
  await writeReceipt(outcome, `recover-${app.packaged ? 'packaged' : 'dev'}`);
}

// Running a packaged check must not invalidate the signed bundle under test.
async function withBundleSeal(app, work) {
  if (!app.packaged) return work();
  const bundle = path.dirname(path.dirname(app.resources));
  const verify = () => execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], { timeout: 60_000, stdio: 'pipe' });
  verify();
  try { return await work(); }
  finally { verify(); }
}

async function smoke() {
  const args = process.argv.slice(2);
  if (args.includes('--recover')) return recover(args);
  const mode = args.find(arg => MODES.includes(arg)) || 'bootstrap';
  const app = target(args);
  const { root, socketBytes, owned } = await smokeRoot();
  let outcome;
  try {
    outcome = { ok: true, mode, packaged: app.packaged, socketBytes, results: await withBundleSeal(app, () => sequence(app, mode, root)), ...(app.packaged ? { bundleSeal: { before: true, after: true } } : {}) };
  } catch (error) {
    outcome = { ok: false, mode, packaged: app.packaged, socketBytes, error: error.message };
  } finally {
    // Verified model downloads are kept even when a later check failed (checked by
    // prepare_model_cache.py); optional package wheels stay in the disposable root.
    try { if (fss.existsSync(path.join(root, 'support/runtime'))) outcome.harvested = harvest(root, { models: mode === 'models' }); } catch {}
    // Also after a failure or timeout: the root goes only once no escaped job supervisor or
    // worker holds an engine lease in it (the bounded wait covers its cleanup); else kept.
    await finishRoot(owned, outcome, () => leasesFree(app, root));
  }
  await writeReceipt(outcome, `${mode}-${app.packaged ? 'packaged' : 'dev'}`);
}

if (require.main === module) smoke().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });

module.exports = { finishRoot, leasesFree, retainedRoot, identity, offline, NETWORK_MODES, MODES, RUNTIME_MODES };
