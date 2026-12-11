// Get started lifecycle and the explicitly opened synthetic teaching example.
// One app-owned folder holds the lifecycle record and, while it exists, the
// example's own seed copies and engine data root. Visibility of the title-bar
// button is the shared Settings value getStartedVisible: there is no second
// Settings authority. Only content this module created and can verify is ever
// deleted; anything else makes removal refuse and keeps the example folder.
import fs from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { libraryData } from './mediawell-support.cjs';
import { ENGINE_START_MS, ENGINE_STOP_MS, LEASE_RELEASE_MS } from './archive-runtime.cjs';
import { OWNED, ID, EXAMPLE_KINDS, readBounded, inferenceActive, writeExclusive, syncFolder, readSeed as readSeedFiles, ownedBytes, verifyRoot, verifyStaging, removeVerified, emptyFolder, sha256 , teachingRecoveryName, withStagedPrivateFile } from './mediawell-teaching-files.mjs';

// The bundled examples a person can open, one at a time: the synthetic teaching example and the old newspaper photographs.
export const KINDS = Object.keys(EXAMPLE_KINDS);
export const CHAPTERS = ['import', 'models', 'process', 'retrieve', 'research', 'commands'];
const FORMAT = 'mediawell-teaching/1';
const MAX_EVENTS = 20;
const ROOT_NAME = /^(?:example|\.removing-[a-f0-9]{32})$/;
// Bounded waits: in-flight renderer requests before a switch, each engine check, the
// whole seed import (preview, confirmation and its job) measured as one deadline.
export const LIMITS = { drain: 5_000, check: 10_000, import: 120_000 };
// The longest Open or Remove: drain, two work checks, a switch (stop, lease release and
// start), the seed import, the switch back after a failure, the lease check before a
// removal, and a margin for file and record writes.
export const TEACHING_CHANGE_MS = LIMITS.drain + 2 * LIMITS.check + 2 * (ENGINE_STOP_MS + LEASE_RELEASE_MS + ENGINE_START_MS) + LEASE_RELEASE_MS + LIMITS.import + 30_000;

// Fixed, path-free text: it reaches the renderer, CLI and logs.
export class TeachingRefused extends Error {}
const refuse = message => { throw new TeachingRefused(message); };
export const MESSAGES = {
  busy: 'MultiWell is switching between your library and the teaching example. Try again when it finishes.',
  engineStop: 'MultiWell could not confirm that its archive engine stopped, so the teaching example was kept. Quit MultiWell; if this happens again, restart this Mac.',
  engine: 'Prepare and start the MultiWell engine before opening the teaching example.',
  starting: 'MultiWell is still starting its engine. Try again when it is ready.',
  nativeWork: 'Finish the open file dialog, save or content command first, then try again.',
  requests: 'MultiWell is still finishing a request. Wait a moment, then try again.',
  unchecked: 'MultiWell could not check its current work. Wait a moment, then try again.',
  job: 'Pause or finish the current import or processing job first. Your work is kept for when you return.',
  download: 'Wait for the model download to finish, or cancel it, before switching.',
  research: 'Cancel or wait for the running research operation before switching.',
  search: 'Wait for the current search or answer to finish before switching.',
  absent: 'There is no teaching example to remove.',
  seed: 'The bundled teaching example is incomplete. Reinstall MultiWell to restore it.',
  start: 'The teaching example could not start. Your library is open again.',
  seedImport: 'The teaching example media could not be added to its catalogue. Your library is open again; choose Open example to retry.',
  unsafeRemove: 'MultiWell kept the teaching example folder because it contains files MultiWell did not create or that were changed. Your library is open; nothing was deleted.',
  partialRemove: 'MultiWell could not finish removing the teaching example. Your library is open; choose Remove example to retry.',
  reopen: 'Remove the teaching example and open it again.',
  otherOpen: 'Remove the open example vault before opening another one.',
  folder: 'The Get started records folder is not a private real folder. Remove it to let MultiWell recreate it.',
  settings: 'The Get started button setting could not be saved. Check Settings, then try again.',
};
export const NOTICES = {
  openInterrupted: 'Opening the teaching example was interrupted, so MultiWell opened your library.',
  reopenFailed: 'The teaching example could not be reopened safely, so MultiWell opened your library. Remove the example to clear it.',
  removeRetained: 'The teaching example could not be removed safely. Your library is open; the example folder was kept.',
  damaged: 'The Get started record was damaged and was set aside. Your library is open.',
  found: 'MultiWell kept a teaching example folder from an interrupted change. Your library is open; choose Remove example to delete it.',
  visibility: 'The Get started button setting could not be saved yet. MultiWell will retry; you can also change it in Settings.',
};

// Work in the running engine that a switch would interrupt, as fixed text; null when the
// engine is idle. Shared with runtime package activation (mediawell-runtime-setup.mjs).
export async function engineWorkProblem(runtime, limits = LIMITS) {
  if (runtime.operation) return MESSAGES.busy;
  if (runtime.state.status === 'starting') return MESSAGES.starting;
  // No engine runs here. Work it started may still hold the data root (a job supervisor
  // outside its process group); the switch away proves the root's leases released.
  if (runtime.state.status !== 'ready') return runtime.engine ? MESSAGES.unchecked : null;
  try {
    const { boundedJson } = await import('./mediawell-research.cjs');
    const state = await boundedJson(await runtime.request('/api/desktop/state', { timeout: limits.check }));
    if (['importing', 'processing', 'pausing'].includes(state?.job?.state)) return MESSAGES.job;
    if (!Array.isArray(state?.models)) return MESSAGES.unchecked;
    if (state.model_download_active === true || state.models.some(model => model?.status === 'downloading')) return MESSAGES.download;
    const results = await boundedJson(await runtime.request('/api/research/results', { timeout: limits.check }));
    if (!Array.isArray(results)) return MESSAGES.unchecked;
    if (results.some(item => ['queued', 'running'].includes(item?.state))) return MESSAGES.research;
    // Ranked search and answers leave no record; the engine's activity marker does.
    if (runtime.project?.data && inferenceActive(runtime.project.data)) return MESSAGES.search;
  } catch { return MESSAGES.unchecked; }
  return null;
}

export const teachingFolder = support => path.join(support, 'teaching');
const stateFile = support => path.join(teachingFolder(support), 'state.json');
const uid = () => process.getuid();

// Every combination a durable write in this module can leave, and no other: the
// committed states, and the pending open/remove states between their writes.
function coherent(v) {
  const tracked = v.exampleId !== null && (v.rootName === 'example' || v.rootName === `.removing-${v.exampleId}`);
  const untracked = v.exampleId === null && v.rootName === null && v.root === null;
  if (!v.pending) return v.example === 'open' ? tracked && (v.project === 'library' || v.rootName === 'example') : untracked && v.project === 'library';
  if (Object.keys(v.pending).some(k => !['action', 'id', 'kind'].includes(k)) || !ID.test(v.pending.id) || v.pending.kind !== undefined && !KINDS.includes(v.pending.kind)) return false;
  if (v.pending.action === 'remove') return v.example === 'open' && tracked && v.pending.id === v.exampleId && (v.project === 'library' || v.rootName === 'example');
  return v.project === 'library' && (untracked && v.example !== 'open' || tracked && v.exampleId === v.pending.id);
}
function validState(value) {
  const keys = ['format', 'revision', 'example', 'project', 'tried', 'exampleId', 'rootName', 'root', 'pending', 'events', 'visibility', 'kind'];
  const want = value?.visibility;
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k)) &&
    value.format === FORMAT && Number.isSafeInteger(value.revision) && value.revision >= 0 &&
    ['absent', 'open', 'removed'].includes(value.example) && ['library', 'example'].includes(value.project) &&
    Array.isArray(value.tried) && value.tried.length <= CHAPTERS.length && value.tried.every(c => CHAPTERS.includes(c)) &&
    (value.kind === undefined || value.kind === null || KINDS.includes(value.kind)) &&
    (value.exampleId === null || ID.test(value.exampleId)) && (value.rootName === null || ROOT_NAME.test(value.rootName)) &&
    (value.root === null || value.root && typeof value.root.dev === 'string' && typeof value.root.ino === 'string') &&
    (value.pending === null || value.pending && ['open', 'remove'].includes(value.pending.action)) &&
    (want === undefined || want === null || want && typeof want === 'object' && typeof want.want === 'boolean' &&
      Object.keys(want).every(k => ['want', 'since', 'agent'].includes(k)) && (want.since === null || typeof want.since === 'string' && want.since.length <= 200) &&
      (want.agent === null || typeof want.agent === 'string' && want.agent.length <= 120)) &&
    Array.isArray(value.events) && value.events.length <= MAX_EVENTS && coherent(value);
}
// The Get started record as MediaWell's start-up reads it (load() below): the record, or
// null when there is none or it would be set aside as damaged. The support migration uses
// it to judge a copied record exactly as MediaWell will.
export function parseTeachingRecord(raw) {
  if (raw === null) return null;
  try { const value = JSON.parse(raw); return validState(value) ? { visibility: null, ...value } : null; } catch { return null; }
}
const blank = () => ({ format: FORMAT, revision: 0, example: 'absent', project: 'library', tried: [], exampleId: null, rootName: null, root: null, pending: null, events: [], visibility: null, kind: null });

// Synchronous read used by guards in this process and the separate Settings CLI:
// the engine data roots whose operation records decide whether inference may change.
// Never used is the library alone; an unsafe, unreadable or incoherent record throws,
// so the guard refuses instead of checking the wrong root.
export function teachingDataRoots(support) {
  const library = libraryData(support), folder = teachingFolder(support);
  let stat;
  try { stat = lstatSync(folder); } catch (error) { if (error.code === 'ENOENT') return [library]; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid() || (stat.mode & 0o777) !== 0o700) throw new Error('The Get started records folder is unsafe.');
  const raw = readBounded(stateFile(support), 64 * 1024);
  if (raw === null) return [library];
  const value = JSON.parse(raw);
  if (!validState(value)) throw new Error('The Get started record is invalid.');
  const data = name => path.join(folder, name, 'data');
  // Between the writes of a switch either engine may hold its data root.
  if (value.pending) return [library, data('example'), ...[...new Set([value.exampleId, value.pending.id].filter(Boolean))].map(id => data('.removing-' + id))];
  return value.project === 'example' ? [data(value.rootName)] : [library];
}

async function privateFolder(folder, create) {
  if (create) await fs.mkdir(folder, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
  const stat = await fs.lstat(folder);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid() || (stat.mode & 0o777) !== 0o700 ||
      await fs.realpath(folder) !== path.resolve(folder)) refuse(MESSAGES.folder);
  return stat;
}
export async function readSeed(assets, kind = 'teaching') {
  try { return await readSeedFiles(assets, kind); } catch { refuse(MESSAGES.seed); }
}
// Which example the record holds, or null when it holds none. Records from before the second example are the teaching one.
const kindOf = value => value.rootName ? value.kind ?? 'teaching' : null;

export async function openTeaching({ support, assets, runtime, visibility, beforeSwitch = () => {}, now = () => new Date(), limits = LIMITS }) {
  const folder = teachingFolder(support);
  // `assets` is one folder (the teaching example, as before) or the folder of each example by kind.
  const assetRoots = typeof assets === 'string' ? { teaching: assets } : assets;
  const assetsOf = kind => assetRoots[kind] ?? refuse(MESSAGES.seed);
  let chain = Promise.resolve(), transition = false, activating = null, active = 0, notice = null, record;

  async function save(next) {
    await privateFolder(folder, true);
    const temporary = path.join(folder, `.state-${randomBytes(12).toString('hex')}.tmp`);
    await withStagedPrivateFile(temporary, JSON.stringify(next), async (staged) => {
      await fs.rename(staged, stateFile(support));
      await syncFolder(folder);
    });
    record = next;
  }
  async function load() {
    await privateFolder(folder, true);
    let raw;
    try { raw = readBounded(stateFile(support), 64 * 1024); } catch { raw = '{'; }
    if (raw === null) return blank();
    try { const value = JSON.parse(raw); if (validState(value)) return { visibility: null, ...value }; } catch {}
    // Keep the damaged record for inspection; never overwrite it in place. Startup
    // recovery then adopts any example folder through its ownership record.
    const recovery = teachingRecoveryName();
    await fs.rename(stateFile(support), path.join(folder, recovery));
    await syncFolder(folder);
    notice = NOTICES.damaged;
    return blank();
  }
  const rootOf = value => value.rootName ? path.join(folder, value.rootName) : null;
  const libraryProject = () => ({ data: libraryData(support), importRoot: null });
  const exampleProject = value => ({ data: path.join(rootOf(value), 'data'), importRoot: path.join(rootOf(value), 'inputs') });
  const projectFor = value => value.project === 'example' && value.rootName === 'example' ? exampleProject(value) : libraryProject();
  const gone = { exampleId: null, rootName: null, root: null, kind: null };
  function commit(value, action, agent, fields) {
    const events = [...value.events, { at: now().toISOString(), action, by: agent ? 'agent' : 'app', ...(agent ? { agent } : {}) }].slice(-MAX_EVENTS);
    return save({ ...value, ...fields, revision: value.revision + 1, pending: null, events });
  }
  function publicState() {
    return { revision: record.revision, example: record.example, project: record.project, hidden: !visibility.get(),
      tried: CHAPTERS.filter(c => record.tried.includes(c)), kind: kindOf(record), ...(notice ? { notice } : {}) };
  }
  function serial(work) { const run = chain.then(work, work); chain = run.catch(() => {}); return run; }
  const verified = (root, value) => verifyRoot(root, { id: value.exampleId, root: value.root }).catch(error => refuse(error instanceof TeachingRefused ? error.message : MESSAGES.unsafeRemove));
  const identity = stat => ({ dev: String(stat.dev), ino: String(stat.ino) });

  // Button visibility a lifecycle change requires. It is committed with the change and
  // written to shared Settings afterwards; a failed write stays pending and is retried
  // until it lands or anyone changes the setting explicitly. The intent is formed
  // against the actual Settings file, and each retry is judged inside the Settings
  // transaction against the newest change it names: a later choice is never replaced.
  const latest = () => visibility.latest?.() ?? null;
  async function intent(want, agent) {
    try { await visibility.refresh?.(); } catch {}
    return visibility.get() === want ? null : { want, since: latest(), agent };
  }
  async function reconcile() {
    const wanted = record.visibility;
    if (!wanted) return;
    let result;
    try { result = await visibility.set(wanted.want, wanted.agent, wanted.since); } catch { result = null; }
    if (!result?.ok && result?.code !== 'superseded') { notice = NOTICES.visibility; return; }
    if (notice === NOTICES.visibility) notice = null;
    await save({ ...record, visibility: null }).catch(() => {});
  }
  async function setVisible(next, agent) {
    if (visibility.get() === next) return;
    let result;
    try { result = await visibility.set(next, agent); } catch { result = null; }
    if (!result?.ok) refuse(MESSAGES.settings);
  }

  // The example root as recorded, or its quarantine name after a crash between the
  // rename and the record save. The recorded folder identity decides between them.
  async function locate() {
    if (!record.rootName) return null;
    const names = record.rootName === 'example' ? ['example', `.removing-${record.exampleId}`] : [record.rootName];
    let found = null;
    for (const name of names) {
      const stat = await fs.lstat(path.join(folder, name), { bigint: true }).catch(() => null);
      if (!stat) continue;
      if (!record.root || identity(stat).dev === record.root.dev && identity(stat).ino === record.root.ino) return name;
      found ??= name;
    }
    return found;
  }
  // Verified removal of the example root; quarantined first so a half-removed tree is
  // never reopened. Returns false only when no example root remains under either name.
  // Nothing is renamed or deleted while an engine lease on its data is held: a job
  // supervisor or worker outside the engine's process group (an engine that crashed, or
  // one from an earlier MediaWell process) may still be writing it.
  async function removeRoot() {
    const name = await locate();
    if (!name) return false;
    if (!await runtime.released(path.join(folder, name, 'data'))) refuse(MESSAGES.engineStop);
    if (name !== record.rootName) await save({ ...record, rootName: name });
    let root = path.join(folder, name);
    if (name !== 'example' && await emptyFolder(root)) { await fs.rmdir(root); return true; }
    const tree = await verified(root, record);
    if (!tree) return false;
    const original = root;
    if (name === 'example') {
      root = path.join(folder, `.removing-${record.exampleId}`);
      // rename() would replace an empty folder of that name; never displace anything.
      if (await fs.lstat(root).catch(() => null)) refuse(MESSAGES.unsafeRemove);
      await fs.rename(original, root);
      await save({ ...record, rootName: path.basename(root) });
    }
    const moved = item => item && root + item.slice(original.length);
    try { await removeVerified(root, { owned: moved(tree.owned), files: tree.files.map(moved), dirs: tree.dirs.map(moved) }); }
    catch { refuse(MESSAGES.partialRemove); }
    return true;
  }
  async function removeStaging(name, kinds = Object.keys(assetRoots)) {
    const staging = path.join(folder, name), id = name.slice('.staging-'.length);
    try {
      // A copy interrupted at any write, or a complete copy from an earlier version.
      let tree = null;
      for (const kind of kinds) {
        const seed = await readSeed(assetsOf(kind), kind).catch(() => null);
        tree = seed && await verifyStaging(staging, id, seed, assetsOf(kind)).catch(() => null);
        if (tree) break;
      }
      tree ||= await verifyRoot(staging, { id });
      if (tree) await removeVerified(staging, tree);
    } catch { /* Unknown staging content is kept. */ }
  }
  // An example folder whose record was never saved (or was set aside): track it by
  // its ownership record so Remove can verify and delete it.
  async function adopt(name, id = null) {
    const root = path.join(folder, name);
    const stat = await fs.lstat(root, { bigint: true }).catch(() => null);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return false;
    let owned;
    try { owned = JSON.parse(readBounded(path.join(root, 'owned.json'), 64 * 1024) ?? 'null'); } catch { return false; }
    if (owned?.format !== OWNED || !ID.test(owned.id) || id && owned.id !== id || name !== 'example' && name !== `.removing-${owned.id}`) return false;
    const fields = { exampleId: owned.id, rootName: name, root: identity(stat) };
    if (id) await save({ ...record, ...fields });
    else { notice = NOTICES.found; await commit(record, 'found', null, { example: 'open', project: 'library', ...fields }); }
    return true;
  }

  async function workProblem() {
    if (active > 0) return MESSAGES.nativeWork;
    return engineWorkProblem(runtime, limits);
  }
  // The gate holds new renderer engine requests (playback continues) while requests
  // already admitted finish and running work is checked. A refusal releases them.
  async function quiesce() {
    if (active > 0) refuse(MESSAGES.nativeWork);
    if (runtime.operation) refuse(MESSAGES.busy);
    runtime.gate.close();
    try {
      const problem = await runtime.gate.drain(limits.drain) ? await workProblem() : MESSAGES.requests;
      if (problem) refuse(problem);
    } catch (error) { runtime.gate.open(); throw error; }
  }
  async function enter(project) {
    await beforeSwitch();
    try { await runtime.switchProject(project); } catch { return false; }
    return runtime.project.data === project.data && runtime.state.status === 'ready';
  }
  // True only when no engine can still run on the example root: the switch stopped
  // it, or none was running. A switch refused before stopping leaves it untouched.
  async function leave(project) {
    await beforeSwitch();
    try { await runtime.switchProject(project); } catch {}
    if (runtime.project.data === project.data) return true;
    try { runtime.useProject(project); return true; } catch { return false; }
  }

  async function seedExample(seed, kind) {
    if (await fs.lstat(path.join(folder, 'example')).catch(() => null)) refuse(MESSAGES.reopen);
    const id = randomBytes(16).toString('hex'), name = `.staging-${id}`, staging = path.join(folder, name);
    await save({ ...record, pending: { action: 'open', id, kind } });
    try {
      await fs.mkdir(staging, { mode: 0o700 });
      // The ownership record comes first, so recovery can verify a partial copy.
      await writeExclusive(path.join(staging, 'owned.json'), ownedBytes(id, seed));
      for (const sub of ['inputs', 'data']) await fs.mkdir(path.join(staging, sub), { mode: 0o700 });
      for (const file of seed) {
        const source = path.join(assetsOf(kind), file.name);
        const stat = await fs.lstat(source).catch(() => null);
        if (!stat?.isFile() || stat.size !== file.size) refuse(MESSAGES.seed);
        const bytes = await fs.readFile(source);
        if (sha256(bytes) !== file.sha256) refuse(MESSAGES.seed);
        await writeExclusive(path.join(staging, 'inputs', file.name), bytes);
      }
      await syncFolder(path.join(staging, 'inputs'));
      await fs.rename(staging, path.join(folder, 'example'));
      await syncFolder(folder);
      const stat = await fs.lstat(path.join(folder, 'example'), { bigint: true });
      await save({ ...record, exampleId: id, rootName: 'example', root: identity(stat), kind });
    } catch (error) {
      // Undo whichever copy exists; startup recovery handles anything left pending.
      await removeStaging(name, [kind]);
      if (await adopt('example', id).catch(() => false)) {
        try { await removeRoot(); await save({ ...record, ...gone, pending: null }); }
        catch { notice = NOTICES.reopenFailed; await commit(record, 'open-failed', null, { example: 'open', project: 'library' }).catch(() => {}); }
      } else await save({ ...record, pending: null }).catch(() => {});
      throw error instanceof TeachingRefused ? error : new TeachingRefused(MESSAGES.seed);
    }
  }

  // The seed enters the catalogue through the existing import review and single-use
  // confirmation, exactly as Add media does; processing waits for the learner. Open
  // commits only once every seed source is catalogued. Seeds already present are
  // duplicates in the review, so a retry adds only what is missing.
  async function importSeed(seed) {
    const { boundedJson } = await import('./mediawell-research.cjs');
    const deadline = Date.now() + limits.import;
    const left = cap => { const ms = Math.min(cap, deadline - Date.now()); if (ms <= 0) throw new Error('Import deadline passed.'); return ms; };
    const call = async (route, options = {}, cap = limits.check) => boundedJson(await runtime.request(route, { ...options, timeout: left(cap) }));
    const names = new Set(seed.map(file => file.name));
    const missing = async () => {
      const rows = await call('/api/recordings');
      if (!Array.isArray(rows)) throw new Error('Invalid catalogue.');
      const present = new Set(rows.map(row => row?.sha256));
      return seed.filter(file => !present.has(file.sha256));
    };
    try {
      if (!(await missing()).length) return null;
      const preview = await call('/api/desktop/import/preview', { method: 'POST', body: { paths: [path.join(rootOf(record), 'inputs')] } }, 60_000);
      const reviewed = new Set(Array.isArray(preview?.items) ? preview.items.map(item => item?.sha256) : []);
      if (typeof preview?.confirmation_id !== 'string' || !/^[a-f0-9]{48}$/.test(preview.confirmation_id) ||
          seed.some(file => !reviewed.has(file.sha256)) || (preview.errors || []).some(error => names.has(error?.name))) return MESSAGES.seedImport;
      await call('/api/desktop/import', { method: 'POST', body: { confirmation_id: preview.confirmation_id } }, 30_000);
      for (;;) {
        const state = await call('/api/desktop/state');
        if (!['importing', 'pausing'].includes(state?.job?.state)) break;
        await new Promise(resolve => setTimeout(resolve, left(250)));
      }
      return (await missing()).length ? MESSAGES.seedImport : null;
    } catch { return MESSAGES.seedImport; }
  }

  async function openExample(value, agent, kind) {
    await quiesce();
    const fresh = !value.rootName;
    const seed = await readSeed(assetsOf(kind), kind);
    if (fresh) await seedExample(seed, kind);
    else {
      if (!await verified(rootOf(value), value).catch(() => null)) refuse(MESSAGES.reopen);
      await save({ ...record, pending: { action: 'open', id: value.exampleId, kind } });
    }
    let settle;
    activating = new Promise(resolve => { settle = resolve; });
    try {
      const problem = await enter(exampleProject(record)) ? await importSeed(seed) : MESSAGES.start;
      if (problem) {
        // Back to the actual library once the example engine has stopped; until then
        // the pending marker stays for startup recovery. A fresh, never-committed
        // example is removed again; a retained one, or anything unverifiable, is kept.
        if (!await leave(libraryProject())) refuse(problem);
        try {
          if (!fresh) throw new Error('retained');
          await removeRoot();
          await commit(record, 'open-failed', agent, { project: 'library', ...gone });
        } catch {
          if (fresh) notice = NOTICES.reopenFailed;
          await commit(record, 'open-failed', agent, { example: 'open', project: 'library' });
        }
        refuse(problem);
      }
      notice = null;
      await commit(record, 'open', agent, { example: 'open', project: 'example', kind, visibility: await intent(true, agent) });
    } finally { settle(); activating = null; }
    await reconcile();
    return publicState();
  }

  async function removeExample(value, agent) {
    const running = value.project === 'example';
    if (running) await quiesce();
    else if (active > 0) refuse(MESSAGES.nativeWork);
    await save({ ...value, pending: { action: 'remove', id: value.exampleId } });
    if (running) {
      let settle;
      activating = new Promise(resolve => { settle = resolve; });
      try {
        // Nothing is deleted while an engine may still be writing the example root.
        if (!await leave(libraryProject())) { await save({ ...record, pending: null }); refuse(runtime.state?.phase === 'engine-stop' ? MESSAGES.engineStop : MESSAGES.busy); }
        await save({ ...record, project: 'library' });
      } finally { settle(); activating = null; }
      runtime.gate.open();
    }
    try { await removeRoot(); }
    catch (error) {
      notice = NOTICES.removeRetained;
      await commit(record, 'remove-refused', agent, { example: 'open', project: 'library' });
      throw error instanceof TeachingRefused ? error : new TeachingRefused(MESSAGES.partialRemove);
    }
    notice = null;
    await commit(record, 'remove', agent, { example: 'removed', project: 'library', ...gone, visibility: await intent(false, agent) });
    await reconcile();
    return publicState();
  }

  async function change(request, { agent = null } = {}) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('Invalid Get started request.');
    const keys = Object.keys(request);
    if (!['open', 'remove', 'hide', 'show', 'tried'].includes(request.action) ||
        keys.some(k => !['action', 'chapter', 'kind'].includes(k)) || (request.action === 'tried') !== keys.includes('chapter') ||
        request.action === 'tried' && !CHAPTERS.includes(request.chapter) ||
        keys.includes('kind') && (request.action !== 'open' || !KINDS.includes(request.kind))) throw new TypeError('Invalid Get started request.');
    if (agent !== null && (typeof agent !== 'string' || !agent || agent.length > 120 || /[\u0000-\u001f\u007f]/.test(agent))) throw new TypeError('Invalid agent name.');
    if (transition) refuse(MESSAGES.busy);
    return serial(async () => {
      if (request.action === 'hide' || request.action === 'show') {
        // An interrupted Open or Remove keeps its marker for startup recovery; no
        // visibility change may commit over it. An explicit choice replaces any
        // pending lifecycle visibility.
        if (record.pending) refuse(MESSAGES.busy);
        const next = request.action === 'show';
        if (visibility.get() === next) {
          if (record.visibility) await save({ ...record, visibility: null });
          if (notice === NOTICES.visibility) notice = null;
          return publicState();
        }
        await setVisible(next, agent);
        if (notice === NOTICES.visibility) notice = null;
        await commit(record, request.action, agent, { visibility: null });
        return publicState();
      }
      await reconcile();
      const value = record;
      if (value.pending) refuse(MESSAGES.busy);
      if (request.action === 'tried') {
        if (value.tried.includes(request.chapter)) return publicState();
        await commit(value, 'tried:' + request.chapter, agent, { tried: CHAPTERS.filter(c => c === request.chapter || value.tried.includes(c)) });
        return publicState();
      }
      const have = kindOf(value), kind = request.kind ?? have ?? 'teaching';
      if (request.action === 'open' && have && kind !== have) refuse(MESSAGES.otherOpen);
      if (request.action === 'open' && value.project === 'example') return publicState();
      if (request.action === 'remove' && value.example !== 'open') refuse(MESSAGES.absent);
      if (request.action === 'open' && value.rootName && value.rootName !== 'example') refuse(MESSAGES.reopen);
      if (request.action === 'open' && runtime.state.status !== 'ready') refuse(runtime.state.status === 'starting' ? MESSAGES.starting : MESSAGES.engine);
      transition = true;
      try { return request.action === 'open' ? await openExample(value, agent, kind) : await removeExample(value, agent); }
      finally { transition = false; runtime.gate.open(); }
    });
  }

  // Startup: finish or roll back an interrupted transition from whichever durable
  // write it reached, then choose the project. The actual library is the fallback
  // whenever the example cannot be verified; an untracked example folder is adopted.
  async function recover() {
    record = await load();
    for (const entry of await fs.readdir(folder)) if (/^\.staging-[a-f0-9]{32}$/.test(entry)) await removeStaging(entry);
    const pending = record.pending;
    if (pending?.action === 'open') {
      notice = NOTICES.openInterrupted;
      // Renamed into place before its record was saved: the ownership record names it.
      if (!record.rootName) await adopt('example', pending.id);
      const fresh = record.example !== 'open' && record.exampleId === pending.id;
      try {
        if (!fresh) throw new Error('retained');
        await removeRoot();
        await commit(record, 'open-interrupted', null, { project: 'library', ...gone });
      } catch {
        if (fresh) notice = NOTICES.reopenFailed;
        await commit(record, 'open-interrupted', null, record.rootName ? { example: 'open', project: 'library' } : { project: 'library' });
      }
    } else if (pending?.action === 'remove') {
      try {
        await removeRoot();
        await commit(record, 'remove', null, { example: 'removed', project: 'library', ...gone, visibility: await intent(false, null) });
      } catch { notice = NOTICES.removeRetained; await commit(record, 'remove-refused', null, { example: 'open', project: 'library' }); }
    } else if (record.project === 'example') {
      const tree = record.rootName === 'example' && await verified(rootOf(record), record).catch(() => null);
      if (!tree) {
        notice = NOTICES.reopenFailed;
        const present = await locate();
        await commit(record, 'reopen-failed', null, present ? { project: 'library', rootName: present } : { project: 'library', example: 'absent', ...gone });
      }
    }
    if (!record.rootName) {
      const names = (await fs.readdir(folder)).filter(name => name === 'example' || /^\.removing-[a-f0-9]{32}$/.test(name)).sort();
      for (const name of names) {
        if (name !== 'example' && await emptyFolder(path.join(folder, name))) { await fs.rmdir(path.join(folder, name)).catch(() => {}); continue; }
        if (await adopt(name)) break;
      }
    }
    await reconcile();
    return projectFor(record);
  }

  const initialProject = await recover();
  return {
    async state() {
      await activating;
      if (record.visibility && !transition) await serial(reconcile);
      return publicState();
    },
    change,
    // Runtime package activation (mediawell-runtime-setup.mjs) holds the same boundary as
    // Open and Remove: no Get started change, dialog, save or content command runs while it
    // does, and its work starts only after admitted requests drained and no engine work runs.
    async exclusive(work) {
      if (transition) refuse(MESSAGES.busy);
      return serial(async () => {
        if (record.pending || transition) refuse(MESSAGES.busy);
        transition = true;
        try { await quiesce(); return await work(); }
        finally { transition = false; runtime.gate.open(); }
      });
    },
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
