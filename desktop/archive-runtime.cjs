'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createHash, randomBytes } = require('node:crypto');
const { leasesReleased, LEASE_RELEASE_MS } = require('./mediawell-lease.cjs');
const { libraryData } = require('./mediawell-support.cjs');
const { RuntimeEnvironments, reference } = require('./mediawell-runtime-environments.cjs');

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
// Longest engine start and the grace before its process group is killed.
const ENGINE_START_MS = 90_000, ENGINE_STOP_MS = 10_000;
// After SIGKILL, how long an owned process group may take to be proven gone.
const GROUP_SETTLE_MS = 3000;
const MAX_HELD = 64;
const STOP_FAILED = ['MultiWell could not confirm that its archive engine stopped.',
  'Nothing was switched or removed. Quit MultiWell; if it reports this again, restart this Mac before opening MultiWell.'];

// A stop that could not prove the owned process group gone. Tracking is kept.
class EngineStopFailed extends Error {
  constructor() { super(STOP_FAILED[0]); this.code = 'ENGINE_STOP_FAILED'; }
}

// Members of one process group in `ps -A -o pid=,pgid=,stat=` output (pid, group and
// state letters only; no names or arguments of any process are read).
function groupMembers(text, pgid) {
  const members = [];
  for (const line of String(text).split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (match && Number(match[2]) === pgid) members.push({ pid: Number(match[1]), stat: match[3] });
  }
  return members;
}

// Bounded process listing; null when it cannot be read (the caller fails closed).
function listProcesses() {
  return new Promise(resolve => {
    execFile('/bin/ps', ['-A', '-o', 'pid=,pgid=,stat='], { timeout: 5000, maxBuffer: 8 * 1024 * 1024, env: { PATH: '/usr/bin:/bin', LANG: 'C' } },
      (error, stdout) => resolve(error ? null : stdout));
  });
}

const reaped = child => child.exitCode !== null || child.signalCode !== null;

// Admission of renderer requests to the active engine (session webRequest hooks).
// A project switch closes the gate: new requests wait instead of failing, original-
// recording playback continues, and admitted requests are counted until they finish.
// Every switch starts a new epoch, so a document loaded for one project can never
// reach the next engine, even if a port or catalogue ID repeats.
class EngineGate {
  constructor(runtime) {
    this.runtime = runtime;
    this.closed = false;
    this.held = [];
    this.inFlight = new Map();
    this.documents = new Map();
    this.waiters = new Set();
  }

  admit(details, callback) {
    const epoch = this.runtime.epoch;
    if (details.resourceType === 'mainFrame') this.documents.set(details.webContentsId, epoch);
    else if (this.documents.get(details.webContentsId) !== epoch) { callback({ cancel: true }); return; }
    let playback = false;
    try { playback = details.resourceType === 'media' && details.method === 'GET' && /^\/api\/media\/[A-Za-z0-9_-]{1,128}$/.test(new URL(details.url).pathname); } catch {}
    if (this.closed && !playback) {
      if (this.held.length >= MAX_HELD) callback({ cancel: true });
      else this.held.push({ details, callback, epoch });
      return;
    }
    this.pass(details, callback, epoch, playback);
  }

  pass(details, callback, epoch, playback = false) {
    if (!playback) this.inFlight.set(details.id, epoch);
    callback({ cancel: false });
  }

  finished(details) {
    if (!this.inFlight.delete(details.id)) return;
    for (const waiter of this.waiters) waiter();
  }

  busy() {
    for (const epoch of this.inFlight.values()) if (epoch === this.runtime.epoch) return true;
    return false;
  }

  close() { this.closed = true; }

  // Requests held for the current engine continue; anything older is refused.
  open() {
    this.closed = false;
    for (const { details, callback, epoch } of this.held.splice(0)) {
      if (epoch === this.runtime.epoch) this.pass(details, callback, epoch);
      else callback({ cancel: true });
    }
  }

  cancelHeld() { for (const { callback } of this.held.splice(0)) callback({ cancel: true }); }

  // Resolves true once no admitted request of the current engine is running.
  async drain(ms) {
    if (!this.busy()) return true;
    let waiter, timer;
    try {
      return await new Promise(resolve => {
        waiter = () => { if (!this.busy()) resolve(true); };
        this.waiters.add(waiter);
        timer = setTimeout(() => resolve(!this.busy()), ms);
      });
    } finally { this.waiters.delete(waiter); clearTimeout(timer); }
  }
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function exists(filename) {
  try { await fs.access(filename); return true; } catch { return false; }
}

// Browse grants: the only engine routes that need the per-engine control capability.
const BROWSE_CONTROL = ['grant', 'revoke', 'cancel', 'vault-record', 'workspace-recover', 'index-open', 'index-close', 'task', 'task-revoke', 'find', 'model-offers', 'model-key-check', 'kept-copy'];
const browseControlPath = route => { try { return /\/api\/+browse-control(?:\/|$)/i.test(decodeURIComponent(route)); } catch { return true; } };

class ArchiveRuntime extends EventEmitter {
  // Per-engine browse control capability: generated with each engine start, passed only in
  // that engine's environment and sent only by browseControl(). Never a property, state
  // field, log line or renderer header.
  #browseControl = null;

  constructor({ resources, support, version, spawnProcess = spawn, fetchURL = fetch, settingsBroker = null, processList = listProcesses, settleMs = GROUP_SETTLE_MS, leaseMs = LEASE_RELEASE_MS }) {
    super();
    this.resources = path.resolve(resources);
    this.support = path.resolve(support);
    this.version = version;
    this.spawnProcess = spawnProcess;
    this.fetchURL = fetchURL;
    this.settingsBroker = settingsBroker;
    this.processList = processList;
    this.settleMs = settleMs;
    this.leaseMs = leaseMs;
    // The engine's leases are probed with the bundled base interpreter and engine source
    // (known before initialise(), so Get started recovery can use them at startup).
    this.leaseTools = { python: path.join(this.resources, 'runtime/python/bin/python3'), engine: path.join(this.resources, 'engine') };
    // The package environment the engine starts with (mediawell-runtime-environments.cjs):
    // the bundled basic engine, an activated staged environment or an earlier full one.
    // Null only for resources without a bundled basic engine (the earlier full-install path).
    this.environments = new RuntimeEnvironments({ resources: this.resources, support: this.support, onProgress: ({ checked, total }) => {
      if (!this.closed && this.state?.status === 'checking') this.update('checking', 'files',
        `Checking installed engine files (${checked.toLocaleString('en-GB')} of ${total.toLocaleString('en-GB')}).`, null, total ? checked / total : null);
    } });
    this.selection = null;
    this.spec = null;
    this.recovering = false;
    // Owned process groups, kept until each is proven gone (also after its leader exits).
    this.children = new Set();
    // Data roots whose engine leases were not proven released after their engine stopped
    // (a job supervisor or worker outside the engine's group may still write them).
    this.unreleased = new Set();
    this.token = randomBytes(32).toString('hex');
    this.origin = null;
    this.engine = null;
    this.closed = false;
    this.operation = null;
    // The one active app-owned data root: the actual library, or the teaching
    // example (whose imports are limited to its own seed folder).
    this.project = { data: libraryData(this.support), importRoot: null };
    // Renderer request admission; the epoch changes with each project switch.
    this.epoch = 0;
    this.gate = new EngineGate(this);
    this.state = { status: 'checking', phase: 'checking', progress: null, message: 'Opening the library engine.', error: null, version };
  }

  status() { return { ...this.state }; }

  update(status, phase, message, error = null, progress = null) {
    this.state = { status, phase, message, error, progress, version: this.version };
    this.emit('state', this.status());
  }

  async initialise() {
    if (this.closed) return this.status();
    this.update('checking', 'resources', 'Checking the included engine and media tools.');
    // MLX publishes macOS 14/15/26 alternatives; uv chooses the host-compatible wheel.
    if (process.platform !== 'darwin' || process.arch !== 'arm64' || Number(os.release().split('.')[0]) < 23) {
      this.update('error', 'unsupported', 'This runtime requires Apple Silicon and macOS 14 or later.', 'Update macOS before preparing MultiWell. No packages were downloaded.');
      return this.status();
    }
    try {
      const runtime = path.join(this.resources, 'runtime');
      this.python = path.join(runtime, 'python/bin/python3');
      this.uv = path.join(runtime, 'bin/uv');
      this.ffmpeg = path.join(runtime, 'bin/ffmpeg');
      this.ffprobe = path.join(runtime, 'bin/ffprobe');
      this.engineRoot = path.join(this.resources, 'engine');
      this.requirements = path.join(this.engineRoot, 'requirements-desktop.txt');
      for (const file of [this.python, this.uv, this.ffmpeg, this.ffprobe]) await fs.access(file, fs.constants.X_OK);
      await fs.access(path.join(this.engineRoot, 'rag_worker/api.py'));
      await fs.access(path.join(this.engineRoot, 'web/dist/index.html'));
      const lock = await fs.readFile(this.requirements);
      if (!lock.toString().includes('--hash=sha256:')) throw new Error('Unhashed lock');
      const realResources = await fs.realpath(this.resources);
      const runtimeManifest = await fs.readFile(path.join(runtime, 'manifest-runtime.json')).catch(() => Buffer.alloc(0));
      const digest = createHash('sha256').update(lock).update(runtimeManifest).update(realResources).digest('hex').slice(0, 16);
      this.identity = { version: this.version, resources: realResources, digest };
      this.environment = path.join(this.support, 'runtime', `${this.version}-${digest}`);
      this.venvPython = path.join(this.environment, 'bin/python3');
      this.marker = path.join(this.environment, 'archive-runtime-ready.json');
      for (const dir of ['data', 'models', 'runtime', 'cache']) await fs.mkdir(path.join(this.support, dir), { recursive: true, mode: 0o700 });
      // The bundled basic engine, an activated staged environment or a compatible earlier
      // full environment starts without any download. Nothing is installed here.
      if (this.closed) return this.status();
      this.update('checking', 'files', 'Checking installed engine files. Existing packages and models are kept.');
      const { selection } = await this.environments.select({ requirements: lock, runtimeManifest });
      if (this.closed) return this.status();
      this.selection = selection;
      this.spec = null;
      if (selection) {
        this.update('installed', 'installed', 'The archive engine is ready to start.');
        return this.status();
      }
      let marker;
      try { marker = JSON.parse(await fs.readFile(this.marker, 'utf8')); } catch { /* First run or interrupted install. */ }
      if (JSON.stringify(marker) === JSON.stringify(this.identity) && await exists(this.venvPython)) {
        this.update('installed', 'installed', 'The runtime is installed.');
      } else {
        this.update('needs-install', 'setup', 'Download the verified runtime packages to prepare this Mac.');
      }
    } catch {
      if (!this.closed) this.update('error', 'resources', 'The bundled runtime is incomplete.', 'Re-download MultiWell and try again.');
    }
    return this.status();
  }

  environmentVariables() {
    // Do not inherit developer Python paths, proxy credentials or model tokens.
    const result = {
      HOME: process.env.HOME || this.support,
      TMPDIR: process.env.TMPDIR || '/tmp',
      LANG: 'en_GB.UTF-8',
      PATH: [path.join(this.resources, 'runtime/bin'), ...(this.spec ? this.spec.pathEntries : [path.join(this.environment, 'bin')]), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
      PYTHONNOUSERSITE: '1', PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1',
      UV_PYTHON_DOWNLOADS: 'never', UV_NO_CONFIG: '1', UV_NO_PROGRESS: '1', UV_LINK_MODE: 'copy',
      UV_CACHE_DIR: path.join(this.support, 'cache/uv'),
      HF_HOME: path.join(this.support, 'models'), HF_HUB_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1',
      SESSION_SEARCH_DESKTOP: '1', SESSION_SEARCH_DATA: this.project.data,
      SESSION_SEARCH_VAULT_INDEXES: path.join(this.support, 'vaults', 'indexes'),
      ...(this.project.importRoot ? { SESSION_SEARCH_IMPORT_ROOT: this.project.importRoot } : {}),
      SESSION_SEARCH_VERSION: this.version,
      SESSION_SEARCH_FFMPEG: this.ffmpeg, SESSION_SEARCH_FFPROBE: this.ffprobe,
    };
    return result;
  }

  launch(executable, args, extraEnv = {}) {
    if (this.closed) throw new Error('MultiWell is closing.');
    const child = this.spawnProcess(executable, args, {
      cwd: this.engineRoot, env: { ...this.environmentVariables(), ...extraEnv },
      shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    this.children.add(child);
    if (child.pid) this.emit('spawned', child.pid);
    // Raw engine/pip output can contain private paths or credentials; never log it.
    child.stdout?.resume();
    child.stderr?.resume();
    child.once('error', () => { if (!child.pid) this.children.delete(child); });
    child.once('exit', () => {
      // Descendants can outlive the leader. The group cannot have been reused yet: it
      // exists while any member does, and its leader was reaped only now.
      this.signalGroup(child, 'SIGKILL');
      void this.settle(child).catch(() => {});
    });
    return child;
  }

  async run(executable, args) {
    const child = this.launch(executable, args);
    await new Promise((resolve, reject) => {
      child.once('error', () => reject(new Error('A bundled runtime tool could not start.')));
      child.once('exit', code => code === 0 && !this.closed ? resolve() : reject(new Error('Runtime setup did not finish. Check your connection and available disk space, then retry.')));
    });
  }

  prepare() {
    if (this.operation) return this.operation;
    this.operation = this.installAndStart().finally(() => { this.operation = null; });
    return this.operation;
  }

  async installAndStart() {
    if (this.closed) return;
    if (!this.identity) await this.initialise();
    if (!this.identity || this.state.phase === 'resources') return;
    try {
      if (this.state.status !== 'installed' && this.state.status !== 'ready') {
        this.update('installing', 'environment', 'Creating a private Python environment.', null, 0.1);
        await fs.rm(this.environment, { recursive: true, force: true });
        await this.run(this.python, ['-m', 'venv', '--without-pip', this.environment]);
        this.update('installing', 'packages', 'Downloading and installing verified runtime packages. This may take several minutes.');
        await this.run(this.uv, ['pip', 'install', '--python', this.venvPython, '--require-hashes', '--only-binary', ':all:', '--index-url', 'https://pypi.org/simple', '--index-strategy', 'first-index', '-r', this.requirements]);
        this.update('installing', 'verification', 'Checking the installed runtime.', null, 0.95);
        await this.run(this.venvPython, ['-B', '-c', 'import uvicorn, fastapi, numpy, torch, mlx.core, parakeet_mlx, sentence_transformers, mlx_vlm']);
        await fs.writeFile(this.marker, JSON.stringify(this.identity), { mode: 0o600 });
        this.selection = null;
        this.spec = null;
        this.update('installed', 'installed', 'The runtime is installed.');
      }
      if (!this.closed) await this.start();
    } catch (error) {
      if (error?.code === 'ENGINE_STOP_FAILED') return;
      if (!this.closed && this.state.phase === 'verification') this.update('error', 'verification', 'Installed runtime packages could not load.', 'Check that macOS is up to date, then choose Retry to rebuild the runtime.');
      else if (!this.closed) this.update('error', 'installation', 'Runtime setup could not finish.', 'Check your internet connection and free disk space, then choose Retry.');
    }
  }

  async start() {
    if (this.closed || this.state.status === 'ready') return;
    await this.stopEngine();
    if (this.closed) return;
    this.update('starting', 'engine', 'Opening the library engine. Waiting for its private connection.');
    const selection = this.selection;
    // Without a selection (the earlier full-install path) the engine runs in its virtualenv.
    let spec;
    try { spec = selection ? await this.environments.launchSpec(selection) : { executable: this.venvPython, prefix: ['-B'], env: {}, pathEntries: [path.join(this.environment, 'bin')] }; }
    catch { if (!this.closed) this.update('error', 'engine', 'The archive engine could not start.', 'Choose Retry. Your recordings and index are preserved.'); return; }
    if (this.closed) return;
    this.spec = spec;
    const port = await freePort();
    if (this.closed) return;
    this.origin = `http://127.0.0.1:${port}`;
    this.token = randomBytes(32).toString('hex');
    const browseControl = randomBytes(32).toString('hex');
    this.#browseControl = browseControl;
    const child = this.launch(spec.executable, [...spec.prefix, '-m', 'uvicorn', 'rag_worker.api:app', '--host', '127.0.0.1', '--port', String(port), '--no-access-log', '--log-level', 'error'], {
      ...spec.env, SESSION_SEARCH_PORT: String(port), SESSION_SEARCH_TOKEN: this.token, SESSION_SEARCH_BROWSE_CONTROL: browseControl,
      ...(this.settingsBroker ? { SESSION_SEARCH_SETTINGS_ORIGIN: this.settingsBroker.origin, SESSION_SEARCH_SETTINGS_TOKEN: this.settingsBroker.token } : {}),
    });
    this.engine = child;
    let failed = false;
    const crash = () => {
      failed = true;
      if (this.engine !== child) return;
      this.engine = null;
      this.origin = null;
      this.#browseControl = null;
      if (!this.closed) this.update('error', 'engine', 'The archive engine stopped.', 'Choose Retry to restart it. Your recordings and index are preserved.');
    };
    child.once('error', crash);
    child.once('exit', crash);
    const deadline = Date.now() + ENGINE_START_MS;
    while (!this.closed && !failed && Date.now() < deadline) {
      try {
        const response = await this.request('/api/desktop/state', { timeout: 2500 });
        const state = await response.json();
        if (!this.closed && this.engine === child && response.ok && state.version === this.version) {
          this.update('ready', 'ready', 'Your archive is ready.', null, 1);
          return;
        }
      } catch { /* A listening port is not readiness. Wait for the authenticated API. */ }
      await delay(200);
    }
    // An engine that cannot be proven stopped throws here: nothing else starts on top of it.
    await this.stopEngine();
    if (!this.closed && selection && await this.recoverFromFailedStart(selection)) return;
    if (!this.closed) this.update('error', 'engine', 'The archive engine could not start.', 'Choose Retry. If this continues, prepare the runtime again.');
  }

  // A prepared or earlier environment that failed to start (after its engine was proven
  // stopped) is replaced, once, by the recorded working one or the bundled basic engine.
  // The failed environment is kept on disk and named in the activation record.
  async recoverFromFailedStart(failed) {
    if (this.recovering || failed.kind === 'bundled-base') return false;
    let fallback;
    try { fallback = await this.environments.afterFailedStart(failed); } catch { return false; }
    if (!fallback || this.closed) return false;
    this.recovering = true;
    try {
      this.selection = fallback;
      this.update('installed', 'installed', 'The prepared runtime did not start. Starting the previous one.');
      await this.start();
    } finally { this.recovering = false; }
    return this.state.status === 'ready';
  }

  // Current package environment, without paths.
  environmentState() {
    const selection = this.selection;
    return selection ? { kind: selection.kind, groups: [...selection.groups], identity: selection.identity, ...(selection.kind === 'staged' ? { environment: selection.id } : {}) } : { kind: this.identity ? 'installer' : 'unknown', groups: [], identity: null };
  }

  // Switches the engine to a verified environment at a boundary the caller has made idle
  // (mediawell-runtime-setup.cjs): the engine is proven stopped first (otherwise nothing
  // switched), requests held for it are refused, and the target starts on the same data
  // root. A target that fails to start falls back through recoverFromFailedStart().
  activateEnvironment(target, { beforeSwitch = async () => {} } = {}) {
    if (this.operation) return Promise.reject(new Error('The engine is busy.'));
    if (this.closed || !['ready', 'installed', 'error'].includes(this.state.status) || this.state.phase === 'resources' || this.state.phase === 'engine-stop') return Promise.reject(new Error('The engine is not prepared.'));
    this.operation = (async () => {
      await beforeSwitch();
      await this.stopEngine();
      this.epoch++;
      this.gate.cancelHeld();
      this.selection = target;
      this.spec = null;
      this.update('installed', 'installed', 'Switching MultiWell to the prepared runtime.');
      await this.start();
      return { running: reference(this.selection), ready: this.state.status === 'ready' };
    })().finally(() => { this.operation = null; });
    return this.operation;
  }

  async request(route, { timeout = 30_000, method = 'GET', body } = {}) {
    if (!this.origin || !/^\/api\//.test(route)) throw new Error('The archive engine is unavailable.');
    // Folder grants go only through browseControl(), never through a general route.
    if (browseControlPath(route)) throw new Error('This engine route is not available here.');
    return this.fetchURL(`${this.origin}${route}`, {
      method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: { Authorization: `Bearer ${this.token}`, Origin: this.origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
  }

  // Whether an engine this runtime owns may still be running and so hold folder grants. Status
  // is not proof: a stop that was not proven leaves 'error' with its process group tracked, and
  // a window that could not recover reports 'error' over a healthy engine.
  engineRunning() { return Boolean(this.engine) || this.children.size > 0; }

  // The enumerated main-process browse control request (mediawell-browse.mjs): admit, revoke or
  // cancel a native folder grant on the current engine. No caller-chosen route or header.
  async browseControl(operation, body, { signal } = {}) {
    if (!BROWSE_CONTROL.includes(operation)) throw new TypeError('Unknown folder access operation.');
    const capability = this.#browseControl;
    if (!this.origin || !capability) throw new Error('Folder browsing is unavailable until the archive engine is ready.');
    let route = operation;
    if (operation === 'workspace-recover') {
      const { workspaceId, ...request } = body;
      if (typeof workspaceId !== 'string' || !/^[0-9a-f]{32}$/.test(workspaceId)) throw new TypeError('Invalid workspace identifier.');
      route = `workspaces/${workspaceId}/recover`;
      body = request;
    }
    return this.fetchURL(`${this.origin}/api/browse-control/${route}`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${this.token}`, Origin: this.origin, 'Content-Type': 'application/json', 'X-MediaWell-Browse-Control': capability },
      redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    });
  }

  useProject(project) {
    if (this.engine || this.children.size || this.unreleased.size || this.operation || this.state.status === 'starting') throw new Error('Stop the engine before choosing its data.');
    this.project = checkedProject(project);
  }

  // Stops the current engine (and its owned process group) before the next one
  // starts, so exactly one controller lease exists. Resolves once the new engine
  // is ready or has reported its error.
  switchProject(project) {
    let next;
    try { next = checkedProject(project); } catch (error) { return Promise.reject(error); }
    if (this.operation) return Promise.reject(new Error('The engine is busy.'));
    if (this.closed || !['ready', 'installed', 'error'].includes(this.state.status) || !this.identity || this.state.phase === 'resources') return Promise.reject(new Error('The engine is not prepared.'));
    this.operation = (async () => {
      await this.stopEngine();
      // Requests held for the stopped engine never reach the next one.
      this.epoch++;
      this.gate.cancelHeld();
      this.project = next;
      this.update('installed', 'installed', 'Switching MultiWell data.');
      await this.start();
    })().finally(() => { this.operation = null; });
    return this.operation;
  }

  retry() {
    if (this.operation) return this.operation;
    this.operation = (async () => {
      await this.initialise();
      try {
        if (this.state.status === 'installed') await this.start();
        else await this.installAndStart();
      } catch (error) {
        // An engine that cannot be proven stopped has already reported its recovery
        // (state error/engine-stop, tracking kept): the retry ends there, as Prepare does.
        if (error?.code !== 'ENGINE_STOP_FAILED') throw error;
      }
    })().finally(() => { this.operation = null; });
    return this.operation;
  }

  // Signals the owned process group. ESRCH: the group is gone. EPERM: macOS refuses the
  // group signal (seen after a real model run once only exited members remain). Neither
  // is taken as proof of anything; groupGone() decides. Returns whether it was sent.
  signalGroup(child, signal) {
    if (!child.pid) return false;
    try { process.kill(-child.pid, signal); return true; } catch { return false; }
  }

  // Positive proof only: the group no longer exists (ESRCH), or every member left is a
  // zombie (exited, awaiting its parent). A refused probe is resolved by the listing; an
  // unreadable listing or any live member means the group may still run.
  async groupGone(pgid) {
    try { process.kill(-pgid, 0); } catch (error) {
      if (error.code === 'ESRCH') return true;
      if (error.code !== 'EPERM') return false;
    }
    const text = await this.processList();
    if (typeof text !== 'string') return false;
    return groupMembers(text, pgid).every(member => member.stat.startsWith('Z'));
  }

  // Waits up to settleMs for the group to be gone; only then is it no longer tracked.
  async settle(child) {
    if (!child.pid) { this.children.delete(child); return true; }
    const deadline = Date.now() + this.settleMs;
    for (;;) {
      if (await this.groupGone(child.pid)) { this.children.delete(child); return true; }
      if (Date.now() >= deadline) return false;
      await delay(100);
    }
  }

  async terminate(child, grace = 2000) {
    // Signals reach the group only while its leader is still our unreaped child (its id
    // cannot be reused), or right after it exits here. A leader that exited earlier was
    // signalled at its exit; its group is only checked, never signalled again.
    if (child.pid && !reaped(child)) {
      this.signalGroup(child, 'SIGTERM');
      await Promise.race([
        new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); }),
        delay(grace),
      ]);
      this.signalGroup(child, 'SIGKILL');
    }
    if (!await this.settle(child)) throw new EngineStopFailed();
  }

  // Whether no engine lease on `data` is held, waiting up to `waitMs` for a job supervisor
  // that lost its engine to stop its worker group and release it (mediawell-lease.cjs).
  // Only meaningful once no engine of this runtime runs on that root.
  released(data, waitMs = this.leaseMs) {
    return leasesReleased(data, this.leaseTools, { waitMs });
  }

  // After the owned groups are proven gone: the active data root and any root not yet
  // proven released must have no lease held. A root still held stays recorded, so nothing
  // retargets, starts or deletes until a later stop proves it released.
  async leasesProvenReleased() {
    for (const data of new Set([...this.unreleased, this.project.data])) {
      if (await this.released(data)) this.unreleased.delete(data);
      else this.unreleased.add(data);
    }
    return this.unreleased.size === 0;
  }

  // Stops the engine and any owned group still tracked after its leader exited, then
  // proves the engine leases on its data released. A stop that cannot prove both keeps
  // tracking, so nothing switches, starts or deletes on top of it, and reports the recovery.
  async stopEngine() {
    const child = this.engine;
    this.engine = null;
    this.origin = null;
    this.#browseControl = null;
    const owned = new Set(this.children);
    if (child) owned.add(child);
    const results = await Promise.allSettled([...owned].map(item => this.terminate(item, item === child ? ENGINE_STOP_MS : 2000)));
    const stopped = !results.some(result => result.status === 'rejected');
    if (!stopped || !await this.leasesProvenReleased()) {
      if (child && !reaped(child)) this.engine = child;
      if (!this.closed) this.update('error', 'engine-stop', ...STOP_FAILED);
      throw new EngineStopFailed();
    }
  }

  // Rejects with EngineStopFailed when an owned group could not be proven gone, or an
  // engine lease on its data was still held after the bounded wait.
  async close() {
    this.closed = true;
    const engine = this.engine;
    this.engine = null;
    this.origin = null;
    this.#browseControl = null;
    const results = await Promise.allSettled([...this.children].map(child => this.terminate(child, child === engine ? ENGINE_STOP_MS : 2000)));
    if (results.some(result => result.status === 'rejected')) throw new EngineStopFailed();
    if (!await this.leasesProvenReleased()) throw new EngineStopFailed();
  }
}

// The renderer's runtime actions (IPC handlers in archive-main.cjs). Each starts work and
// returns at once; its outcome reaches the renderer as runtime state, so a rejection is
// settled here and can never become an unhandled rejection of the main process.
function runtimeActions(runtime) {
  const background = work => { void work().catch(() => {}); };
  return { prepare: () => background(() => runtime.prepare()), retry: () => background(() => runtime.retry()) };
}

function checkedProject(project) {
  if (!project || !path.isAbsolute(project.data) || project.data.includes('\0') ||
      (project.importRoot !== null && (!path.isAbsolute(project.importRoot) || project.importRoot.includes('\0')))) throw new TypeError('Invalid engine data root.');
  return { data: path.resolve(project.data), importRoot: project.importRoot === null ? null : path.resolve(project.importRoot) };
}

module.exports = { ArchiveRuntime, EngineGate, EngineStopFailed, runtimeActions, freePort, groupMembers, ENGINE_START_MS, ENGINE_STOP_MS, LEASE_RELEASE_MS };
