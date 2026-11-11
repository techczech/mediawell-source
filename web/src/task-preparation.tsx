// Prepare exactly what one vault task needs (contracts `task:needs`, `searchable:setup`, `models:missing`; C2, C3).
// The window names a vault and a saved task and nothing else: main reads that task itself, derives the package roles
// from its model, and plans them (desktop/mediawell-runtime-setup.mjs, `inspectVaultTask`). What is shown is the
// plan's own numbers: exact download bytes, and space that is not known yet said to be not known. Nothing starts
// until the person ticks every acknowledgement the plan lists and presses the one button; the prepared packages are
// used only when they press Use, and the task itself runs only when they press Run. Model files are not part of
// this: they keep their own licence and download in Settings → Models.
import { useEffect, useRef, useState } from 'react';
import type { ActivationOutcome, JobProgress, PlanView, Refused, SetupState } from '../../desktop/mediawell-runtime-setup.mjs';
import type { TaskSpec } from './tasks-api';

/** The whole-vault task Make searchable runs (rag_worker/task_embedding.task_spec): the engine finds it by its output
 * and scope, so saving it before its first run lets its packages be prepared. Saving it runs nothing. */
export const SEARCH_TASK: TaskSpec = { name: 'Make searchable', instruction: 'Put every item in this vault into its search index.', model: { source: 'multiwell', id: 'embedding' },
  output: { kind: 'embedding' }, scope: { type: 'vault' }, review: false, schedule: 'manual' };

const PREPARING = ['queued', 'checking', 'downloading', 'measuring', 'installing', 'testing', 'recording'];
/** A preparation in one of these states is no longer this task's way forward. */
const OVER = ['cancelled', 'retired', 'retained', 'active'];

/** Exact bytes, with a rounded size beside them for reading. */
export const bytesWords = (bytes: number) => {
  const exact = `${bytes.toLocaleString('en-GB')} bytes`;
  if (bytes < 1e6) return exact;
  return `${bytes < 1e9 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e9).toFixed(2)} GB`} (${exact})`;
};
const knownWords = (total: { exact: number | null } | undefined, unknown: string) => total?.exact == null ? unknown : bytesWords(total.exact);

/** What each acknowledgement asks, in the person's words. The engine's own detail is used for any other code. */
export const ACKNOWLEDGE_WORDS: Record<string, string> = {
  'prepare-for-task': 'Download and install these packages for this task.',
  'memory-unqualified': 'Whether this Mac has enough memory to run the model has not been tested.',
  'model-manifest-unknown': 'The model files have no confirmed size here; they download separately in Settings.',
  'installed-size-unknown': 'The space the packages take once installed is not known until they are installed.',
  'peak-size-unknown': 'The most space needed while installing is not known until they are installed.',
  'disk-free-unknown': 'Free space on this Mac has not been measured yet.',
  'bundled-manifest-unknown': 'Not every file of MultiWell’s own bundled engine has been checked by its hash.',
};
const STATE_WORDS: Record<string, string> = {
  queued: 'waiting to start', checking: 'checking what is already here', downloading: 'downloading', measuring: 'measuring the space it needs',
  installing: 'installing', testing: 'testing the installed packages', recording: 'recording what was installed',
  paused: 'paused', interrupted: 'interrupted', failed: 'stopped with a problem', verified: 'ready to use',
};

type Bridge = NonNullable<NonNullable<Window['archiveDesktop']>['runtimeSetup']>;
const setupBridge = (): Bridge | undefined => typeof window === 'undefined' ? undefined : window.archiveDesktop?.runtimeSetup;
/** Whether this copy of MultiWell can prepare a vault task's packages from the task view. */
export const preparationAvailable = () => !!setupBridge()?.inspectVaultTask;
const refused = (value: unknown): value is Refused => !!value && typeof value === 'object' && 'refused' in value;

/** Prepares the packages one saved vault task needs. `needed`: the task's model is MultiWell's own and its packages
 * are not ready. `changed`: the form differs from the saved task, so a review would not be of what is shown.
 * `save` saves the form as the task (it runs nothing) and gives its id. Renders nothing when there is nothing to
 * prepare and no preparation of this task is under way. */
export function TaskPreparation({ vault, taskId, needed, changed, save, onActivated }: {
  vault: string; taskId: string | null; needed: boolean; changed: boolean; save: () => Promise<{ id: string }>; onActivated: () => void;
}) {
  const bridge = setupBridge();
  const [plan, setPlan] = useState<PlanView | null>(null), [ack, setAck] = useState<string[]>([]);
  const [job, setJob] = useState<JobProgress | null>(null), [done, setDone] = useState('');
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [uncertain, setUncertain] = useState(false);
  const alive = useRef(true), lock = useRef(false), bound = useRef(taskId), followed = useRef<string | null>(null), finished = useRef(new Set<string>());
  bound.current = taskId; followed.current = job?.job ?? null;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const mine = (value: JobProgress) => value.vaultTask?.vaultId === vault && value.vaultTask.taskId === bound.current;
  /** An activation of this task's preparation finished: the job is done with, Run is offered, readiness is read again. */
  const complete = (id: string, outcome: SetupState['lastOutcome'] | ActivationOutcome | null) => {
    setJob(null); setPlan(null); setAck([]); setUncertain(false);   // a completed activation settles any lost reply
    if (finished.current.has(id)) return;
    finished.current.add(id);
    setDone(`The prepared packages are in use.${outcome?.outcome === 'activated-unrecorded' ? ` ${outcome.detail}` : ''} Run the task when you are ready; nothing runs on its own.`);
    onActivated();
  };
  /** The page's state, from the setup state alone: this task's preparation (the followed one, or its latest still
   * going) replaces any plan it was begun from, so only that preparation's own controls are offered; one that became
   * active completes the activation. Returns the preparation found, if any. */
  const reconcile = (state: SetupState, id: string | null = followed.current) => {
    const found = id ? state.jobs.find(value => value.job === id) : state.jobs.find(value => mine(value) && !OVER.includes(value.state));
    if (!found || !mine(found)) return null;
    setPlan(null); setAck([]);
    if (found.state === 'active') complete(found.job, state.lastOutcome?.job === found.job ? state.lastOutcome : null);
    else setJob(found);
    return found;
  };

  // A preparation already under way for this task is shown again, and followed while it runs.
  useEffect(() => {
    if (!bridge || !taskId) return;
    let current = true;
    void bridge.state().then(state => { if (current && alive.current && !refused(state)) reconcile(state); }, () => {});
    const stop = bridge.onChanged(state => { if (current && alive.current && (followed.current || state.jobs.some(value => mine(value) && PREPARING.includes(value.state)))) reconcile(state); });
    return () => { current = false; stop(); };
  }, [bridge, vault, taskId]); // eslint-disable-line react-hooks/exhaustive-deps
  // A review is of the saved task as it was: editing the form drops it.
  useEffect(() => { if (changed) { setPlan(null); setAck([]); } }, [changed]);

  const api = bridge;
  if (!api?.inspectVaultTask || !needed && !plan && !job && !done) return null;
  const inspect = api.inspectVaultTask.bind(api);

  const step = async (work: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setMessage('');
    try { await work(); } catch (error) { if (alive.current) setMessage(error instanceof Error ? error.message : 'MultiWell could not do that. Nothing was started.'); }
    finally { lock.current = false; if (alive.current) setBusy(false); }
  };
  /** A change whose reply was lost is checked by reading the state, never by asking again. */
  const changing = async <T,>(work: () => Promise<T | Refused>): Promise<T | null> => {
    let value: T | Refused;
    try { value = await work(); }
    catch { if (alive.current) setUncertain(true); throw new Error('The reply was lost. Check the preparation before doing anything else; nothing was asked again.'); }
    if (refused(value)) {
      if (value.refused.plan) { setPlan(value.refused.plan); setAck([]); }
      throw new Error(value.refused.message);
    }
    return value;
  };

  const review = () => step(async () => {
    const task = changed || !taskId ? await save() : { id: taskId };
    bound.current = task.id;
    const value = await inspect(vault, task.id);
    if (!alive.current) return;
    if (refused(value)) throw new Error(value.refused.message);
    if (value.vaultTask?.vaultId !== vault || value.vaultTask.taskId !== task.id) throw new Error('The plan is not for this task. Nothing was started.');
    setPlan(value); setAck([]); setDone('');
  });
  const begin = (shown: PlanView) => step(async () => {
    const next = await changing(() => api.begin(shown.plan, shown.review, ack));
    if (!alive.current || !next) return;
    if (!mine(next)) throw new Error('The preparation is not for this task.');
    setJob(next); setPlan(null);
  });
  // After a lost reply: what happened is read from the state, and nothing is asked again.
  const check = () => step(async () => {
    const state = await api.state();
    if (!alive.current) return;
    if (refused(state)) throw new Error(state.refused.message);
    // A pending intent alone is not a switch still under way: main keeps it when an activation finished but its
    // record could not be saved (`activated-unrecorded`). This preparation saved active, with its own prepared
    // environment running, is a finished activation and is completed first.
    const id = followed.current, seen = id ? state.jobs.find(value => value.job === id) : state.jobs.find(value => mine(value) && !OVER.includes(value.state));
    const switched = !!seen && mine(seen) && seen.state === 'active' && state.active.kind === 'staged' && state.active.environment === seen.job;
    if (state.pendingActivation && !switched) throw new Error('MultiWell is still switching to the prepared packages. Check again in a moment.');
    const found = reconcile(state);
    setUncertain(false);
    if (!found && !job) { setPlan(null); setAck([]); setMessage('No preparation of this task was started. Review what it needs again before starting.'); }
  });
  const lifecycle = (action: 'pause' | 'resume' | 'cancel') => step(async () => {
    if (!job) return;
    await changing<unknown>(() => api[action](job.job));
    const state = await api.state();
    if (alive.current && !refused(state)) { const found = reconcile(state, job.job); if (action === 'cancel' || found && OVER.includes(found.state) && found.state !== 'active') setJob(null); }
    if (alive.current && action === 'cancel') setMessage('Preparation cancelled. What was downloaded is kept, so a new review can use it. Nothing ran.');
  });
  const activate = () => step(async () => {
    if (!job) return;
    const outcome = await changing<ActivationOutcome>(() => api.activate(job.job));
    if (!alive.current || !outcome) return;
    if (outcome.outcome === 'activated' || outcome.outcome === 'activated-unrecorded') complete(job.job, outcome);
    else setMessage(outcome.detail);
  });

  const missing = plan ? plan.acknowledge.filter(code => !ack.includes(code)) : [];
  const blocking = plan ? plan.reasons.filter(reason => reason.severity === 'blocking') : [];
  return <div className="pt-prepare" data-preparation={done ? 'done' : job ? job.state : plan ? 'review' : 'offer'}>
    {done && <div className="pt-notice" role="status">{done}</div>}
    {!plan && !job && !done && <>
      <p>MultiWell can download and install the packages this task needs. You see exactly what they are, and their size, before anything is downloaded.</p>
      <button type="button" className="vs-btn" disabled={busy || uncertain} onClick={() => void review()}>Review what this task needs</button>
      {changed && <small>Reviewing saves the task as shown first. Saving runs nothing.</small>}
    </>}
    {plan && !job && <section className="pt-prepare-plan" aria-label="What preparing this task downloads">
      <h4>Packages for this task</h4>
      {plan.nothingToPrepare || plan.alreadyActive
        ? <p>{plan.alreadyActive ? 'The running engine already has these packages.' : 'This task needs no packages beyond what MultiWell already has.'} What remains is in Settings → Models.</p>
        : <>
          <p data-download>To download: <b>{bytesWords(plan.packages.downloadBytes)}</b>, exact, for {plan.packages.count === 1 ? '1 package' : `${plan.packages.count} packages`}.{plan.packages.reusedBytes > 0 && ` Already here and checked: ${bytesWords(plan.packages.reusedBytes)}.`}</p>
          <p>Space once installed: {knownWords(plan.packages.installedBytes, 'not known until they are installed')}. Most space needed while installing: {knownWords(plan.totals.peakAdditionalBytes, 'not known until they are installed')}.</p>
          <p>Where: {plan.destination.label}. Downloads come only from the pinned sources and each file is checked against its pinned hash.</p>
          <details><summary>Which packages</summary><ul>{plan.packages.components.map(item => <li key={item.name}>{item.name} {item.version} · {bytesWords(item.bytes)}{item.reused ? ' · already here' : ''}</li>)}</ul></details>
        </>}
      {blocking.map(reason => <p role="alert" key={reason.code}>{reason.detail}</p>)}
      <p>Model files are separate: they download only after you accept their licence in Settings → Models.</p>
      {plan.canBegin && <fieldset className="pt-prepare-ack"><legend>Before anything is downloaded</legend>
        {plan.acknowledge.map(code => <label key={code} className="pt-check"><input type="checkbox" checked={ack.includes(code)} onChange={() => setAck(values => values.includes(code) ? values.filter(value => value !== code) : [...values, code])} /> {ACKNOWLEDGE_WORDS[code] ?? plan.reasons.find(reason => reason.code === code)?.detail ?? code}</label>)}
      </fieldset>}
      <div className="pt-actions">
        {plan.canBegin && <button type="button" className="vs-btn pri" disabled={busy || uncertain || missing.length > 0} onClick={() => void begin(plan)}>Download and install for this task</button>}
        <button type="button" className="vs-btn" disabled={busy} onClick={() => { setPlan(null); setAck([]); }}>Not now</button>
      </div>
      {plan.canBegin && missing.length > 0 && <small>Tick each point to continue. Nothing has been downloaded.</small>}
    </section>}
    {job && <section className="pt-prepare-job" aria-label="Preparing this task's packages" role="status">
      <p>Packages for this task: <b>{STATE_WORDS[job.state] ?? job.state}</b>. {job.packages.verified} of {job.packages.total} checked{job.packages.bytes != null && job.packages.verifiedBytes != null ? ` (${bytesWords(job.packages.verifiedBytes)} of ${bytesWords(job.packages.bytes)})` : ''}.</p>
      {job.reason && <p>{job.reason}</p>}
      {job.state === 'verified' && <p>Using them restarts MultiWell’s engine once no other work is running. The task does not run until you press Run.</p>}
      <div className="pt-actions">
        {job.state === 'verified' && <button type="button" className="vs-btn pri" disabled={busy || uncertain} onClick={() => void activate()}>Use the prepared packages</button>}
        {PREPARING.includes(job.state) && <button type="button" className="vs-btn" disabled={busy || uncertain} onClick={() => void lifecycle('pause')}>Pause</button>}
        {['paused', 'interrupted', 'failed'].includes(job.state) && <button type="button" className="vs-btn" disabled={busy || uncertain} onClick={() => void lifecycle('resume')}>Resume</button>}
        {job.state !== 'verified' && <button type="button" className="vs-btn" disabled={busy || uncertain} onClick={() => void lifecycle('cancel')}>Cancel and keep downloads</button>}
      </div>
    </section>}
    {uncertain && <button type="button" className="vs-btn" disabled={busy} onClick={() => void check()}>Check the preparation</button>}
    {message && <p role="alert">{message}</p>}
  </div>;
}
