// Failed items — targeted recovery (contract `failures`, states unknown, reported and retry; C1, C3, C4). A view of the
// Process and triage place: a task's outstanding failures (items whose latest attempt by the task failed, over all its
// runs and retries), or with a run named one run's failed items (the running and recovery views), a page at a time, filtered by the reason the engine gave; each
// row has its name, its reason and Open original. A reason the engine did not give stays unknown: it reads "Cause not
// reported". Checking rows counts what is shown and checked; only those go on to Choose files for review, and only
// what is confirmed there is retried. A change of reason or page clears the checks, so nothing hidden is retried.
import { useEffect, useState } from 'react';
import type { ModelWork } from './models-session';
import type { ProcessView } from './process-worklist';
import type { Original } from './process-triage-queue';
import { ACTIVE, count, noun, taskBridge, unitOf, unreported, type FailedItem, type FailureReason, type Kind, type ReasonFilter } from './tasks-api';
import './process-failures.css';

export const NOT_REPORTED = 'Cause not reported';
/** The engine's page of failed items (task_runner.PAGE); also below the 512 one retry may name. */
const PAGE = 200;

/** One reason chip: the reasons it stands for, as the engine wrote them, and how many items gave them. */
export type ReasonGroup = { key: string; label: string; reasons: (string | null)[]; count: number };
/** The chips of a run's reasons, most first. Every reason that says nothing of the cause is one chip, "Cause not reported". */
export function reasonGroups(reasons: FailureReason[]): ReasonGroup[] {
  const groups: ReasonGroup[] = [];
  const silent: ReasonGroup = { key: 'unreported', label: NOT_REPORTED, reasons: [], count: 0 };
  for (const { reason, count: n } of reasons) {
    if (unreported(reason)) { silent.reasons.push(reason); silent.count += n; }
    else groups.push({ key: `reason:${reason}`, label: reason!.replace(/\.$/, ''), reasons: [reason], count: n });
  }
  return [...groups, ...(silent.count ? [silent] : [])].sort((a, b) => b.count - a.count);
}
/** The engine's filter for a chip: one reason as itself, several as a list. */
export const filterOf = (group: ReasonGroup | null): ReasonFilter | undefined => !group ? undefined : group.reasons.length === 1 ? group.reasons[0] : group.reasons;
export const reasonWords = (reason: string | null) => unreported(reason) ? `${NOT_REPORTED}.` : reason!;
export const retryCount = (n: number) => `${noun(n, 'displayed item')} selected for retry`;

/** `runId` null: the task's outstanding failures. */
export type RetryAsk = { taskId: string; runId: string | null; paths: string[] };

export function FailuresView({ vault, work, view, back, original, onRetry, onReadText }: {
  vault: string; work: ModelWork; view: ProcessView; back: () => void;
  /** The original behind a vault path, when a folder of this vault lists it now. */
  original?: (path: string) => Original | null;
  /** Review the checked items in Choose files, then retry what is confirmed there. */
  onRetry?: (ask: RetryAsk) => void;
  onReadText?: (taskId: string) => void;
}) {
  const task = work.tasks.find(entry => entry.id === view.taskId) ?? (view.runId ? work.tasks.find(entry => entry.lastRun?.runId === view.runId) : undefined);
  const reading = task?.output.kind === 'read_text';
  const runId = view.runId ?? null;     // null: the task's outstanding failures
  const last = runId && task?.lastRun && task.lastRun.runId === runId ? task.lastRun : null;
  const lastFailed = runId ? last ? last.failed : null : task?.outstandingFailed ?? null;
  const [groups, setGroups] = useState<ReasonGroup[] | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);     // the key of the chip, or null for all failures
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<FailedItem[] | null>(null), [error, setError] = useState('');
  const [checked, setChecked] = useState<Set<string>>(new Set());
  // Each read answers only while it is the current one: a reply or error of a superseded reason, page, run or vault,
  // or of an unmounted view, is dropped (`current` is this effect run's own).
  useEffect(() => {
    let current = true;
    const bridge = taskBridge();
    const asked = runId ? bridge?.failureReasons?.(vault, runId) : view.taskId ? bridge?.outstandingReasons?.(vault, view.taskId) : undefined;
    if (!asked) { setGroups([]); return; }
    void asked.then(rows => { if (current) setGroups(reasonGroups(rows)); })
      .catch(() => { if (current) setGroups([]); });
    return () => { current = false; };
  }, [vault, runId, view.taskId]);
  const group = groups?.find(entry => entry.key === chosen) ?? null;
  useEffect(() => {
    const bridge = taskBridge();
    setPage(null); setError(''); setChecked(new Set());
    const filter = filterOf(group);
    const read = runId ? bridge?.failures && ((at: number) => filter === undefined ? bridge.failures(vault, runId, at) : bridge.failures(vault, runId, at, filter))
      : view.taskId && bridge?.outstandingFailures ? (at: number) => filter === undefined ? bridge.outstandingFailures!(vault, view.taskId!, at) : bridge.outstandingFailures!(vault, view.taskId!, at, filter) : null;
    if (!read) { setError('The failure list is unavailable in this window.'); return; }
    let current = true;
    void read(offset).then(answer => { if (current) setPage(answer.failures); })
      .catch(() => { if (current) setError(`MultiWell could not read the failed items ${runId ? 'of this run' : 'of this task'}.`); });
    return () => { current = false; };
  }, [vault, runId, view.taskId, offset, group?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  const total = groups?.length ? groups.reduce((sum, entry) => sum + entry.count, 0) : lastFailed;
  const shown = group ? group.count : total;
  const kinds = [...new Set((page ?? []).map(item => item.kind).filter(Boolean))] as Kind[];
  const [one, many] = !reading && kinds.length ? unitOf(kinds) : ['item', 'items'];
  const choose = (key: string | null) => { setChosen(key); setOffset(0); };
  const rows = page ?? [];
  const selected = rows.filter(item => checked.has(item.path));
  const toggle = (path: string) => setChecked(was => { const next = new Set(was); if (next.has(path)) next.delete(path); else next.add(path); return next; });
  const going = !!task?.lastRun && [...ACTIVE, 'queued'].includes(task.lastRun.state);
  const canRetry = !reading && !!onRetry && !!task && work.available && !going && !!taskBridge()?.retryItems;
  const review = () => { if (canRetry && selected.length) onRetry!({ taskId: task!.id, runId, paths: selected.map(item => item.path) }); };
  const nameOf = (path: string) => original?.(path)?.name ?? (path.split('/').pop() || path);

  return <section className="pt-view pf" aria-label="Failed items" data-failures>
    <div className="pt-actions"><h2>Failed items{task ? ` · ${task.name}` : ''}</h2><button type="button" onClick={back}>Back to worklist</button></div>
    <div className="pt-work">
      <section className="pt-list" aria-label="Failed originals" data-part="3">
        <h3>{total !== null && total !== undefined ? runId ? `${noun(total, one, many)} could not be done in this run` : `${noun(total, one, many)} failed and ${total === 1 ? 'is' : 'are'} not done yet` : 'Items that could not be done'}</h3>
        {!!groups?.length && <div className="mx-chips pf-chips" role="group" aria-label="Filter by reason">
          <button type="button" className="chip" aria-pressed={!group} onClick={() => choose(null)}>All failures <small>{count(total ?? 0)}</small></button>
          {groups.map(entry => <button key={entry.key} type="button" className="chip" aria-pressed={group?.key === entry.key} title={entry.label} data-reason={entry.key} onClick={() => choose(entry.key)}>
            <span className="pf-chip-label">{entry.label}</span> <small>{count(entry.count)}</small></button>)}
        </div>}
        {error && <p role="alert">{error}</p>}
        {!page && !error && <p role="status">Reading the failed items…</p>}
        {page && !page.length && <p role="status">No failed items {group ? 'with this reason' : runId ? 'in this run' : 'that have not been done since'}.</p>}
        {page && page.length > 0 && <>
          {!reading && <div className="pt-actions pf-select">
            <button type="button" className="vs-btn" disabled={selected.length === rows.length} onClick={() => setChecked(new Set(rows.map(item => item.path)))}>Check all {count(rows.length)} shown</button>
            <button type="button" className="vs-btn" disabled={!selected.length} onClick={() => setChecked(new Set())}>Clear checks</button>
          </div>}
          <ol className="pt-failures pf-rows" start={offset + 1}>{rows.map((item, n) => {
            const at = original?.(item.path) ?? null;
            return <li key={`${item.path}:${n}`} className="pf-row" data-failure-row data-unreported={unreported(item.reason) || undefined}>
              {reading ? <b className="mw-name" title={nameOf(item.path)}>{nameOf(item.path)}{item.page != null ? ` · page ${item.page}` : ''}</b>
                : <label><input type="checkbox" checked={checked.has(item.path)} onChange={() => toggle(item.path)} data-retry-item /> <b className="mw-name" title={nameOf(item.path)}>{nameOf(item.path)}</b></label>}
              <small>{reasonWords(item.reason)}</small>
              <button type="button" className="vs-btn sm" disabled={!at} title={at ? undefined : 'Not listed in a connected folder of this vault now.'} onClick={() => at?.open(item.page ?? undefined)}>{item.page != null ? `Open page ${item.page}` : 'Open original'}</button>
            </li>;
          })}</ol>
        </>}
        <div className="pt-actions">
          {offset > 0 && <button type="button" onClick={() => setOffset(Math.max(0, offset - PAGE))}>Previous</button>}
          {page && page.length > 0 && typeof shown === 'number' && offset + page.length < shown && <button type="button" onClick={() => setOffset(offset + page.length)}>Next</button>}
        </div>
      </section>
      <aside className="pt-next" aria-label="Recover this selection" data-part="4">
        {reading && task ? <>
          <h3>Try Read text again</h3>
          <p>Open the task to try the failed page on its own or start another run.</p>
          {onReadText && <button type="button" className="vs-btn pri" onClick={() => onReadText(task.id)}>Open Read text task</button>}
        </> : <>
        <h3>Recover this selection</h3>
        {last && <p>{last.done ? `${noun(last.done, 'result')} ${last.done === 1 ? 'was' : 'were'} produced in this run; a retry keeps ${last.done === 1 ? 'it' : 'them'}.` : 'No results were produced in this run.'}</p>}
        <p className="pt-big" data-retry-count role="status">{retryCount(selected.length)}</p>
        <button type="button" className="vs-btn pri" data-retry-confirm disabled={!canRetry || !selected.length || !!work.busy} onClick={review}>Review selected retry</button>
        {going ? <p>{task!.name} is running or waiting to run. Retry when it has finished.</p>
          : <p>Retry runs this task again on the checked items only, after you review them. It does not rerun the whole scope.</p>}
        </>}
        <details className="pf-details"><summary>Details</summary>
          <p>Where the run did not report a cause, MultiWell does not guess one. A reason applies to the item it is shown with.</p>
          <p>{runId ? <>Run <code>{runId}</code></> : 'Each item is listed by its latest attempt in any run of this task at its current instructions; one done since is not listed.'}</p>
        </details>
      </aside>
    </div>
  </section>;
}
