// The Process and triage place's route and its worklist (contract `process`, states attention, mixed, review and
// fresh): one list of outcomes with their scope, counts and direct actions, the attention pane with failed runs
// and a blocked search plan, the next useful step, the list of a run's failed items, and the bottom status line.
// Every word and number comes from `workView`; this file draws it and turns an action into a view or a call.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ModelWork } from './models-session';
import type { VaultSession } from './vault-session';
import { causeWords, count, noun, taskBridge, type FailedItem, type Outcome, type ProcessAction, type TaskSpec } from './tasks-api';
import { WorkLine } from './process-work-line';

/** Where the Process place is. Views other than worklist, task, compare, searchable, failures and triage are filled
 * by later tickets; until then `surfaceOf` sends them to the existing surface that does their work. */
export type ProcessView = {
  at: 'worklist' | 'task' | 'searchable' | 'blocker' | 'running' | 'recovery' | 'failures' | 'compare' | 'triage' | 'complete';
  taskId?: string; runId?: string;
  /** A starter that has no saved task yet: the task view opens its draft, and saving it creates the task. */
  starter?: 'transcribe' | 'describe' | 'scans' | 'topics' | 'faces';
  /** Recovery after pausing the job that held the worker (state `blocking`): that job as it was when its pause was
   * asked for. It may be another vault's, so it is named and counted, never read again from here. */
  job?: PausedJob;
  /** The candidate chosen in the sample comparison: the task view opens with this model and instruction in its
   * draft, not saved. Only Save there changes the task. */
  draft?: { model: { source: string; id: string }; instruction: string; label: string };
  /** The originals confirmed in Files' Choose files (`scope`): the task view opens with this selection scope, unsaved. */
  scope?: { type: 'selection'; paths: string[] };
  /** The task form as it was left for Change scope, so returning from Choose files keeps what was typed. */
  edits?: TaskSpec;
};
export type PausedJob = { name: string; vaultName: string; completed: number; queued: number; paused: boolean };
export const WORKLIST: ProcessView = { at: 'worklist' };
/** The surface each view is drawn on today. */
export function surfaceOf(view: ProcessView): 'worklist' | 'task' | 'compare' | 'searchable' | 'blocker' | 'failures' | 'triage' | 'running' | 'recovery' | 'complete' {
  switch (view.at) {
    case 'triage': return 'triage';                                 // the whole review queue (process-triage-queue.tsx)
    case 'task': return 'task';
    case 'compare': return 'compare';                               // sample comparison (process-compare.tsx)
    case 'searchable': return 'searchable';
    case 'blocker': return 'blocker';                                 // process-blocker.tsx
    case 'failures': return view.runId ? 'failures' : 'worklist';
    case 'running': return view.runId || view.taskId ? 'running' : 'worklist';      // process-running.tsx
    case 'recovery': return view.runId || view.job ? 'recovery' : 'worklist';
    case 'complete': return 'complete';                             // returning later (process-receipt.tsx)
    default: return 'worklist';
  }
}

/** What an action does that is not a change of view. */
export type ProcessCalls = { run: (taskId: string) => void; pause: (runId: string) => void; stop: (runId: string) => void; files: () => void; processing: () => void };
export function viewOf(action: ProcessAction): ProcessView | null {
  switch (action.do) {
    case 'task': return { at: 'task', taskId: action.taskId, starter: action.taskId ? undefined : action.starter };
    case 'sample': return { at: 'compare', taskId: action.taskId, starter: action.taskId ? undefined : action.starter };
    case 'review': return { at: 'triage', taskId: action.taskId };
    case 'failures': return { at: 'failures', taskId: action.taskId, runId: action.runId };
    case 'searchable': return { at: 'searchable' };
    case 'blocker': return { at: 'blocker' };
    case 'new': return { at: 'task' };
    default: return null;
  }
}

function ActionButton({ action, primary, work, go, calls }: { action: ProcessAction; primary?: boolean; work: ModelWork; go: (view: ProcessView) => void; calls: ProcessCalls }) {
  const press = () => {
    const view = viewOf(action);
    if (view) return go(view);
    if (action.do === 'run' || action.do === 'resume') calls.run(action.taskId!);
    else if (action.do === 'pause') calls.pause(action.runId!);
    else if (action.do === 'stop') calls.stop(action.runId!);
    else if (action.do === 'files') calls.files();
    else if (action.do === 'processing') calls.processing();
  };
  const changes = ['run', 'resume', 'pause', 'stop'].includes(action.do);
  return <button type="button" className={`vs-btn${primary ? ' pri' : ''}`} disabled={!work.available || !work.loaded || changes && !!work.busy} onClick={press}>{action.label}</button>;
}

function Row({ outcome, work, go, calls }: { outcome: Outcome; work: ModelWork; go: (view: ProcessView) => void; calls: ProcessCalls }) {
  const open = outcome.open ? viewOf(outcome.open) : null;
  return <div className="pt-row" data-outcome={outcome.id}>
    <div>{open ? <button type="button" className="pt-name" aria-label={outcome.open!.label} onClick={() => go(open)}>{outcome.name}</button> : <b className="pt-name">{outcome.name}</b>}<small>{outcome.model}</small></div>
    <div>{outcome.scope}<small>{outcome.status}</small></div>
    <div className="pt-row-acts">{outcome.actions.map(action => <ActionButton key={action.do + action.label} action={action} work={work} go={go} calls={calls} />)}</div>
  </div>;
}

/** Why a run failed, read from its own failure list. Only the first page is read: it says so when there are more. */
function useCauses(vault: string, runs: { runId: string; failed: number }[]) {
  const [causes, setCauses] = useState<Record<string, string>>({});
  const key = runs.map(run => `${run.runId}:${run.failed}`).join(',');
  useEffect(() => {
    const bridge = taskBridge();
    if (!bridge?.failures || !runs.length) return;
    let current = true;
    for (const run of runs) void bridge.failures(vault, run.runId, 0)
      .then(page => { if (current) setCauses(seen => ({ ...seen, [run.runId]: causeWords(page.failures, run.failed) })); })
      .catch(() => { if (current) setCauses(seen => ({ ...seen, [run.runId]: 'The failure list could not be read.' })); });
    return () => { current = false; };
  }, [vault, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return causes;
}

export function Worklist({ vault, work, go, calls, extra, lead }: { vault: string; work: ModelWork; go: (view: ProcessView) => void; calls: ProcessCalls; extra?: ReactNode;
  /** A line above the rows: the latest work, leading to Return later (process-receipt.tsx). */
  lead?: ReactNode }) {
  const view = work.view;
  const failedRuns = (view?.attention ?? []).filter(item => item.kind === 'failed').map(item => ({ runId: item.action.runId!, failed: item.failed }));
  const causes = useCauses(vault, failedRuns);
  return <div className="pt-work">
    <section className="pt-list" aria-label="Work on this archive">
      <h2>Process and triage — choose an outcome</h2>
      <h3>Work on this archive</h3>
      {lead}
      {!work.available && <p role="alert">Task work is unavailable in this window.</p>}
      {!view ? <p role="status">Reading this vault's task coverage…</p>
        : view.outcomes.map(outcome => <Row key={outcome.id} outcome={outcome} work={work} go={go} calls={calls} />)}
      {view?.ready && <div className="pt-notice" role="status">{view.ready.text} <button type="button" className="vs-btn" onClick={() => go({ at: 'triage', taskId: view.ready!.taskId })}>Review proposals</button></div>}
      <div className="pt-actions">
        <button type="button" className="vs-btn" disabled={!work.available} onClick={() => go({ at: 'task' })}>New task</button>
        <button type="button" className="vs-btn" onClick={calls.files}>Choose files</button>
        {extra}
      </div>
    </section>
    <aside className="pt-next" aria-label="Next useful step">
      <h3>Next useful step</h3>
      {view && <>
        <p className="pt-big">{view.next.says}</p>
        <p>{view.next.why}</p>
        <ActionButton action={view.next.action} primary work={work} go={go} calls={calls} />
        {view.attention.map(item => <div key={item.id} className="pt-notice warn" data-attention={item.kind}>
          <p>{item.text}{item.kind === 'failed' ? ` ${causes[item.action.runId!] ?? 'Reading the reasons…'}` : ''}</p>
          <ActionButton action={item.action} work={work} go={go} calls={calls} />
        </div>)}
      </>}
    </aside>
  </div>;
}

/** The failed items of one run, a page at a time, each with the engine's own reason. Retrying them is ticket 05. */
export function FailuresView({ vault, work, view, back }: { vault: string; work: ModelWork; view: ProcessView; back: () => void }) {
  const line = work.view?.lines.find(entry => entry.task.lastRun?.runId === view.runId) ?? work.view?.lines.find(entry => entry.task.id === view.taskId);
  const run = line?.task.lastRun;
  const failed = run && run.runId === view.runId ? run.failed : null;
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<FailedItem[] | null>(null), [error, setError] = useState('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const bridge = taskBridge();
    setPage(null); setError('');
    if (!bridge?.failures || !view.runId) { setError('The failure list is unavailable in this window.'); return; }
    void bridge.failures(vault, view.runId, offset).then(answer => { if (alive.current) setPage(answer.failures); })
      .catch(() => { if (alive.current) setError('MultiWell could not read the failed items of this run.'); });
  }, [vault, view.runId, offset]);
  const name = (path: string) => path.split('/').pop() || path;
  return <section className="pt-view" aria-label="Failed items">
    <div className="pt-actions"><h2>Failed items{line ? ` · ${line.task.name}` : ''}</h2><button type="button" onClick={back}>Back to worklist</button></div>
    {failed !== null && <p>{noun(failed, 'item')} could not be done in the last run. {page && offset === 0 ? causeWords(page, failed) : ''}</p>}
    {error && <p role="alert">{error}</p>}
    {!page && !error && <p role="status">Reading the failed items…</p>}
    {page && <ol className="pt-failures" start={offset + 1}>{page.map((item, n) => <li key={`${item.path}:${n}`}><b>{name(item.path)}</b><small>{item.reason || 'No reason was reported.'}</small></li>)}</ol>}
    <div className="pt-actions">
      {offset > 0 && <button type="button" onClick={() => setOffset(Math.max(0, offset - (page?.length || 200)))}>Previous</button>}
      {page && page.length > 0 && failed !== null && offset + page.length < failed && <button type="button" onClick={() => setOffset(offset + page.length)}>Next</button>}
    </div>
  </section>;
}

/** The bottom status of a vault's places: vault · search coverage · record folder · current work. */
export function VaultStatus({ session, work, onWork, onOpenVault }: { session: VaultSession; work: ModelWork; onWork: (view: ProcessView) => void; onOpenVault?: (vaultId: string) => void }) {
  const vault = session.current?.view;
  if (!vault) return null;
  const total = work.searched?.total;
  return <span className="pt-status">
    <span className="pt-status-base">{vault.name} · {total ? `${count(total.embedded)} of ${count(total.items)} searchable by meaning` : 'search coverage not read yet'} · Records: {vault.record.name}{vault.record.state === 'away' ? ' (not connected)' : ''}</span>
    <WorkLine vaultId={vault.vaultId} vaultName={vault.name} work={work} onWork={onWork} onOpenVault={onOpenVault} />
  </span>;
}
