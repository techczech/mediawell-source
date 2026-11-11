// The Process view `blocker` (contract `blocker`, states active, none, unknown and queued; check C4): the blocked
// task on one side, the job holding the worker on the other, and only the actions each state makes safe.
// Everything about the job comes from main's reading of the engine (`SearchReadiness.blocker`): its task, its vault's
// name, its counts and when its worker last wrote. Nothing here guesses a cause or a time that was not reported.
import { useState } from 'react';
import type { ModelWork } from './models-session';
import type { PausedJob, ProcessView } from './process-worklist';
import { jobName } from './process-work-line';
import { count, noun, type Blocker, type SearchReadiness } from './tasks-api';
import './process-blocker.css';

export type BlockerState = 'loading' | 'unknown' | 'queued' | 'active' | 'none';

/** Which of the drawn states this is. A failed read is unknown, whatever an earlier read said. Whether Make searchable
 * is queued comes from the engine's own `searchRun` (the whole-vault task), never from other embedding tasks. */
export function blockerState(work: Pick<ModelWork, 'plan' | 'planError'>): { state: BlockerState; blocker: Blocker | null; queued: SearchReadiness['searchRun'] } {
  const queued = work.plan?.searchRun?.state === 'queued' ? work.plan.searchRun : null;
  if (work.planError) return { state: 'unknown', blocker: null, queued };
  if (!work.plan) return { state: 'loading', blocker: null, queued };
  const blocker = work.plan.blocker ?? null;
  return { state: queued ? 'queued' : blocker ? 'active' : 'none', blocker, queued };
}

export { jobName };
/** When its worker last wrote, in this Mac's time; unknown stays unknown. */
export function updatedWords(at: string | null | undefined): string {
  const when = at ? new Date(at) : null;
  if (!when || Number.isNaN(when.getTime())) return 'Last update unavailable.';
  const time = when.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const today = when.toDateString() === new Date().toDateString();
  return `Last update: ${today ? time : `${when.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${time}`}.`;
}

export function BlockerView({ vault, vaultName, work, go, back, onOpenVault }: {
  vault: string; vaultName: string; work: ModelWork; go: (view: ProcessView) => void; back: () => void;
  /** Open another vault's Process, where its job is shown. */
  onOpenVault?: (vaultId: string) => void;
}) {
  const { state, blocker, queued } = blockerState(work);
  const plan = work.plan;
  const items = plan?.coverage?.total.items ?? plan?.items;
  const here = blocker?.vaultId === vault;
  const where = blocker?.vaultId ? `${here ? vaultName : blocker.vaultName ?? 'another vault'} · this Mac` : 'This Mac';
  const acting = !!work.busy;
  // The job as it was when its pause was asked for: recovery (state `blocking`) names it without reading it again.
  const [paused, setPaused] = useState<PausedJob | null>(null);
  const pause = () => { const asked = blocker; void work.pauseBlocking().then(answer => { if (answer && asked) setPaused({ name: jobName(asked), vaultName: answer.vaultName, completed: asked.completed, queued: asked.queued, paused: answer.state === 'paused' }); }); };
  const showJob = () => {
    if (!blocker) return;
    if (here) {
      const task = work.tasks.find(entry => entry.lastRun?.runId === blocker.runId);
      go({ at: 'running', taskId: task?.id, runId: blocker.runId ?? undefined });
    } else if (blocker.vaultId) onOpenVault?.(blocker.vaultId);
    else if (blocker.operation === 'download') void window.archiveDesktop?.openSettings?.('models');
  };
  const canShow = !!blocker && (here || (!!blocker.vaultId && !!onOpenVault) || blocker.operation === 'download');
  const canPause = !!blocker && blocker.operation === 'task' && !!blocker.vaultId && blocker.state !== 'pausing';
  const finishing = !!blocker && blocker.operation !== 'download' && ['idle', 'paused', 'error'].includes(blocker.state);
  const job = blocker && <div className="pt-job" data-blocker-job>
    <h4>{jobName(blocker)}</h4>
    <p>{where}</p>
    {blocker.queued > 0
      ? <><p><b>{count(blocker.completed)} of {count(blocker.queued)} complete</b></p><progress value={blocker.completed} max={blocker.queued} /></>
      : <p>Progress not reported.</p>}
    <p>{updatedWords(blocker.updatedAt)}</p>
    {blocker.state === 'pausing' && <p>Pausing after the item it is on.</p>}
    {finishing && <p>Finishing: waiting for its worker to stop.</p>}
    <div className="pt-actions">
      {canShow && <button type="button" className="vs-btn pri" onClick={showJob}>Show job</button>}
      {blocker.operation === 'task' && blocker.vaultId && <button type="button" className="vs-btn" disabled={!canPause || acting} onClick={pause}>Pause job</button>}
      {state === 'active' && <button type="button" className="vs-btn" disabled={!plan?.queueable || acting} onClick={() => void work.makeSearchable()}>Queue this work</button>}
    </div>
    {canShow && !here && blocker.vaultId && <small>Show job opens {blocker.vaultName ?? 'another vault'}.</small>}
    {state === 'active' && !plan?.queueable && plan?.blocked && <small>Queueing waits on something else too: {plan.blocked}</small>}
  </div>;
  return <section className="pt-view pt-blocker" aria-label="Blocked work" data-blocker-state={state}>
    <div className="pt-actions"><h2>Blocked work — identify or recover the job</h2><button type="button" onClick={back}>Back to worklist</button></div>
    <div className="pt-work">
      <section className="pt-list" aria-label="Blocked task">
        <h3>{queued ? 'Make searchable is queued' : 'Make searchable is waiting'}</h3>
        <p className="pt-big">{vaultName}{items !== undefined ? ` · ${noun(items, 'item')}` : ''}</p>
        <p>{queued ? 'Queued, not running. It starts when the worker is free.' : 'This task has not started.'}</p>
        <div className="pt-actions"><button type="button" className="vs-btn" onClick={() => go({ at: 'searchable' })}>Back to this task</button></div>
      </section>
      <aside className="pt-next" aria-label="Current worker status">
        <h3>Current worker status</h3>
        {state === 'loading' && <p role="status">Reading the worker status…</p>}
        {(state === 'active' || state === 'queued') && job}
        {state === 'queued' && <p className="pt-notice" role="status">Make searchable in {vaultName} {blocker ? `waits behind ${jobName(blocker)}` : 'waits for the worker'}; not running.</p>}
        {state === 'none' && <div data-blocker-none>
          <h4>No active job found</h4>
          <p>A fresh check shows nothing holding the worker. Return to the task and review its current requirements before retrying.</p>
          {plan?.blocked && <p>Still in the way: {plan.blocked}</p>}
          <button type="button" className="vs-btn pri" onClick={() => go({ at: 'searchable' })}>Review and retry</button>
        </div>}
        {state === 'unknown' && <div data-blocker-unknown>
          <h4>Cannot confirm the worker</h4>
          <p>Last update unavailable. Nothing can start until the worker is confirmed, so a second run is never started beside it.</p>
          <p role="alert">{work.planError}</p>
        </div>}
        {/* After a pause the worker may be free, so this stays when the job above has gone. */}
        {paused && <p className="pt-notice" role="status">{paused.name} in {paused.vaultName} was asked to pause. <button type="button" className="vs-btn" onClick={() => go({ at: 'recovery', job: paused })}>See what is kept</button></p>}
        <div className="pt-actions"><button type="button" className="vs-btn" disabled={acting} onClick={() => void work.reload()}>Refresh status</button></div>
        <details><summary>Details</summary>
          <p>Worker details show the last state the engine acknowledged. Refresh status before starting work when the current worker cannot be confirmed.</p>
          {blocker && <dl>
            <dt>Operation</dt><dd>{blocker.operation}</dd><dt>State</dt><dd>{blocker.state}{blocker.phase ? ` · ${blocker.phase}` : ''}</dd>
            {here && blocker.runId && <><dt>Run</dt><dd>{blocker.runId}</dd></>}
          </dl>}
        </details>
      </aside>
    </div>
  </section>;
}
