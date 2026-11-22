// Trusted backend for processing setup: plan, prepare and activate optional local package
// groups beside the open Library. The renderer and CLI send only operation names, role
// names and the opaque plan/review/job identifiers this module issued; every path, root,
// Settings destination, disk, hardware and endpoint fact is established here.
//
//   inspect  plan the selected roles' local packages from Settings, inventory and fresh
//            measurements; returns a review identity and the uncertainties to acknowledge.
//            Bound to a task either by a catalogue `taskOperationId` (with its roles) or by a
//            `vaultTask: {vaultId, taskId}` alone: main reads that task through its own task
//            authority, under the vault's grant, and derives the roles from the task's model;
//            the renderer never names them. Its id, version, label and roles are part of the
//            review, so a new task version is a new review.
//   recheck  plan the same request again (a new plan handle when anything changed)
//   begin    recompute the plan; start only when it still has the reviewed identity, is not
//            blocked, and every listed uncertainty was acknowledged
//   pause / resume / cancel / discard   one preparation job (resume rechecks its files,
//            free space and that the pinned requirements are unchanged)
//   activate switch the engine to a verified prepared environment at an idle boundary
//            (the Get started switch boundary: no dialog, save, content command, request,
//            import, processing, model download, research or search running)
//   state    active environment, jobs, the last activation outcome
//
// begin, resume, cancel, discard and activate are admitted one at a time: the slot is
// taken before the first asynchronous step and released when the operation settles,
// so two calls can never both pass the one-job, free-space or idle checks. A running
// preparation continues outside the slot; pause is always immediate.
//
// close() shuts admission at once (every later call except state and pause is refused
// 'closed'), then awaits the step already admitted, pauses and awaits every launched
// preparation, and only then resolves. An admitted step re-checks closure after each
// asynchronous step and before anything it would start: a begin whose stage was created
// meanwhile keeps it paused (resumable) and launches nothing; a resume launches nothing;
// an activation not yet switching clears its intent and switches nothing. An activation
// already switching is awaited, so close resolves with exactly one engine in a known
// state. Nothing is downloaded, installed or started after close has resolved.
//
// Model files are not part of preparation: each still needs its explicit licence
// acceptance in Models. Local inference memory stays unqualified; `ready` is never set
// by a plan, only by the running engine's own readiness.
import { taskOutcome } from '../shared/mediawell-tasks.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import plannerModule from './mediawell-runtime-planner.cjs';
import inventoryModule from './mediawell-runtime-inventory.cjs';
import environmentsModule from './mediawell-runtime-environments.cjs';
import preparationModule from './mediawell-runtime-preparation.cjs';
import hostModule from './mediawell-runtime-host.cjs';
import { engineWorkProblem, TeachingRefused, MESSAGES as TEACHING, LIMITS } from './mediawell-teaching.mjs';

const { buildMediaWellRuntimeCatalog, planMediaWellRuntime, identity } = plannerModule;
const { scanMediaWellRuntimeCandidates } = inventoryModule;
const { environmentIdentity, requiredIdentity, pythonIdentity, reference, readBounded, verifyTree, validReceipt, ENGINE_CONTRACT, STAGE_ID } = environmentsModule;
const { RuntimePreparation, PreparationFailed, publicProgress } = preparationModule;
const { measureComputer, measureDestination } = hostModule;

export const ROLES = ['embedding', 'transcription', 'generation'];
export const SETUP_OPERATIONS = ['state', 'inspect', 'recheck', 'begin', 'pause', 'resume', 'cancel', 'discard', 'activate'];
const HANDLE = /^[a-f0-9]{32}$/, REVIEW = /^[a-f0-9]{64}$/, CODE = /^[a-z][a-z-]{0,47}$/;
// A vault id as the vault store issues it (mediawell-vaults.mjs ID); a task id as task_store issues it.
const VAULT = /^[a-f0-9]{32}$/, TASK = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// The one acknowledgement every vault-task plan asks for, beside its uncertainties: the person agrees to
// download and install exactly these packages for that task.
export const TASK_CONSENT = 'prepare-for-task';
// A selected local OCR checkpoint uses the same package group as local answers.
const recognitionModel = model => model?.source === 'mlx-recognition' && typeof model.id === 'string' && /^ocr-[a-f0-9]{32}$/.test(model.id);
export function rolesOfModel(model) {
  if (recognitionModel(model)) return ['generation'];
  return model?.source === 'multiwell' && ROLES.includes(model.id) ? [model.id] : null;
}
const VAULT_TASK_GONE = 'This task is not in an open vault now, or it no longer exists. Open its vault and review the task again.';
const VAULT_TASK_CHANGED = 'This task changed since its preparation was reviewed. Review what it needs again.';
const VAULT_TASK_MODEL = 'This task uses a model MultiWell does not prepare packages for. Its requirement is in Settings.';
const OPTIONAL = ['roles', 'taskOperationId', 'vaultTask'];
const MAX_PLANS = 8;
// Keep revocation when a setup controller is recreated around the same engine.
const readinessRevisions = new WeakMap();

// Fixed, path-free text: it reaches the renderer, CLI and logs.
export class RuntimeSetupRefused extends Error {
  constructor(code, message, detail = {}) { super(message); this.name = 'RuntimeSetupRefused'; this.code = code; this.detail = detail; }
}
export const SETUP_MESSAGES = {
  busy: 'MultiWell is switching its library or runtime. Try again when it finishes.',
  job: 'A runtime preparation is already running. Pause or cancel it first.',
  planUnknown: 'This plan is no longer available. Check again to review a current plan.',
  planChanged: 'Something changed since this plan was reviewed. Review the new plan before continuing.',
  blocked: 'This plan cannot be prepared on this Mac as it stands. Its reasons are listed with it.',
  nothing: 'The selected roles need nothing beyond the basic engine that is already included.',
  covered: 'The running engine already includes these packages.',
  lifecycle: 'Another runtime setup step is still finishing. Try again when it finishes.',
  closed: 'MultiWell is closing, so this runtime setup step was not started. Open MultiWell again to continue.',
  acknowledge: 'Confirm each listed uncertainty before preparation starts.',
  jobUnknown: 'There is no such runtime preparation.',
  notResumable: 'This preparation cannot be resumed. Cancel it and check again.',
  requirementsChanged: 'The pinned requirements changed since this preparation started. Cancel it and check again.',
  notVerified: 'Only a fully prepared and verified runtime can be activated.',
  changed: 'The prepared runtime changed or could not be verified, so it was not used. It was kept.',
  engineStop: 'MultiWell could not confirm that its archive engine stopped, so nothing was switched or removed. Quit MultiWell; if this happens again, restart this Mac.',
  referenced: 'This runtime is the active or previous one and is kept.',
  unavailable: 'Runtime preparation is unavailable in this copy of MultiWell.',
};
const refuse = (code, detail) => { throw new RuntimeSetupRefused(code, SETUP_MESSAGES[code] || code, detail); };
const fromTeaching = message => message === TEACHING.busy ? SETUP_MESSAGES.busy : message;

// Effective destination of a role in the existing Settings (no second preference store).
export function settingsDestination(values, role) {
  const route = values?.[role + '_route'] ?? 'inherit';
  return route === 'inherit' ? (values?.inference_mode === 'remote' ? 'worker' : 'local') : route;
}

// Dialogs, saves and content commands hold `guard`; activation holds `exclusive`. With the
// Get started records available the boundary is theirs; otherwise this one replicates it.
export function createRuntimeLease({ runtime, teaching = null, limits = LIMITS }) {
  let active = 0, exclusive = false;
  return {
    async guard(work) {
      if (exclusive) refuse('busy');
      active++;
      try { return await (teaching ? teaching.guard(work) : work()); } finally { active--; }
    },
    async exclusive(work) {
      if (exclusive) refuse('busy');
      if (active > 0) throw new RuntimeSetupRefused('native-work', TEACHING.nativeWork);
      exclusive = true;
      try {
        if (teaching) return await teaching.exclusive(work);
        if (runtime.operation) refuse('busy');
        runtime.gate.close();
        try {
          if (!await runtime.gate.drain(limits.drain)) throw new RuntimeSetupRefused('requests', TEACHING.requests);
          const problem = await engineWorkProblem(runtime, limits);
          if (problem) throw new RuntimeSetupRefused('work', fromTeaching(problem));
          return await work();
        } finally { runtime.gate.open(); }
      } catch (error) {
        if (error instanceof TeachingRefused || error?.name === 'TeachingRefused') throw new RuntimeSetupRefused('work', fromTeaching(error.message));
        throw error;
      } finally { exclusive = false; }
    },
    active: () => active,
    exclusiveHeld: () => exclusive,
  };
}

function validated(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('Invalid runtime setup request.');
  const { operation } = request;
  if (!SETUP_OPERATIONS.includes(operation)) throw new TypeError('Unknown runtime setup operation.');
  const keys = { state: [], inspect: ['roles', 'taskOperationId', 'vaultTask'], recheck: ['plan'], begin: ['plan', 'review', 'acknowledge'], pause: ['job'], resume: ['job'], cancel: ['job'], discard: ['job'], activate: ['job'] }[operation];
  if (Object.keys(request).some(key => key !== 'operation' && !keys.includes(key)) || keys.some(key => !OPTIONAL.includes(key) && request[key] === undefined)) throw new TypeError('Invalid runtime setup request.');
  // Roles come with a catalogue task or alone; a vault task brings none: main derives them.
  if (operation === 'inspect' && (request.vaultTask !== undefined ? request.roles !== undefined || request.taskOperationId !== undefined : request.roles === undefined)) throw new TypeError('Invalid runtime setup request.');
  if (request.vaultTask !== undefined) {
    const ref = request.vaultTask;
    if (!ref || typeof ref !== 'object' || Array.isArray(ref) || Object.keys(ref).sort().join() !== 'taskId,vaultId' || typeof ref.vaultId !== 'string' || !VAULT.test(ref.vaultId) || typeof ref.taskId !== 'string' || !TASK.test(ref.taskId)) throw new TypeError('Choose a task in an open vault.');
  }
  if (request.taskOperationId !== undefined && (typeof request.taskOperationId !== 'string' || !HANDLE.test(request.taskOperationId))) throw new TypeError('Choose an issued task.');
  if (request.roles !== undefined && (!Array.isArray(request.roles) || !request.roles.length || request.roles.length > ROLES.length || new Set(request.roles).size !== request.roles.length || request.roles.some(role => !ROLES.includes(role)))) throw new TypeError('Choose embedding, transcription or generation.');
  if (request.plan !== undefined && (typeof request.plan !== 'string' || !HANDLE.test(request.plan))) throw new TypeError('Invalid plan.');
  if (request.job !== undefined && (typeof request.job !== 'string' || !STAGE_ID.test(request.job))) throw new TypeError('Invalid preparation.');
  if (request.review !== undefined && (typeof request.review !== 'string' || !REVIEW.test(request.review))) throw new TypeError('Invalid plan review.');
  if (request.acknowledge !== undefined && (!Array.isArray(request.acknowledge) || request.acknowledge.length > 32 || request.acknowledge.some(code => typeof code !== 'string' || !CODE.test(code)))) throw new TypeError('Invalid acknowledgement.');
  return request;
}

// `vaultTasks.preparationTask(vaultId, taskId)` is main's task authority (mediawell-tasks.mjs): the task as the
// engine holds it, read under that vault's grant, and `held()`, whether that grant still stands.
export async function createRuntimeSetup({ runtime, support, resources = runtime.resources, settings, teaching = null, beforeSwitch = async () => {}, catalogue = null, transport, measure = {}, preparation: preparationOptions = {}, limits = LIMITS, vaultTasks = null }) {
  const environments = runtime.environments;
  const python = path.join(resources, 'runtime/python/bin/python3');
  const source = catalogue ?? JSON.parse(await readBounded(path.join(resources, 'engine/runtime-catalogue-mediawell.json'), 16 * 1024 * 1024));
  const catalog = buildMediaWellRuntimeCatalog({ manifest: source.manifest, models: source.models, engineContract: ENGINE_CONTRACT });
  const pythonId = await pythonIdentity(resources);
  const preparation = new RuntimePreparation({ environments, python, uv: path.join(resources, 'runtime/bin/uv'), ...(transport ? { transport } : {}), ...preparationOptions });
  await preparation.recoverInterrupted();
  const events = new EventEmitter();
  const lease = createRuntimeLease({ runtime, teaching, limits });
  const plans = new Map();
  const launchedTasks = new Map();
  let lastOutcome = null, activating = false, closed = false;
  // Refuses once close() has begun: called after every await that precedes a start.
  const open = () => { if (closed) refuse('closed'); };
  const notifications = new Set();
  if (!readinessRevisions.has(runtime)) readinessRevisions.set(runtime, 0);
  const changed = () => {
    if (closed) return Promise.resolve();
    const work = (async () => {
      try { const snapshot = await state(); if (!closed) events.emit('changed', snapshot); } catch {}
    })();
    notifications.add(work);
    void work.finally(() => notifications.delete(work));
    return work;
  };
  const onProgress = () => { void changed(); };
  const onRuntimeState = () => {
    if (closed) return;
    // Leaving ready revokes reviews even if this instance returns to ready without
    // rotating its capability. A new review captures the new readiness generation.
    if (runtime.state?.status !== 'ready') readinessRevisions.set(runtime, readinessRevisions.get(runtime) + 1);
    for (const [id, binding] of launchedTasks) {
      if (runtime.state?.status !== 'ready' || binding !== runtimeBinding()) preparation.pause(id);
    }
    if (!activating) void changed();
  };
  preparation.on('progress', onProgress);
  runtime.on?.('state', onRuntimeState);

  const computerOf = measure.computer ?? (() => measureComputer({ python: pythonId, libraryAvailable: Boolean(runtime.selection) }));
  const destinationOf = measure.destination ?? (retained => measureDestination(environments.stages, { retainedActiveBytes: retained }));

  // Verified wheels in MediaWell's own preparations are reuse candidates; every one is
  // hashed now and copied with re-verification at apply time, never moved or linked.
  async function inventory() {
    await fs.mkdir(environments.stages, { recursive: true, mode: 0o700 });
    const root = { id: 'mediawell-preparations', path: await fs.realpath(environments.stages), ownership: 'mediawell', provenance: 'MediaWell runtime preparations' };
    const candidates = [];
    for (const record of await preparation.list()) {
      if (!record.artifacts || ['retained', 'unreadable'].includes(record.state)) continue;
      for (const artifact of catalog.artifacts.filter(a => a.kind === 'wheel')) {
        if (record.verified?.[artifact.sha256] && record.artifacts.some(a => a.filename === artifact.filename)) candidates.push({ rootId: root.id, relativePath: `${record.id}/wheels/${artifact.filename}`, artifactId: artifact.id, layout: 'archive' });
      }
    }
    return { root, snapshot: await scanMediaWellRuntimeCandidates({ catalog, roots: [root], candidates, verifyHashes: true }) };
  }

  const runtimeBinding = () => identity({ token: runtime.token, epoch: runtime.epoch, readinessRevision: readinessRevisions.get(runtime) });
  const requireRuntime = binding => {
    if (runtime.state?.status !== 'ready' || binding !== runtimeBinding()) throw new RuntimeSetupRefused('taskChanged', 'The engine restarted. Review the same sources and destination again.');
  };

  async function taskBinding(operationId) {
    if (!operationId) return null;
    const instance = runtimeBinding();
    return lease.guard(async () => {
      const response = await runtime.request('/api/desktop/tasks/action', {method:'POST',body:{operationId,action:'status'}});
      if (!response.ok) throw new RuntimeSetupRefused('taskChanged', 'The captured task changed. Review the same sources and destination again before preparing.');
      const task = taskOutcome(await response.json());
      requireRuntime(instance);
      if(task.operationId !== operationId || task.state !== 'reviewed') throw new RuntimeSetupRefused('taskChanged', 'Review a current task before preparing its packages.');
      return {runtimeBinding:instance,operationId:task.operationId,catalogueIds:task.catalogueIds,destinations:task.destinations,requirements:task.requirements};
    });
  }

  // A task in a vault, read through main's own task authority under that vault's grant: never from the renderer.
  // The binding is what the person reviewed ({vaultId, taskId, version, label, roles}, with the engine instance);
  // `held` is the grant it was read under, checked again before anything starts or switches.
  // The read itself, without the lease: the activation fence runs inside the exclusive boundary.
  async function readVaultTask(ref) {
    if (!vaultTasks) refuse('unavailable');
    const instance = runtimeBinding();
    let read;
    try { read = await vaultTasks.preparationTask(ref.vaultId, ref.taskId); }
    catch { throw new RuntimeSetupRefused('vaultTask', VAULT_TASK_GONE); }
    requireRuntime(instance);
    const task = read?.task;
    if (!task || task.id !== ref.taskId || !Number.isSafeInteger(task.version) || task.version < 1 || typeof task.label !== 'string' || !task.label || task.label.length > 200 || typeof read.held !== 'function' || !read.held()) throw new RuntimeSetupRefused('vaultTask', VAULT_TASK_GONE);
    const roles = rolesOfModel(task.model);
    if (!roles) throw new RuntimeSetupRefused('taskRoles', VAULT_TASK_MODEL);
    return { binding: { runtimeBinding: instance, vaultId: ref.vaultId, taskId: task.id, version: task.version, label: task.label, roles, ...(recognitionModel(task.model) ? { localGeneration: true } : {}) }, held: read.held };
  }
  async function vaultTaskBinding(ref) {
    if (!ref) return null;
    return lease.guard(() => readVaultTask(ref));
  }
  const refOf = binding => ({ vaultId: binding.vaultId, taskId: binding.taskId });
  const publicVaultTask = binding => ({ vaultId: binding.vaultId, taskId: binding.taskId, version: binding.version, label: binding.label, roles: [...binding.roles] });
  const stillHeld = held => { if (held && !held()) throw new RuntimeSetupRefused('vaultTask', VAULT_TASK_GONE); };
  // The task revision fence. Task edits reach the engine through its own task route, which never waits for runtime
  // setup, so a task read before a slow step (measuring, creating or saving a stage, verifying a prepared runtime,
  // writing the activation intent) can be stale by the time of the side effect. The fence reads the recorded task
  // again through main's task authority and refuses any difference or removal. The comparison, the synchronous
  // checks and the side effect `act(held)` (launch, or the switch) run in one continuation, so nothing queued can
  // land between them; its result (the switch's promise) is returned.
  async function fence(recorded, act, { guarded = true } = {}) {
    const ref = refOf(recorded);
    const fresh = guarded ? await vaultTaskBinding(ref) : await readVaultTask(ref);
    if (JSON.stringify(fresh.binding) !== JSON.stringify(recorded)) throw new RuntimeSetupRefused('taskChanged', VAULT_TASK_CHANGED);
    open(); requireRuntime(recorded.runtimeBinding); stillHeld(fresh.held);
    return act(fresh.held);
  }
  const checked = held => held;

  // `source` is what inspect was given: roles (with an optional catalogue task), or a vault task alone.
  async function compute(source) {
    const task = await taskBinding(source.taskOperationId);
    const vault = await vaultTaskBinding(source.vaultTask);
    const requested = vault ? vault.binding.roles : source.roles;
    if(task && JSON.stringify([...requested].sort()) !== JSON.stringify(Object.keys(task.requirements).sort())) throw new RuntimeSetupRefused('taskRoles', 'Preparation must use the captured task roles.');
    const values = settings();
    const local = requested.filter(role => vault?.binding.localGeneration || settingsDestination(values, role) === 'local');
    const elsewhere = Object.fromEntries(requested.filter(role => !local.includes(role)).map(role => [role, settingsDestination(values, role)]));
    const active = runtime.environmentState();
    const retained = runtime.selection?.kind === 'staged' ? runtime.selection.regularBytes ?? null : 0;
    const [computer, disk, { root, snapshot }] = await Promise.all([computerOf(), destinationOf(retained), inventory()]);
    // Compose the requested packages with the groups already in use. A new
    // task can add a capability without taking the previous ones away.
    const retainedGroups = local.length && current(active) ? active.groups : [];
    const plan = planMediaWellRuntime({ catalog, roles: local, destinations: Object.fromEntries(local.map(role => [role, { provider: 'local' }])), retainedGroups, inventory: snapshot, computer, disk });
    const settingsRevision = identity(Object.fromEntries(['inference_mode', ...ROLES.map(role => role + '_route')].map(key => [key, values?.[key] ?? null])));
    // What the person reviewed: every decision-relevant input, but not volatile readings.
    // Free space and memory pressure count only through the reasons they produce (a plan
    // that becomes blocked, or stops being blocked, has a different review identity).
    const review = identity({ contract: 'mediawell-runtime-review/1', catalog: plan.catalogId, groups: plan.groups, roles: plan.roles, inventory: snapshot.id,
      components: plan.components.map(c => ({ id: c.id, missing: c.missingNetworkBytes, reuse: c.verifiedReuse ? { relativePath: c.verifiedReuse.relativePath, bytes: c.verifiedReuse.regularBytes } : null })),
      reasons: plan.reasons.map(r => [r.code, r.severity, r.role ?? null]), computer: { os: computer.os, architecture: computer.architecture, osVersion: computer.osVersion, pythonAbi: computer.pythonAbi, backends: computer.backends, memoryBytes: computer.memoryBytes },
      disk: { destinationRootId: disk.destinationRootId, writable: disk.writable }, requested: [...requested].sort(), task, ...(vault ? { vaultTask: vault.binding } : {}), elsewhere, settingsRevision, active: active.identity, python: pythonId });
    return { source, task, vaultTask: vault?.binding ?? null, held: vault?.held ?? null, plan, review, requested: [...requested].sort(), elsewhere, local, root, active, computer, disk };
  }

  function store(entry) {
    const handle = randomBytes(16).toString('hex');
    plans.set(handle, { ...entry, createdAt: Date.now() });
    while (plans.size > MAX_PLANS) plans.delete(plans.keys().next().value);
    return view(handle, entry);
  }

  // Covered only by the current closure of those groups: a staged or bundled environment
  // whose artifacts differ from this catalogue's is not (an earlier full environment is
  // reused only while its lock is unchanged, so its groups stand).
  const current = active => active.kind === 'legacy-full' || (typeof active.identity === 'string' && active.identity === requiredIdentity(catalog, pythonId, active.groups));
  const covers = (active, groups) => groups.every(group => active.groups.includes(group)) && current(active);
  const wheels = plan => plan.components.filter(c => c.kind === 'wheel');
  function view(handle, { task, vaultTask, plan, review, elsewhere, active }) {
    const packages = wheels(plan);
    const uncertainties = [...new Set([...plan.reasons.filter(r => r.severity !== 'blocking').map(r => r.code), ...(vaultTask ? [TASK_CONSENT] : [])])].sort();
    const blocked = plan.reasons.filter(r => r.severity === 'blocking');
    const nothing = Object.keys(plan.roles).length === 0;
    const coveredNow = covers(active, plan.groups);
    return {
      ...(task ? {task:{operationId:task.operationId,catalogueIds:task.catalogueIds,destinations:task.destinations,requirements:task.requirements}} : {}), ...(vaultTask ? { vaultTask: publicVaultTask(vaultTask) } : {}), plan: handle, review, state: plan.state, ready: false,
      canBegin: !blocked.length && !nothing && !coveredNow,
      nothingToPrepare: nothing, alreadyActive: coveredNow,
      groups: plan.groups, active: { kind: active.kind, groups: active.groups },
      roles: { ...plan.roles, ...Object.fromEntries(Object.entries(elsewhere).map(([role, destination]) => [role, { provider: destination, state: 'settings-destination', note: 'Settings sends this role elsewhere; nothing is prepared for it here.' }])) },
      packages: {
        count: packages.length,
        downloadBytes: packages.reduce((n, c) => n + c.missingNetworkBytes, 0),
        reusedBytes: packages.filter(c => c.verifiedReuse).reduce((n, c) => n + c.downloadBytes, 0),
        archiveBytes: plan.stagingArchiveBytes,
        installedBytes: plan.additionalInstalledBytes,
        components: packages.map(c => ({ name: c.name, version: c.version, purpose: c.purpose, bytes: c.downloadBytes, state: c.inventoryState, reused: Boolean(c.verifiedReuse) })).sort((a, b) => a.name.localeCompare(b.name)),
      },
      models: Object.fromEntries(Object.entries(plan.modelInventory).map(([role, inventory]) => [role, { ...catalog.models[role], state: inventory.state, preparation: 'Downloaded separately after accepting its licence in Models.' }])),
      totals: { networkBytes: plan.networkBytes, additionalInstalledBytes: plan.additionalInstalledBytes, peakAdditionalBytes: plan.peakAdditionalBytes },
      destination: { label: 'MultiWell application support', writable: plan.reasons.every(r => r.code !== 'destination-not-writable') },
      memory: plan.memory,
      reasons: plan.reasons.map(r => ({ code: r.code, severity: r.severity, detail: r.detail, ...(r.role ? { role: r.role } : {}) })),
      acknowledge: uncertainties,
    };
  }

  async function inspect({ roles, taskOperationId, vaultTask }) { return store(await compute(vaultTask ? { vaultTask: refOf(vaultTask) } : { roles, taskOperationId })); }

  async function recheck({ plan }) {
    const entry = plans.get(plan);
    if (!entry) refuse('planUnknown');
    const fresh = await compute(entry.source);
    return { changed: fresh.review !== entry.review, ...store(fresh) };
  }

  // The preparation still working, if any. A run that has already saved its final state
  // is awaited (it is only finishing), so its result is never mistaken for a running job.
  async function runningJob() {
    for (const [id, active] of [...preparation.running]) {
      const record = await preparation.load(id).catch(() => null);
      if (record && !['queued', 'checking', 'downloading', 'measuring', 'installing', 'testing', 'recording'].includes(record.state)) { await active.promise.catch(() => {}); continue; }
      return id;
    }
    return null;
  }

  function launch(id, task = null) {
    open();
    if (task) { requireRuntime(task.runtimeBinding); launchedTasks.set(id, task.runtimeBinding); }
    void preparation.run(id).then(() => changed(), () => changed()).finally(() => launchedTasks.delete(id));
  }

  async function begin({ plan, review, acknowledge }) {
    const entry = plans.get(plan);
    if (!entry) refuse('planUnknown');
    if (await runningJob()) refuse('job');
    const fresh = await compute(entry.source);
    if (entry.review !== review || fresh.review !== review) {
      const next = store(fresh);
      throw new RuntimeSetupRefused('planChanged', SETUP_MESSAGES.planChanged, { plan: next });
    }
    const shown = view(plan, fresh);
    if (fresh.plan.reasons.some(r => r.severity === 'blocking')) refuse('blocked');
    if (shown.nothingToPrepare) refuse('nothing');
    if (shown.alreadyActive) refuse('covered');
    const given = [...new Set(acknowledge)].sort();
    if (given.length !== acknowledge.length || given.join() !== shown.acknowledge.join()) refuse('acknowledge');
    open();
    const artifacts = wheels(fresh.plan).map(c => ({ name: c.name, version: c.version, filename: c.filename, source: c.source, sha256: c.sha256, downloadBytes: c.downloadBytes, groups: c.groups,
      ...(c.verifiedReuse ? { reuse: { path: path.join(fresh.root.path, c.verifiedReuse.relativePath) } } : {}) }));
    const record = await preparation.create({ planId: fresh.plan.id, target: catalog.target, python: pythonId, groups: fresh.plan.groups, artifacts, acknowledged: given });
    record.roles = fresh.local;
    if(fresh.task) record.selectedTask = fresh.task;
    if(fresh.vaultTask) record.vaultTask = fresh.vaultTask;
    await preparation.save(record);
    // Shutdown began while the stage was being created: kept and resumable, never started.
    if (closed) {
      record.state = 'paused'; record.reason = 'MultiWell closed before this preparation started.';
      await preparation.save(record).catch(() => {});
      refuse('closed');
    }
    const bound = fresh.task ?? fresh.vaultTask;
    const start = () => { plans.delete(plan); launch(record.id, bound); };
    if (!bound) start();
    else {
      // A vault task launches inside its fence; a catalogue task after its runtime check.
      try { if (fresh.vaultTask) await fence(fresh.vaultTask, start); else { open(); requireRuntime(bound.runtimeBinding); start(); } }
      catch (error) { record.state = 'paused'; await preparation.save(record); throw error; }
    }
    return publicProgress(record);
  }

  async function job(id) {
    try { return await preparation.load(id); } catch { refuse('jobUnknown'); }
  }

  async function resume({ job: id }) {
    const record = await job(id);
    if(record.selectedTask) {
      const fresh = await taskBinding(record.selectedTask.operationId);
      if(JSON.stringify(fresh) !== JSON.stringify(record.selectedTask)) throw new RuntimeSetupRefused('taskChanged', 'The captured task changed. Review the same sources again.');
    }
    if (record.vaultTask) await fence(record.vaultTask, checked);
    const bound = record.selectedTask ?? record.vaultTask;
    if (!['paused', 'interrupted', 'failed'].includes(record.state)) refuse('notResumable');
    const busy = await runningJob();
    if (busy && busy !== id) refuse('job');
    // The pinned closure for these groups must still be the one being prepared.
    const current = catalog.artifacts.filter(a => a.kind === 'wheel' && a.groups.some(g => record.groups.includes(g)));
    if (environmentIdentity({ target: catalog.target, python: pythonId, artifacts: current }) !== record.identity) refuse('requirementsChanged');
    const values = settings();
    if ((record.roles || []).some(role => settingsDestination(values, role) !== 'local')) refuse('requirementsChanged');
    if (busy !== id) {
      open();
      // Queued before returning, so no caller reads the old paused state as the outcome.
      const before = { state: record.state, reason: record.reason ?? null, code: record.code ?? null };
      record.state = 'queued'; record.reason = null; record.code = null;
      await preparation.save(record);
      try {
        open();
        // The fence after the queued state was saved; it launches.
        if (record.vaultTask) await fence(record.vaultTask, () => launch(id, bound));
        else { open(); if (bound) requireRuntime(bound.runtimeBinding); launch(id, bound); }
      } catch (error) {
        Object.assign(record, before);
        await preparation.save(record);
        throw error;
      }
    }
    return publicProgress(record);
  }

  async function pause({ job: id }) { await job(id); preparation.pause(id); return publicProgress(await job(id)); }

  async function cancel({ job: id }) {
    const record = await job(id);
    if (['verified', 'active'].includes(record.state)) refuse('referenced');
    if(record.selectedTask || record.vaultTask) {
      preparation.pause(id);
      await preparation.running.get(id)?.promise.catch(() => {});
      const retained = await job(id);
      retained.state = 'cancelled'; retained.reason = 'Preparation cancelled; downloaded packages retained. No sources processed.';
      await preparation.save(retained);
      return {removed:false,retained:['downloaded packages']};
    }
    return preparation.cancel(id);
  }

  async function referenced(id) {
    const record = await environments.readRecord().catch(() => null);
    return [record?.active, record?.previous, record?.pending?.target].some(r => r?.kind === 'staged' && r.id === id) || runtime.selection?.id === id;
  }

  // Removes a preparation that is neither running, active nor the recorded previous one.
  async function discard({ job: id }) {
    const record = await job(id);
    if (await runningJob() === id) refuse('job');
    if (await referenced(id)) refuse('referenced');
    if (['verified', 'active'].includes(record.state)) {
      const receipt = JSON.parse(await readBounded(path.join(preparation.folder(id), 'environment.json'), 64 * 1024 * 1024).catch(() => 'null'));
      if (!validReceipt(receipt, id) || await verifyTree(path.join(preparation.folder(id), 'environment'), receipt.files)) {
        record.state = 'retained'; record.reason = 'MultiWell kept a prepared runtime that changed.';
        await preparation.save(record);
        return { removed: false, retained: ['environment'] };
      }
      record.state = 'retired';
      await preparation.save(record);
    }
    return preparation.discard(id);
  }

  async function activate({ job: id }) {
    if (await runningJob()) refuse('job');
    const record = await job(id);
    if (record.state !== 'verified') refuse('notVerified');
    if (record.selectedTask) {
      const fresh = await taskBinding(record.selectedTask.operationId);
      if (JSON.stringify(fresh) !== JSON.stringify(record.selectedTask)) refuse('planChanged');
    }
    const early = record.vaultTask ? await fence(record.vaultTask, checked) : null;
    const bound = record.selectedTask ?? record.vaultTask;
    const target = await environments.staged(id, { full: true });
    if (target.problem || target.identity !== record.identity) refuse('changed');
    const outcome = await lease.exclusive(async () => {
      open();
      if (bound) { requireRuntime(bound.runtimeBinding); stillHeld(early); }
      // An older prepared job must not displace capabilities activated since its review.
      const active = runtime.environmentState();
      if (current(active) && !covers(target, active.groups)) refuse('requirementsChanged');
      activating = true;
      try {
        const previous = runtime.selection;
        const before = await environments.readRecord().catch(() => null);
        const base = before && !before.damaged ? before : {};
        const startedAt = new Date().toISOString();
        // Intent first: until confirmed, the recorded active environment stays the current one.
        await environments.writeRecord({ ...base, active: reference(previous), previous: base.previous ?? null, pending: { target: reference(target), at: startedAt } });
        try {
          // The fence after verification and the intent write (inside the exclusive boundary, so not leased again);
          // it starts the switch.
          const switching = () => runtime.activateEnvironment(target, { beforeSwitch });
          if (record.vaultTask) await fence(record.vaultTask, switching, { guarded: false });
          else { open(); if (bound) requireRuntime(bound.runtimeBinding); await switching(); }
        }
        catch (error) {
          const taskChanged = error instanceof RuntimeSetupRefused && ['taskChanged', 'vaultTask', 'taskRoles'].includes(error.code);
          const reason = taskChanged ? 'task-changed' : error?.code === 'ENGINE_STOP_FAILED' ? 'engine-stop' : error?.code === 'closed' ? 'closing' : 'busy';
          const after = await environments.readRecord().catch(() => null);
          await environments.writeRecord({ ...(after && !after.damaged ? after : base), pending: null, receipts: [...(after?.receipts || []), { at: new Date().toISOString(), event: 'activation-refused', target: reference(target), reason }] }).catch(() => {});
          if (taskChanged) throw error;
          if (reason === 'engine-stop') refuse('engineStop');
          refuse(reason === 'closing' ? 'closed' : 'busy');
        }
        const running = runtime.selection, ready = runtime.state.status === 'ready';
        if (running?.id === target.id && ready) {
          let durable = true;
          try {
            const after = await environments.readRecord();
            await environments.writeRecord({ ...after, active: reference(target), previous: reference(previous), pending: null, receipts: [...(after.receipts || []), { at: new Date().toISOString(), event: 'activated', from: reference(previous), to: reference(target) }] });
          } catch { durable = false; }
          record.state = 'active';
          await preparation.save(record).catch(() => {});
          // The superseded prepared runtime stays verified on disk as the recorded previous one.
          if (previous?.kind === 'staged') {
            const prior = await preparation.load(previous.id).catch(() => null);
            if (prior?.state === 'active') { prior.state = 'verified'; await preparation.save(prior).catch(() => {}); }
          }
          return { outcome: durable ? 'activated' : 'activated-unrecorded', running: reference(target), detail: durable ? 'The prepared runtime is running.' : 'The prepared runtime is running, but its record could not be saved; the previous runtime starts next time.' };
        }
        record.state = 'failed'; record.code = 'start-failed'; record.reason = 'The prepared runtime did not start. The previous runtime was restored and this one was kept.';
        await preparation.save(record).catch(() => {});
        if (running && running.id !== target.id && ready) return { outcome: 'recovered', running: reference(running), detail: record.reason };
        return { outcome: 'failed', running: running ? reference(running) : null, detail: 'Neither the prepared nor the previous runtime started. Choose Retry; your library was not changed.' };
      } finally { activating = false; }
    });
    lastOutcome = { ...outcome, at: new Date().toISOString(), job: id };
    void changed();
    return lastOutcome;
  }

  async function state() {
    const record = await environments.readRecord().catch(() => null);
    const jobs = (await preparation.list()).filter(r => r.format).map(publicProgress).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 10);
    return { active: runtime.environmentState(), running: [...preparation.running.keys()][0] ?? null, jobs, lastOutcome,
      receipts: (record && !record.damaged ? record.receipts || [] : []).slice(-5).map(r => ({ at: r.at, event: r.event })), pendingActivation: Boolean(record?.pending) };
  }

  const operations = { state, inspect, recheck, begin, pause, resume, cancel, discard, activate };
  const LIFECYCLE = new Set(['begin', 'resume', 'cancel', 'discard', 'activate']);
  let admitted = false, closing = null;
  const inFlight = new Set();
  async function dispatch(request) {
    const value = validated(request);
    if (closed && !['state', 'pause'].includes(value.operation)) refuse('closed');
    // Taken synchronously, before this call's first await (see the header).
    const exclusive = LIFECYCLE.has(value.operation);
    if (exclusive && admitted) refuse('lifecycle');
    if (exclusive) admitted = true;
    const work = (async () => {
      try { return await operations[value.operation](value); }
      catch (error) {
        if (error instanceof PreparationFailed) throw new RuntimeSetupRefused(error.code, error.message);
        throw error;
      } finally { if (exclusive) admitted = false; }
    })();
    inFlight.add(work);
    try { return await work; } finally { inFlight.delete(work); }
  }

  // See the header. Every call returns the same settlement.
  function close() {
    closed = true;
    preparation.off('progress', onProgress);
    if (runtime.off) runtime.off('state', onRuntimeState);
    else runtime.removeListener?.('state', onRuntimeState);
    closing ??= (async () => {
      const pauseAll = () => { for (const id of preparation.running.keys()) preparation.pause(id); };
      pauseAll();
      await Promise.allSettled([...inFlight]);
      pauseAll();
      await Promise.allSettled([...preparation.running.values()].map(j => j.promise));
      await Promise.allSettled([...notifications]);
    })();
    return closing;
  }

  // For the window and CLI: a refusal arrives as a value with its code (and, for
  // planChanged, the fresh plan), because IPC and the content socket keep only messages.
  async function respond(request) {
    try { return await dispatch(request); }
    catch (error) {
      if (error instanceof RuntimeSetupRefused) return { refused: { code: error.code, message: error.message, ...(error.detail?.plan ? { plan: error.detail.plan } : {}) } };
      throw error;
    }
  }

  return {
    dispatch, respond, lease, on: (name, listener) => events.on(name, listener), off: (name, listener) => events.off(name, listener),
    close,
    preparation,
  };
}
