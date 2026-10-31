// Pure types, wording and derivations for the Processing setup panel. No React, no bridge
// calls: the backend contract is desktop/mediawell-runtime-setup.d.mts and is imported, not
// redeclared. Every figure shown comes from a backend value; an unknown stays unknown.
import type { ActivationOutcome, ByteTotal, EnvironmentKind, Group, JobProgress, JobState, PlanView, Reason, Refused, Role, RuntimeSetupBridge, SetupState } from '../../desktop/mediawell-runtime-setup.mjs';
export type { ActivationOutcome, ByteTotal, EnvironmentKind, Group, JobProgress, JobState, PlanView, Reason, Refused, Role, RuntimeSetupBridge, SetupState };

export const ROLES: Role[] = ['embedding', 'transcription', 'generation'];
export const ROLE_TEXT: Record<Role, { label: string; purpose: string }> = {
  embedding: { label: 'Search', purpose: 'Find text and image evidence' },
  transcription: { label: 'Speech transcription', purpose: 'Turn audio and video into timed text' },
  generation: { label: 'Answers and summaries', purpose: 'Write answers from the evidence you select' },
};
export const DEFAULT_ROLES: Role[] = ['embedding', 'transcription'];

export const isRefused = (value: unknown): value is Refused => !!value && typeof value === 'object' && 'refused' in value;

/** Jobs whose work is happening now. Pause is allowed; nothing else may start. */
export const RUNNING: JobState[] = ['queued', 'checking', 'downloading', 'measuring', 'installing', 'testing', 'recording'];
/** Jobs that need a person's decision. Cancelled and replaced preparations are history. */
const OPEN: JobState[] = [...RUNNING, 'paused', 'interrupted', 'failed', 'retained', 'verified'];
export const isRunning = (job: JobProgress) => RUNNING.includes(job.state);

export const STATE_TEXT: Record<JobState, string> = {
  queued: 'Waiting to start', checking: 'Checking files', downloading: 'Downloading packages', measuring: 'Measuring disk space',
  installing: 'Installing packages', testing: 'Testing the installation', recording: 'Recording the result',
  verified: 'Prepared and verified', active: 'Running now', paused: 'Paused', interrupted: 'Interrupted',
  failed: 'Stopped with a problem', cancelled: 'Cancelled', retained: 'Kept for you to inspect', retired: 'Replaced',
};

/** Preparations to show: unfinished ones, plus the one the engine is running now. */
export function visibleJobs(setup: SetupState | null): JobProgress[] {
  if (!setup) return [];
  const runningId = setup.active.environment;
  return setup.jobs.filter(job => OPEN.includes(job.state) || job.state === 'active' && !!runningId);
}

// ---- bytes -------------------------------------------------------------------------------

const grouped = (n: number) => n.toLocaleString('en-GB');
/** Decimal units, as elsewhere in the app. */
export function formatBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${Math.round(n / 1e3)} kB`;
  return `${n} bytes`;
}
export const exactBytes = (n: number) => `${grouped(n)} bytes`;
/** A figure that may be unknown: never zero, never presented as exact when it is not. */
export function totalText(total: ByteTotal | null | undefined): { text: string; exact: boolean } {
  if (!total) return { text: 'Unknown', exact: false };
  if (total.exact !== null) return { text: formatBytes(total.exact), exact: true };
  return { text: total.knownLowerBound > 0 ? `Unknown (at least ${formatBytes(total.knownLowerBound)} is known)` : 'Unknown', exact: false };
}
export const approximate = (n: number | null) => n === null ? 'Size not recorded' : `About ${formatBytes(n)} (catalogue estimate)`;

// ---- wording -----------------------------------------------------------------------------

export const PROVIDER_TEXT: Record<string, string> = { local: 'This Mac', worker: 'Your matching worker', ollama: 'Your Ollama server' };
export const provider = (id: string | undefined) => (id && PROVIDER_TEXT[id]) || 'A destination chosen in Settings';

type Copy = { title: string; body: string };
/** Uncertainties the person must acknowledge before preparation starts. */
const ACK_TEXT: Record<string, Copy> = {
  'memory-unqualified': { title: 'Memory fit is not confirmed', body: 'MultiWell has not measured how much memory these local tasks need. Your Mac’s total memory is shown for information; it does not show that these tasks will run well. They may be slow or stop on a Mac with less memory.' },
  'model-manifest-unknown': { title: 'Model file sizes are estimates', body: 'The pinned model files are not all recorded with an exact size and checksum, so model sizes are catalogue estimates. This step does not download model files.' },
  'installed-size-unknown': { title: 'Installed size is not measured', body: 'The space these packages take once unpacked has not been measured, so it shows as Unknown. MultiWell measures it during preparation and stops if there is not enough room.' },
  'peak-size-unknown': { title: 'Peak disk use is not fully known', body: 'The most space needed at one moment (downloads, unpacking and temporary files) is not fully known. MultiWell checks free space again before it installs.' },
  'disk-free-unknown': { title: 'Free space has not been measured', body: 'MultiWell could not read how much free space the destination has. It checks again before downloading and before installing.' },
  'bundled-manifest-unknown': { title: 'Included engine files are not individually listed', body: 'The files bundled inside the app are not recorded one by one in this release, so MultiWell cannot compare them against a list before preparing.' },
};
/** Hard blockers: what they mean and what the person can do. No automatic fallback. */
const BLOCK_TEXT: Record<string, Copy & { server?: boolean }> = {
  'unsupported-client': { title: 'This Mac cannot prepare these packages', body: 'Local processing packages need an Apple silicon Mac on a recent macOS. Your library, saved research and original files are unaffected.', server: true },
  'destination-not-writable': { title: 'MultiWell cannot write to its preparation folder', body: 'MultiWell checks a private folder for this work and could not write to it. Check again; if it persists, restart MultiWell.' },
  'inventory-stale': { title: 'The file check is out of date', body: 'The check of existing files belongs to a different package list. Check again.' },
  'role-contract-missing': { title: 'This task’s packages are not pinned in this release', body: 'This version of MultiWell has no pinned package list for this task, so it cannot prepare it.', server: true },
  'backend-unavailable': { title: 'This Mac lacks a capability the task needs', body: 'The processing backend this task relies on was not found on this Mac.', server: true },
  'bundled-artifact-unavailable': { title: 'Included engine files could not be verified', body: 'The files bundled in the app could not be matched exactly, so MultiWell will not prepare packages on top of them. Reinstalling MultiWell may be needed.' },
  'disk-insufficient': { title: 'Not enough free space', body: 'Free space is below even the smallest amount this plan is known to need. Free some space on the disk that holds MultiWell’s data, then check again.', server: true },
  'remote-unverified': { title: 'The chosen server is not verified', body: 'Settings sends this task to a server MultiWell has not verified. Open Settings to review it.', server: true },
};
export const ackCopy = (code: string, detail: string): Copy => ACK_TEXT[code] ?? { title: 'Something is not established', body: detail };
export const blockCopy = (code: string, detail: string): Copy & { server?: boolean } => BLOCK_TEXT[code] ?? { title: 'This plan cannot start', body: detail };

export interface Issue { code: string; roles: Role[]; detail: string }
/** One entry per code, listing the tasks it applies to. */
export function issues(plan: PlanView, severity: Reason['severity']): Issue[] {
  const map = new Map<string, Issue>();
  for (const reason of plan.reasons.filter(r => r.severity === severity)) {
    const entry = map.get(reason.code) ?? { code: reason.code, roles: [], detail: reason.detail };
    if (reason.role && !entry.roles.includes(reason.role)) entry.roles.push(reason.role);
    map.set(reason.code, entry);
  }
  return [...map.values()];
}

/** The plan is reviewable: it can start, or it explains exactly why not. */
export type PlanKind = 'start' | 'blocked' | 'nothing' | 'covered';
export function planKind(plan: PlanView): PlanKind {
  if (plan.alreadyActive) return 'covered';
  if (plan.nothingToPrepare) return 'nothing';
  return plan.canBegin ? 'start' : 'blocked';
}

export function canBegin(plan: PlanView | null, acknowledged: string[], hasRunning: boolean): boolean {
  return !!plan && plan.canBegin && !hasRunning && plan.acknowledge.every(code => acknowledged.includes(code));
}

export function activationText(outcome: ActivationOutcome): { title: string; body: string; ok: boolean } {
  switch (outcome.outcome) {
    case 'activated': return { ok: true, title: 'The prepared packages are now running', body: 'The library engine restarted with the new packages. Your library, originals and saved research were not changed. Models are still separate: prepare them next.' };
    case 'activated-unrecorded': return { ok: true, title: 'The prepared packages are running, but not recorded', body: 'The packages are running now. MultiWell could not save the record of the switch, so the previous runtime starts next time you open MultiWell. Prepare again then.' };
    case 'recovered': return { ok: false, title: 'The new packages did not start; your previous runtime is running', body: 'MultiWell restored the runtime that worked before. The prepared packages were kept. Your library was not changed.' };
    default: return { ok: false, title: 'Neither runtime started', body: 'Your library and original files were not changed. The preparation is kept for you to check again.' };
  }
}

export const GROUP_TEXT: Record<Group, string> = { base: 'Basic engine', local_search: 'Search packages', local_speech: 'Speech packages', local_generation: 'Answer packages' };
export const groupsText = (groups: Group[]) => groups.filter(g => g !== 'base').map(g => GROUP_TEXT[g] ?? g).join(', ') || GROUP_TEXT.base;
/** Model status as the engine's Models page reports it; a plan never says a model is ready. */
export const MODEL_STATUS_TEXT: Record<string, string> = { absent: 'Not downloaded', downloading: 'Downloading', ready: 'Ready on this Mac', error: 'Download failed' };
/** Inventory state of a component or model file, in plain words. */
export function componentState(state: string, reused: boolean): string {
  if (reused) return 'Verified copy already on this Mac — reused, no download';
  if (state === 'incompatible' || state === 'changed') return 'A copy was found but does not match, so it will not be used — to download';
  return 'To download';
}

/** The setup inventory is narrower than the engine model store and cannot establish absence from the Mac. */
export function modelInventoryText(state: string): string {
  const states: Record<string, string> = {
    compatible: 'Matching files verified in the setup inventory; check Models for readiness',
    checking: 'Verification not complete in the setup inventory',
    found: 'Files found in the setup inventory; compatibility not yet verified',
    partial: 'Only some matching files found in the setup inventory',
    changed: 'Files changed; the setup inventory cannot verify them',
    incompatible: 'Files in the setup inventory do not match this plan',
    absent: 'No matching files in the setup inventory; check Models for download and readiness',
  };
  return states[state] ?? 'Model verification is not established in the setup inventory';
}
