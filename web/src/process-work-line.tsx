// The global work line (contracts `running`, `files:working`; checks C4, C5): the work going on now, in the bottom
// status of every place of a vault, so it stays in view while the person browses. This vault's running, queued and
// paused runs come from its own task list; another vault's job comes only from the blocker main lets this window see
// (task, vault name and counts, never its run). Each entry opens where that work is shown.
import type { ModelWork } from './models-session';
import type { ProcessView } from './process-worklist';
import { count, type Blocker, type TaskRow } from './tasks-api';
import './process-running.css';

const OPERATION: Record<string, string> = { task: 'A task', import: 'Adding files to the library', process: 'Library processing', download: 'A model download' };
/** The job's own name: its task's, or the model it downloads; otherwise what kind of work it is. */
export const jobName = (blocker: Blocker) => blocker.taskName || (blocker.operation === 'download' && blocker.model ? `Downloading ${blocker.model}` : OPERATION[blocker.operation] ?? 'An unidentified job');

/** Where Show job goes for the job holding the worker: this vault's run, another vault's Process, or Settings for a
 * download. Null when there is nowhere it can be shown. */
export function showJob(blocker: Blocker | null | undefined, vaultId: string, tasks: TaskRow[], go: (view: ProcessView) => void, onOpenVault?: (vaultId: string) => void): (() => void) | null {
  if (!blocker) return null;
  if (blocker.vaultId === vaultId) {
    const runId = blocker.runId;
    if (!runId) return null;
    const task = tasks.find(entry => entry.lastRun?.runId === runId || entry.pausedRetry?.runId === runId);
    return () => go({ at: 'running', taskId: task?.id, runId });
  }
  if (blocker.vaultId) return onOpenVault ? () => onOpenVault(blocker.vaultId!) : null;
  if (blocker.operation === 'download') return () => void window.archiveDesktop?.openSettings?.('models');
  return null;
}

export type WorkEntry = { id: string; text: string; open: (() => void) | null; action?: string };

/** The entries of the line, in the order they are said: this vault's running run, its queued runs, another vault's job
 * holding the worker, then paused retries and the first ordinary paused run. A failed worker read shows no other job. */
export function workEntries({ vaultId, work, onWork, onOpenVault }: { vaultId: string; work: Pick<ModelWork, 'view' | 'tasks' | 'plan' | 'planError'>; onWork: (view: ProcessView) => void; onOpenVault?: (vaultId: string) => void }): WorkEntry[] {
  const entries: WorkEntry[] = [];
  const blocker = work.planError ? null : work.plan?.blocker ?? null;
  const elsewhere = blocker && blocker.vaultId !== vaultId ? blocker : null;
  const running = work.view?.running;
  if (running) entries.push({ id: `running:${running.run.runId}`, text: `${running.task.name} · ${running.of > 0 ? `${count(running.run.done)} of ${count(running.of)} complete` : 'checking items…'}`,
    open: () => onWork({ at: 'running', taskId: running.task.id, runId: running.run.runId }) });
  // Queued work waits behind the job holding the worker. Another vault's job follows as its own entry, so the line
  // says "behind" once, there, and stays short enough for Show job to fit.
  const queued = work.tasks.filter(entry => entry.lastRun?.state === 'queued');
  for (const task of queued) {
    const behind = blocker && !elsewhere && !running ? ` · behind ${jobName(blocker)}` : '';
    entries.push({ id: `queued:${task.lastRun!.runId}`, text: `${task.name} · queued, not running${behind}`, open: () => onWork({ at: 'running', taskId: task.id, runId: task.lastRun!.runId }) });
  }
  if (elsewhere) {
    const where = elsewhere.vaultId ? ` · ${elsewhere.vaultName ?? 'another vault'}` : '';
    const progress = elsewhere.queued > 0 ? ` · ${count(elsewhere.completed)} of ${count(elsewhere.queued)} complete` : '';
    entries.push({ id: 'elsewhere', text: `${queued.length ? 'behind ' : ''}${jobName(elsewhere)}${where}${progress}`, open: showJob(elsewhere, vaultId, work.tasks, onWork, onOpenVault), action: 'Show job' });
  }
  for (const task of work.tasks) {
    const retry = task.pausedRetry;
    if (!retry) continue;
    entries.push({ id: `paused:${retry.runId}`, text: `${task.name} · retry paused · ${count(retry.done)} of ${count(retry.total)} kept`,
      open: () => onWork({ at: 'recovery', taskId: task.id, runId: retry.runId }) });
  }
  const paused = work.tasks.find(entry => entry.lastRun?.state === 'paused' && entry.lastRun.runId !== entry.pausedRetry?.runId);
  if (paused && !running) entries.push({ id: `paused:${paused.lastRun!.runId}`, text: `${paused.name} · paused · ${count(paused.lastRun!.done)} of ${count(paused.lastRun!.total)} kept`,
    open: () => onWork({ at: 'recovery', taskId: paused.id, runId: paused.lastRun!.runId }) });
  return entries;
}

/** The line in the bottom status. When it does not fit, words give way and actions do not: each entry's text ends in
 * an ellipsis (its full words in its tooltip), and an action such as Show job keeps its whole width (process-running.css). */
export function WorkLine(props: { vaultId: string; vaultName: string; work: ModelWork; onWork: (view: ProcessView) => void; onOpenVault?: (vaultId: string) => void }) {
  const entries = workEntries(props);
  return <>{entries.map(entry => <span key={entry.id} className={`pt-work-entry${entry.action ? ' acts' : ''}`} data-work={entry.id.split(':')[0]}>
    <span className="pt-work-sep" aria-hidden="true">&nbsp;·&nbsp;</span>
    {!entry.action && entry.open ? <button type="button" className="fo-textbtn pt-work-name" title={entry.text} onClick={entry.open}><span>{entry.text}</span></button> : <span className="pt-work-name" title={entry.text}>{entry.text}</span>}
    {entry.action && entry.open && <><span className="pt-work-sep" aria-hidden="true">&nbsp;·&nbsp;</span><button type="button" className="fo-textbtn pt-work-act" onClick={entry.open}>{entry.action}</button></>}
  </span>)}</>;
}
