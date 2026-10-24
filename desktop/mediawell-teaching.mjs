// Get started lifecycle and the explicitly opened synthetic teaching example.
// One app-owned folder holds the lifecycle record and, while it exists, the
// example's own seed copies and engine data root. Visibility of the title-bar
// button is the shared Settings value getStartedVisible: there is no second
// Settings authority. Only content this module created and can verify is ever
// deleted; anything else makes removal refuse and keeps the example folder.
import fs from 'node:fs/promises';
import { constants, openSync, closeSync, fstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export const CHAPTERS = ['import', 'models', 'process', 'retrieve', 'research', 'commands'];
const FORMAT = 'mediawell-teaching/1';
const OWNED = 'mediawell-teaching-owned/1';
const SEED = 'mediawell-teaching-example/1';
const SEED_NAME = /^synthetic-[a-z0-9-]{1,80}\.(?:m4a|mp4|png)$/;
const MAX_SEED_BYTES = 16 * 1024 * 1024;
const MAX_TREE_ENTRIES = 200_000;
const MAX_EVENTS = 20;
const ROOT_NAME = /^(?:example|\.removing-[a-f0-9]{32})$/;
const ID = /^[a-f0-9]{32}$/;

// Fixed, path-free text: it reaches the renderer, CLI and logs.
export class TeachingRefused extends Error {}
const refuse = message => { throw new TeachingRefused(message); };
export const MESSAGES = {
  busy: 'MediaWell is switching between your library and the teaching example. Try again when it finishes.',
  engine: 'Prepare and start the MediaWell engine before opening the teaching example.',
  nativeWork: 'Finish the open file dialog, save or content command first, then try again.',
  unchecked: 'MediaWell could not check its current work. Wait a moment, then try again.',
  job: 'Pause or finish the current import or processing job first. Your work is kept for when you return.',
  download: 'Wait for the model download to finish, or cancel it, before switching.',
  research: 'Cancel or wait for the running research operation before switching.',
  absent: 'There is no teaching example to remove.',
  seed: 'The bundled teaching example is incomplete. Reinstall MediaWell to restore it.',
  start: 'The teaching example could not start. Your library is open again.',
  unsafeRemove: 'MediaWell kept the teaching example folder because it contains files MediaWell did not create or that were changed. Your library is open; nothing was deleted.',
  partialRemove: 'MediaWell could not finish removing the teaching example. Your library is open; choose Remove example to retry.',
  reopen: 'Remove the teaching example and open it again.',
  folder: 'The Get started records folder is not a private real folder. Remove it to let MediaWell recreate it.',
  settings: 'The Get started button setting could not be saved. Check Settings, then try again.',
};
export const NOTICES = {
  openInterrupted: 'Opening the teaching example was interrupted, so MediaWell opened your library.',
  reopenFailed: 'The teaching example could not be reopened safely, so MediaWell opened your library. Remove the example to clear it.',
  removeRetained: 'The teaching example could not be removed safely. Your library is open; the example folder was kept.',
  damaged: 'The Get started record was damaged and was set aside. Your library is open.',
};

export const teachingFolder = support => path.join(support, 'teaching');
const stateFile = support => path.join(teachingFolder(support), 'state.json');
const uid = () => process.getuid();

function readBounded(filename, max) {
  let fd;
  try {
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max || stat.uid !== uid() || stat.nlink !== 1) throw new Error('unsafe');
    return readFileSync(fd, 'utf8');
  } catch (error) { if (error.code === 'ENOENT') return null; throw new Error('unsafe'); }
  finally { if (fd !== undefined) closeSync(fd); }
}

function validState(value) {
  const keys = ['format', 'revision', 'example', 'project', 'tried', 'exampleId', 'rootName', 'root', 'pending', 'events'];
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k)) &&
    value.format === FORMAT && Number.isSafeInteger(value.revision) && value.revision >= 0 &&
    ['absent', 'open', 'removed'].includes(value.example) && ['library', 'example'].includes(value.project) &&
    Array.isArray(value.tried) && value.tried.length <= CHAPTERS.length && value.tried.every(c => CHAPTERS.includes(c)) &&
    (value.exampleId === null || ID.test(value.exampleId)) && (value.rootName === null || ROOT_NAME.test(value.rootName)) &&
    (value.root === null || value.root && typeof value.root.dev === 'string' && typeof value.root.ino === 'string') &&
    (value.pending === null || value.pending && ['open', 'remove'].includes(value.pending.action)) &&
    Array.isArray(value.events) && value.events.length <= MAX_EVENTS;
}
const blank = () => ({ format: FORMAT, revision: 0, example: 'absent', project: 'library', tried: [], exampleId: null, rootName: null, root: null, pending: null, events: [] });

// Synchronous read used by guards in this process and the separate Settings CLI:
// the engine data roots whose operation records decide whether inference may change.
export function teachingDataRoots(support) {
  const library = path.join(support, 'data');
  try {
    const value = JSON.parse(readBounded(stateFile(support), 64 * 1024) ?? 'null');
    if (!validState(value)) return [library];
    const example = value.rootName ? [path.join(teachingFolder(support), value.rootName, 'data')] : [];
    if (value.pending) return [library, ...example];
    return value.project === 'example' ? example : [library];
  } catch { return [library]; }
}

async function privateFolder(folder, create) {
  if (create) await fs.mkdir(folder, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
  const stat = await fs.lstat(folder);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid() || (stat.mode & 0o777) !== 0o700 ||
      await fs.realpath(folder) !== path.resolve(folder)) refuse(MESSAGES.folder);
  return stat;
}

async function writeExclusive(filename, data) {
  const file = await fs.open(filename, 'wx', 0o600);
  try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
}
async function syncFolder(folder) { const handle = await fs.open(folder, 'r'); try { await handle.sync(); } finally { await handle.close(); } }
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// The bundled seed: exact names, sizes and hashes from its manifest; nothing else is copied.
export async function readSeed(assets) {
  const raw = await fs.readFile(path.join(assets, 'manifest-teaching-example.json'), 'utf8').catch(() => refuse(MESSAGES.seed));
  let manifest;
  try { manifest = JSON.parse(raw); } catch { refuse(MESSAGES.seed); }
  if (manifest?.format !== SEED || !Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > 8) refuse(MESSAGES.seed);
  const names = new Set();
  for (const file of manifest.files) {
    if (!SEED_NAME.test(file?.name) || names.has(file.name) || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_SEED_BYTES || !/^[a-f0-9]{64}$/.test(file.sha256)) refuse(MESSAGES.seed);
    names.add(file.name);
  }
  return manifest.files.map(({ name, size, sha256: digest }) => ({ name, size, sha256: digest }));
}

// Everything under an example root must be ours before anything is removed.
async function verifyRoot(root, expected) {
  const stat = await fs.lstat(root, { bigint: true }).catch(() => null);
  if (!stat) return null;
  if (!stat.isDirectory() || stat.isSymbolicLink() || Number(stat.uid) !== uid() || await fs.realpath(root) !== path.resolve(root)) refuse(MESSAGES.unsafeRemove);
  if (expected.root && (String(stat.dev) !== expected.root.dev || String(stat.ino) !== expected.root.ino)) refuse(MESSAGES.unsafeRemove);
  let owned;
  try { owned = JSON.parse(readBounded(path.join(root, 'owned.json'), 64 * 1024) ?? 'null'); } catch { refuse(MESSAGES.unsafeRemove); }
  if (owned?.format !== OWNED || owned.id !== expected.id || !Array.isArray(owned.files) || owned.files.length > 8) refuse(MESSAGES.unsafeRemove);
  const seed = new Map(owned.files.map(file => [file.name, file]));
  const files = [path.join(root, 'owned.json')], dirs = [];
  let count = 0;
  const finder = name => name === '.DS_Store';
  const checkFile = async (filename, match) => {
    const item = await fs.lstat(filename);
    if (!item.isFile() || item.nlink !== 1 || item.uid !== uid()) refuse(MESSAGES.unsafeRemove);
    if (match) {
      if (item.size !== match.size) refuse(MESSAGES.unsafeRemove);
      const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { if (sha256(await handle.readFile()) !== match.sha256) refuse(MESSAGES.unsafeRemove); } finally { await handle.close(); }
    }
    files.push(filename);
  };
  const checkDir = async folder => {
    const item = await fs.lstat(folder);
    if (!item.isDirectory() || item.isSymbolicLink() || item.uid !== uid()) refuse(MESSAGES.unsafeRemove);
    return item;
  };
  for (const entry of await fs.readdir(root)) {
    const filename = path.join(root, entry);
    if (entry === 'owned.json') continue;
    if (finder(entry)) { await checkFile(filename); continue; }
    if (entry === 'inputs') {
      await checkDir(filename);
      for (const name of await fs.readdir(filename)) {
        if (++count > MAX_TREE_ENTRIES) refuse(MESSAGES.unsafeRemove);
        if (!finder(name) && !seed.has(name)) refuse(MESSAGES.unsafeRemove);
        await checkFile(path.join(filename, name), seed.get(name));
      }
      dirs.push(filename);
    } else if (entry === 'data') {
      // Engine-generated derivatives of the owned seed only: the example engine
      // refuses imports from anywhere else, so its catalogue never names user files.
      const walk = async (folder, depth) => {
        if (depth > 32) refuse(MESSAGES.unsafeRemove);
        await checkDir(folder);
        for (const name of await fs.readdir(folder)) {
          if (++count > MAX_TREE_ENTRIES) refuse(MESSAGES.unsafeRemove);
          const child = path.join(folder, name), item = await fs.lstat(child);
          if (item.isDirectory() && !item.isSymbolicLink()) await walk(child, depth + 1);
          else await checkFile(child);
        }
        dirs.push(folder);
      };
      await walk(filename, 0);
    } else refuse(MESSAGES.unsafeRemove);
  }
  return { stat, files, dirs };
}

// unlink/rmdir never follow links and rmdir refuses non-empty folders, so content
// appearing after verification is kept rather than deleted.
async function removeVerified(root, verified) {
  for (const filename of verified.files) await fs.unlink(filename).catch(e => { if (e.code !== 'ENOENT') throw e; });
  for (const folder of verified.dirs) await fs.rmdir(folder);
  await fs.rmdir(root);
}

export async function openTeaching({ support, assets, runtime, visibility, beforeSwitch = () => {}, now = () => new Date() }) {
  const folder = teachingFolder(support);
  let chain = Promise.resolve(), transition = false, activating = null, active = 0, notice = null, record;

  async function save(next) {
    await privateFolder(folder, true);
    const temporary = path.join(folder, `.state-${randomBytes(12).toString('hex')}.tmp`);
    try {
      await writeExclusive(temporary, JSON.stringify(next));
      await fs.rename(temporary, stateFile(support));
      await syncFolder(folder);
    } finally { await fs.rm(temporary, { force: true }); }
    record = next;
  }
  async function load() {
    await privateFolder(folder, true);
    let raw;
    try { raw = readBounded(stateFile(support), 64 * 1024); } catch { raw = '{'; }
    if (raw === null) return blank();
    try { const value = JSON.parse(raw); if (validState(value)) return value; } catch {}
    // Keep the damaged record for inspection; never overwrite it in place.
    await fs.rename(stateFile(support), path.join(folder, `state.damaged-${Date.now()}.json`)).catch(() => {});
    notice = NOTICES.damaged;
    const recovered = blank();
    try {
      const owned = JSON.parse(readBounded(path.join(folder, 'example', 'owned.json'), 64 * 1024) ?? 'null');
      if (owned?.format === OWNED && ID.test(owned.id)) Object.assign(recovered, { example: 'open', exampleId: owned.id, rootName: 'example' });
    } catch {}
    return recovered;
  }
  const rootOf = value => value.rootName ? path.join(folder, value.rootName) : null;
  const libraryProject = () => ({ data: path.join(support, 'data'), importRoot: null });
  const exampleProject = value => ({ data: path.join(rootOf(value), 'data'), importRoot: path.join(rootOf(value), 'inputs') });
  const projectFor = value => value.project === 'example' && value.rootName === 'example' ? exampleProject(value) : libraryProject();
  const gone = { exampleId: null, rootName: null, root: null };
  function commit(value, action, agent, fields) {
    const events = [...value.events, { at: now().toISOString(), action, by: agent ? 'agent' : 'app', ...(agent ? { agent } : {}) }].slice(-MAX_EVENTS);
    return save({ ...value, ...fields, revision: value.revision + 1, pending: null, events });
  }
  function publicState() {
    return { revision: record.revision, example: record.example, project: record.project, hidden: !visibility.get(),
      tried: CHAPTERS.filter(c => record.tried.includes(c)), ...(notice ? { notice } : {}) };
  }
  function serial(work) { const run = chain.then(work, work); chain = run.catch(() => {}); return run; }

  // Verified removal of the example root; quarantined first so a half-removed tree
  // is never reopened. Returns false when there was nothing to remove.
  async function removeRoot(value) {
    const root = rootOf(value);
    if (!root) return false;
    const verified = await verifyRoot(root, { id: value.exampleId, root: value.root });
    if (!verified) return false;
    let target = root;
    if (value.rootName === 'example') {
      target = path.join(folder, `.removing-${value.exampleId}`);
      await fs.rename(root, target);
      await save({ ...record, rootName: path.basename(target) });
    }
    const moved = item => target + item.slice(root.length);
    try { await removeVerified(target, { files: verified.files.map(moved), dirs: verified.dirs.map(moved) }); }
    catch { refuse(MESSAGES.partialRemove); }
    return true;
  }
  async function removeStaging(name) {
    const staging = path.join(folder, name);
    try { const verified = await verifyRoot(staging, { id: name.slice('.staging-'.length) }); if (verified) await removeVerified(staging, verified); }
    catch { /* Unknown staging content is kept. */ }
  }

  async function workProblem() {
    if (active > 0) return MESSAGES.nativeWork;
    if (runtime.operation) return MESSAGES.busy;
    if (runtime.state.status !== 'ready') return null;
    try {
      const { boundedJson } = await import('./mediawell-research.cjs');
      const state = await boundedJson(await runtime.request('/api/desktop/state', { timeout: 10_000 }));
      if (['importing', 'processing', 'pausing'].includes(state?.job?.state)) return MESSAGES.job;
      if (!Array.isArray(state?.models)) return MESSAGES.unchecked;
      if (state.models.some(model => model?.status === 'downloading')) return MESSAGES.download;
      const results = await boundedJson(await runtime.request('/api/research/results', { timeout: 10_000 }));
      if (!Array.isArray(results)) return MESSAGES.unchecked;
      if (results.some(item => ['queued', 'running'].includes(item?.state))) return MESSAGES.research;
    } catch { return MESSAGES.unchecked; }
    return null;
  }
  // Renderer engine requests stop at the gate while work is checked; the old engine
  // then stops, so no job can start between the check and the switch.
  async function quiesce() {
    runtime.suspended = true;
    const problem = await workProblem();
    if (problem) { runtime.suspended = false; refuse(problem); }
  }
  async function activate(project) {
    await beforeSwitch();
    try { await runtime.switchProject(project); } catch { return false; }
    return runtime.state.status === 'ready';
  }

  async function seedExample() {
    const seed = await readSeed(assets);
    if (await fs.lstat(path.join(folder, 'example')).catch(() => null)) refuse(MESSAGES.reopen);
    const id = randomBytes(16).toString('hex'), name = `.staging-${id}`, staging = path.join(folder, name);
    await save({ ...record, pending: { action: 'open', id } });
    try {
      await fs.mkdir(staging, { mode: 0o700 });
      // The ownership record comes first, so recovery can verify a partial copy.
      await writeExclusive(path.join(staging, 'owned.json'), JSON.stringify({ format: OWNED, id, created: now().toISOString(), files: seed }));
      for (const sub of ['inputs', 'data']) await fs.mkdir(path.join(staging, sub), { mode: 0o700 });
      for (const file of seed) {
        const source = path.join(assets, file.name);
        const stat = await fs.lstat(source).catch(() => null);
        if (!stat?.isFile() || stat.size !== file.size) refuse(MESSAGES.seed);
        const bytes = await fs.readFile(source);
        if (sha256(bytes) !== file.sha256) refuse(MESSAGES.seed);
        await writeExclusive(path.join(staging, 'inputs', file.name), bytes);
      }
      await syncFolder(path.join(staging, 'inputs'));
      await fs.rename(staging, path.join(folder, 'example'));
      await syncFolder(folder);
    } catch (error) {
      await removeStaging(name);
      await save({ ...record, pending: null });
      throw error instanceof TeachingRefused ? error : new TeachingRefused(MESSAGES.seed);
    }
    const stat = await fs.lstat(path.join(folder, 'example'), { bigint: true });
    await save({ ...record, exampleId: id, rootName: 'example', root: { dev: String(stat.dev), ino: String(stat.ino) } });
  }

  // The first catalogue entries use the existing import review and confirmation,
  // exactly as Add media does. Processing waits for the learner's explicit start.
  async function importSeed() {
    if (runtime.state.status !== 'ready') return;
    const { boundedJson } = await import('./mediawell-research.cjs');
    try {
      const recordings = await boundedJson(await runtime.request('/api/recordings', { timeout: 10_000 }));
      if (!Array.isArray(recordings) || recordings.length) return;
      const preview = await boundedJson(await runtime.request('/api/desktop/import/preview', { method: 'POST', body: { paths: [path.join(rootOf(record), 'inputs')] }, timeout: 60_000 }));
      await boundedJson(await runtime.request('/api/desktop/import', { method: 'POST', body: { confirmation_id: preview.confirmation_id }, timeout: 30_000 }));
      for (let i = 0; i < 600; i++) {
        const state = await boundedJson(await runtime.request('/api/desktop/state', { timeout: 10_000 }));
        if (!['importing', 'pausing'].includes(state?.job?.state)) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } catch { /* The example stays open; the engine's import report shows what happened. */ }
  }

  async function setVisible(next, agent) {
    if (visibility.get() === next) return;
    const result = await visibility.set(next, agent);
    if (!result?.ok) refuse(MESSAGES.settings);
  }

  async function openExample(value, agent) {
    await quiesce();
    const fresh = !value.rootName;
    if (fresh) await seedExample();
    else {
      if (!await verifyRoot(rootOf(value), { id: value.exampleId, root: value.root }).catch(() => null)) refuse(MESSAGES.reopen);
      await save({ ...record, pending: { action: 'open', id: value.exampleId } });
    }
    let settle;
    activating = new Promise(resolve => { settle = resolve; });
    try {
      if (!await activate(exampleProject(record))) {
        // Back to the actual library. A fresh, never-committed example is removed
        // again; a retained one, or anything unverifiable, is kept and reported.
        await activate(libraryProject());
        try {
          if (!fresh) throw new Error('retained');
          await removeRoot(record);
          await commit(record, 'open-failed', agent, { project: 'library', ...gone });
        } catch { await commit(record, 'open-failed', agent, { example: 'open', project: 'library' }); }
        refuse(MESSAGES.start);
      }
      notice = null;
      await commit(record, 'open', agent, { example: 'open', project: 'example' });
    } finally { settle(); activating = null; }
    await importSeed();
    await setVisible(true, agent).catch(() => {});
    return publicState();
  }

  async function removeExample(value, agent) {
    if (value.project === 'example') await quiesce();
    else if (active > 0) refuse(MESSAGES.nativeWork);
    await save({ ...value, pending: { action: 'remove', id: value.exampleId } });
    if (value.project === 'example') {
      let settle;
      activating = new Promise(resolve => { settle = resolve; });
      try {
        await save({ ...record, project: 'library' });
        // The actual library returns even if its engine then needs Retry.
        await activate(libraryProject());
      } finally { settle(); activating = null; }
    }
    try { await removeRoot(record); }
    catch (error) {
      notice = NOTICES.removeRetained;
      await commit(record, 'remove-refused', agent, { example: 'open', project: 'library' });
      throw error instanceof TeachingRefused ? error : new TeachingRefused(MESSAGES.partialRemove);
    }
    notice = null;
    await commit(record, 'remove', agent, { example: 'removed', project: 'library', ...gone });
    await setVisible(false, agent).catch(() => {});
    return publicState();
  }

  async function change(request, { agent = null } = {}) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('Invalid Get started request.');
    const keys = Object.keys(request);
    if (!['open', 'remove', 'hide', 'show', 'tried'].includes(request.action) ||
        keys.some(k => !['action', 'chapter'].includes(k)) || (request.action === 'tried') !== keys.includes('chapter') ||
        request.action === 'tried' && !CHAPTERS.includes(request.chapter)) throw new TypeError('Invalid Get started request.');
    if (agent !== null && (typeof agent !== 'string' || !agent || agent.length > 120 || /[\u0000-\u001f\u007f]/.test(agent))) throw new TypeError('Invalid agent name.');
    if (transition) refuse(MESSAGES.busy);
    return serial(async () => {
      const value = record;
      if (request.action === 'tried') {
        if (value.tried.includes(request.chapter)) return publicState();
        await commit(value, 'tried:' + request.chapter, agent, { tried: CHAPTERS.filter(c => c === request.chapter || value.tried.includes(c)) });
        return publicState();
      }
      if (request.action === 'hide' || request.action === 'show') {
        const next = request.action === 'show';
        if (visibility.get() === next) return publicState();
        await setVisible(next, agent);
        await commit(value, request.action, agent, {});
        return publicState();
      }
      if (request.action === 'open' && value.project === 'example') return publicState();
      if (request.action === 'remove' && value.example !== 'open') refuse(MESSAGES.absent);
      if (request.action === 'open' && value.rootName && value.rootName !== 'example') refuse(MESSAGES.reopen);
      if (request.action === 'open' && runtime.state.status !== 'ready') refuse(MESSAGES.engine);
      transition = true;
      try { return request.action === 'open' ? await openExample(value, agent) : await removeExample(value, agent); }
      finally { transition = false; runtime.suspended = false; }
    });
  }

  // Startup: finish or roll back an interrupted transition, then choose the project.
  // The actual library is the fallback whenever the example cannot be verified.
  async function recover() {
    record = await load();
    for (const entry of await fs.readdir(folder)) if (/^\.staging-[a-f0-9]{32}$/.test(entry)) await removeStaging(entry);
    const pending = record.pending;
    if (pending?.action === 'open') {
      notice = NOTICES.openInterrupted;
      const fresh = record.exampleId === pending.id && record.example !== 'open';
      try {
        if (!fresh) throw new Error('retained');
        await removeRoot(record);
        await commit(record, 'open-interrupted', null, { project: 'library', ...gone });
      } catch { await commit(record, 'open-interrupted', null, record.rootName ? { example: 'open', project: 'library' } : { project: 'library' }); }
    } else if (pending?.action === 'remove') {
      try {
        await removeRoot(record);
        await commit(record, 'remove', null, { example: 'removed', project: 'library', ...gone });
        await setVisible(false, null).catch(() => {});
      } catch { notice = NOTICES.removeRetained; await commit(record, 'remove-refused', null, { example: 'open', project: 'library' }); }
    } else if (record.project === 'example') {
      const verified = record.rootName === 'example' && await verifyRoot(rootOf(record), { id: record.exampleId, root: record.root }).catch(() => null);
      if (!verified) {
        notice = NOTICES.reopenFailed;
        const present = record.rootName && await fs.lstat(rootOf(record)).catch(() => null);
        await commit(record, 'reopen-failed', null, present ? { project: 'library' } : { project: 'library', example: 'absent', ...gone });
      }
    }
    return projectFor(record);
  }

  const initialProject = await recover();
  return {
    async state() { await activating; return publicState(); },
    change,
    // Native dialogs, saves and content commands hold a lease on the active project:
    // none starts during a switch, and no switch starts while one is running.
    async guard(work) {
      if (transition) refuse(MESSAGES.busy);
      active++;
      try { return await work(); } finally { active--; }
    },
    project: () => record.project,
    initialProject,
  };
}
