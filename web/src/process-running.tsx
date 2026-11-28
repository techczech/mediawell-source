// The Process views `running` and `recovery` (contracts `running`, all states, and `recovery`: paused, interrupted,
// changed, away, blocking; checks C4, C5). Running follows one run while the person keeps browsing: its items a page
// at a time, ready apart from waiting and failed, and complete never said as accepted. Recovery says what a run that
// stopped short kept and what is left, and offers only the next actions its state makes safe.
// The run's own numbers come from the task list the session polls; `runItems` and `runSummary` are bounded reads of
// the run's ledger in this vault. Resume is the existing Run, which carries on a resumable run from where it got to.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ModelWork } from './models-session';
import type { ProcessCalls, ProcessView } from './process-worklist';
import { jobName, showJob } from './process-work-line';
import { ACTIVE, count, kindOfPath, kindsOfScope, noun, taskBridge, type RunItem, type RunSummary, type RunView, type TaskLine } from './tasks-api';
import type { VaultFolder } from './vault-api';
import type { ScopeAsk } from './files-scope-review';
import './process-running.css';

const PAGE = 200;
const name = (path: string) => path.split('/').pop() || path;

/** Resolve an explicit run only by its ID, even when the task has since started another run. */
export function lineOf(work: Pick<ModelWork, 'view'>, view: ProcessView): { line: TaskLine | null; run: RunView | null } {
  for (const line of work.view?.lines ?? []) {
    const { task } = line;
    if (view.taskId && view.taskId !== task.id) continue;
    if (!view.runId) return view.taskId ? { line, run: task.lastRun } : { line: null, run: null };
    const run = [task.lastRun, task.pausedRetry].find(run => run?.runId === view.runId);
    if (run) return { line, run };
  }
  return { line: null, run: null };
}

/** A resumed older retry leaves the paused slot without becoming the latest run. Follow its exact ID in that case. */
function useRunLine(vault: string, work: ModelWork, view: ProcessView) {
  const listed = lineOf(work, view);
  const runId = work.loaded && !view.job && !listed.run ? view.runId : undefined;
  const key = runId ? `${vault}|${runId}|${view.taskId ?? ''}` : '';
  const [held, setHeld] = useState<{ key: string; run: RunView | null } | null>(null);
  useEffect(() => {
    const bridge = taskBridge();
    if (!runId || !bridge?.status) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      const found = await bridge.status(vault, runId).catch(() => null);
      if (!current) return;
      const run = found?.runId === runId ? found : null;
      setHeld({ key, run });
      if (run && [...ACTIVE, 'queued', 'waiting'].includes(run.state)) timer = setTimeout(read, SUMMARY_EVERY_MS);
    };
    void read();
    return () => { current = false; clearTimeout(timer); };
  }, [vault, runId, key]);
  if (!runId || !taskBridge()?.status) return { ...listed, loaded: work.loaded };
  const lookup = held?.key === key ? held : null;
  const run = lookup?.run ?? null;
  const line = run && (!view.taskId || view.taskId === run.taskId)
    ? work.view?.lines.find(entry => entry.task.id === run.taskId) ?? null
    : null;
  return { line, run: line ? run : null, loaded: !!lookup };
}

export type RunPhase = 'loading' | 'missing' | 'active' | 'interrupted' | 'queued' | 'paused' | 'waiting' | 'done';
/** Which drawn state of `running` this run is in. A run that says it is going with no job behind it is interrupted. */
export function runPhase(run: RunView | null, summary: RunSummary | null, loaded: boolean): RunPhase {
  if (!run) return loaded ? 'missing' : 'loading';
  if (ACTIVE.includes(run.state)) return summary?.pausedBy === 'interrupted' ? 'interrupted' : 'active';
  if (run.state === 'queued') return 'queued';
  if (run.state === 'paused') return 'paused';
  if (run.state === 'waiting') return 'waiting';
  return 'done';
}

export type RecoveryState = 'loading' | 'missing' | 'blocking' | 'away' | 'unknown' | 'incompatible' | 'changed' | 'interrupted' | 'paused' | 'pausing' | 'other';
/** Which drawn state of `recovery` this is, most pressing first: a folder that is not connected must come back before
 * anything resumes; without a current summary nothing is known, so nothing resumes; a run that no longer matches its
 * saved task is reviewed, never resumed; changed originals need review; then why the run stopped. A summary that could
 * not be read while a folder is away is the away state, since the engine cannot reach the vault's folders to say more.
 * `summary` must be the one read for this run in its present state (`useRunReads`), or null while that is pending. */
export function recoveryState(input: { view: ProcessView; run: RunView | null; summary: RunSummary | null; summaryError: string; away: number; loaded: boolean }): RecoveryState {
  const { view, run, summary, summaryError, away, loaded } = input;
  if (view.job) return 'blocking';
  if (!run) return loaded ? 'missing' : 'loading';
  if (summary ? summary.disconnected > 0 : summaryError && away > 0) return 'away';
  if (!summary) return 'unknown';
  const stopped = ['paused', 'queued', 'waiting'].includes(run.state) || summary.pausedBy === 'interrupted';
  if (stopped && summary.compatible !== true) return 'incompatible';
  if (summary.changedProposals) return 'changed';
  if (summary.pausedBy === 'interrupted') return 'interrupted';
  if (run.state === 'paused') return 'paused';
  if (ACTIVE.includes(run.state)) return 'pausing';
  return 'other';
}

const SUMMARY_EVERY_MS = 5000;
/** What of the saved task decides whether a run still matches it (the engine's plan_matches): its version, which moves
 * with the instruction, model and output, and its scope and review setting, which have no version. A summary is read
 * again when any of these changes in the task list, so a task edited after its run paused withdraws Resume. */
export const taskRevision = (line: TaskLine | null) => line ? JSON.stringify([line.task.version, line.task.scope, line.task.review]) : '';
/** The run's summary and one page of its items, read again whenever its numbers move, and the summary every 5 s while
 * the ledger says the run is going (its worker may have gone without the numbers moving). One summary is asked at a
 * time. A summary holds only for the run and state it was asked about: while a newer one is pending, or when the last
 * read failed, there is no summary, so nothing that depends on one (Resume) is offered. */
function useRunReads(vault: string, runId: string | undefined, moved: string, items: boolean, going: boolean) {
  const [held, setHeld] = useState<{ key: string; value: RunSummary | null; error: string } | null>(null);
  const [page, setPage] = useState<RunItem[] | null>(null), [itemsError, setItemsError] = useState('');
  const [offset, setOffset] = useState(0), [again, setAgain] = useState(0);
  const alive = useRef(true), flight = useRef(false), wanted = useRef(false);
  const key = `${vault}|${runId}|${moved}`;
  const keyRef = useRef(key); keyRef.current = key;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const ask = useCallback(() => {
    const bridge = taskBridge();
    if (!runId) return;
    if (!bridge?.runSummary) { setHeld({ key: keyRef.current, value: null, error: 'The run summary is unavailable in this window.' }); return; }
    if (flight.current) { wanted.current = true; return; }
    flight.current = true; wanted.current = false;
    const asked = keyRef.current;
    void bridge.runSummary(vault, runId).then(value => ({ value, error: '' }), () => ({ value: null, error: 'MultiWell could not read what this run kept.' }))
      .then(answer => {
        flight.current = false;
        if (!alive.current) return;
        setHeld({ key: asked, ...answer });
        if (wanted.current || keyRef.current !== asked) askRef.current();
      });
  }, [vault, runId]);
  const askRef = useRef(ask); askRef.current = ask;
  useEffect(() => { ask(); }, [key, again, ask]);
  useEffect(() => {
    if (!going) return;
    const timer = setInterval(() => askRef.current(), SUMMARY_EVERY_MS);
    return () => clearInterval(timer);
  }, [going]);
  useEffect(() => {
    const bridge = taskBridge();
    if (!items || !runId) return;
    if (!bridge?.runItems) { setItemsError('The list of items is unavailable in this window.'); return; }
    let current = true;
    void bridge.runItems(vault, runId, offset).then(value => { if (current && alive.current) { setPage(value.items); setItemsError(''); } })
      .catch(() => { if (current && alive.current) setItemsError('MultiWell could not read the items of this run.'); });
    return () => { current = false; };
  }, [vault, runId, moved, offset, items, again]);
  const current = held && held.key === key ? held : null;
  return { summary: current?.value ?? null, summaryError: current?.error ?? '', page, itemsError, offset, setOffset, reread: () => setAgain(n => n + 1) };
}

/** What "Review changed files" asks of Choose files (ticket 04): exactly the originals the summary found changed,
 * reviewed for this task, and back to its task view with that selection. Null when no paths were named (the check did
 * not run, or ran out of budget): then the task view is reviewed instead. */
export type ChangedFilesAsk = ScopeAsk & { route: ProcessView };
export function changedFilesAsk(taskId: string, changedPaths: string[] | null | undefined): ChangedFilesAsk | null {
  return changedPaths?.length ? { purpose: 'task', items: [], paths: [...changedPaths], from: 'process', route: { at: 'task', taskId } } : null;
}

/** What a row of the run says. Done is a result made, never an accepted one. */
export function itemWords(item: RunItem, line: Pick<TaskLine, 'task'>, going: boolean): string {
  if (line.task.output.kind === 'read_text') {
    if (item.state === 'done') return item.reason === 'Sample reading kept. The page was not sent again.' ? 'Sample reading kept · not sent again'
      : item.reason === 'Sample reading kept. The page was not read again.' ? 'Sample reading kept · not read again' : 'Read · waits for review';
    if (item.state === 'skipped') return item.reason?.startsWith('A reading for this page is waiting')
      ? 'Already waiting for review · not read again' : 'Already accepted · not read again';
    if (item.state === 'failed') return item.reason || 'No reason was reported.';
    if (item.state === 'running') return 'Being read';
  }
  const embedding = line.task.output.kind === 'embedding';
  switch (item.state) {
    case 'done': return embedding ? 'Searchable' : line.task.review ? 'Proposal ready' : 'In the record';
    case 'skipped': return embedding ? 'Already searchable' : 'Already in the record';
    case 'failed': return 'Failed';
    case 'incomplete': return 'Incomplete';
    case 'pending': return going ? 'Waiting' : 'Not done yet';
    default: return item.state;
  }
}
const MADE: Record<string, [string, string]> = { description: ['proposed description', 'proposed descriptions'], tags: ['tag proposal', 'tag proposals'], transcript: ['proposed transcript', 'proposed transcripts'] };
/** What the kept results are called: proposals while review is on; results in the record or search when it is not. */
function keptWords(line: TaskLine, kept: number): string {
  if (line.task.output.kind === 'embedding') return `${noun(kept, 'item')} made searchable`;
  if (!line.task.review) return `${noun(kept, 'result')} in the record`;
  const [one, many] = MADE[line.task.output.kind] ?? ['proposed result', 'proposed results'];
  return noun(kept, one, many);
}
/** Complete is not accepted: what a finished item means for the record. */
function acceptanceWords(line: TaskLine): string {
  if (line.task.output.kind === 'embedding') return 'Searchable is not accepted: nothing is added to the record.';
  if (!line.task.review) return 'This task writes its results into the record as model entries, kept apart from your notes and tags.';
  const waiting = line.counts?.review ?? 0;
  return `Complete is not accepted: ${waiting > 1 ? `${noun(waiting, 'proposal')} wait for your review before they enter` : `${waiting ? '1 proposal waits' : 'each proposal waits'} for your review before it enters`} the record.`;
}
const where = (line: TaskLine) => `${line.modelName} · ${line.leaves ?? 'this Mac'}`;

function readingRun(line: TaskLine, run: RunView, phase: RunPhase, work: ModelWork) {
  const scope = line.task.scope;
  const kinds = scope.type === 'item' ? [typeof scope.path === 'string' ? kindOfPath(scope.path) : null]
    : scope.type === 'selection' && Array.isArray(scope.paths)
      ? scope.paths.map(path => typeof path === 'string' ? kindOfPath(path) : null)
      : kindsOfScope(scope)?.filter(kind => kind === 'image' || kind === 'pdf');
  const unit = !run.onRequest && kinds?.length && kinds.every(kind => kind === 'image') ? 'picture' : 'page';
  const offer = work.offered.find(model => model.source === line.task.model.source && model.id === line.task.model.id);
  const connection = offer?.recognition_connection?.label ?? offer?.provider ?? line.task.modelLabel?.connection;
  const place = line.leaves || line.task.modelLabel ? 'leaves this Mac' : offer?.runs === 'this-mac' ? 'on this Mac' : null;
  const model = [line.modelName, connection, place].filter(Boolean).join(' · ');
  const progress = `${count(run.done)} of ${count(run.total)} read`;
  const waiting = line.waitingCount === 1 ? '1 reading waits' : `${count(line.waitingCount)} readings wait`;
  const base = { model, heading: 'Reading…', big: '', notice: '', failed: '', next: 'during' as 'during' | 'review' | 'failures' | 'open' | 'ask' };
  if (phase === 'active') return { ...base, heading: run.total ? `Reading ${noun(run.total, unit)}` : 'Reading…',
    big: run.total ? progress : 'Checking what there is to read…' };
  if (phase === 'paused') return { ...base, heading: `Paused: ${progress}`, notice: `Paused. The ${count(run.done)} finished readings are kept.` };
  if (phase !== 'done') return base;
  if (run.reason === 'Cancelled. Nothing was sent.') {
    return { ...base, heading: 'Nothing was sent', next: 'ask' as const,
      notice: `You said no to sending ${noun(run.total, unit)} to ${connection ?? 'the connection'}. Nothing was read.` };
  }
  if (run.state !== 'finished') return { ...base, heading: `Stopped: ${progress}`, next: 'review' as const,
    notice: `The ${count(run.done)} finished readings are kept.` };
  if (run.failed > 0) return { ...base, heading: `Finished: ${noun(run.done, unit)} read, ${count(run.failed)} could not be read`, next: 'failures' as const,
    notice: `${noun(run.failed, unit)} could not be read.${line.waitingCount ? ` ${waiting} for your review.` : ''}`, failed: noun(run.failed, unit) };
  if (!run.done && run.skipped) {
    const quantity = `${run.skipped === run.total ? 'All ' : ''}${noun(run.skipped, unit)}`;
    return { ...base, heading: 'Nothing new to read', next: 'open' as const,
      notice: run.total === 1 ? `This ${unit} already has a reading from this model. It was not read again.`
        : `${quantity} already ${run.skipped === 1 ? 'has' : 'have'} a reading from this model. No ${unit} was read again.` };
  }
  return { ...base, heading: `Finished: ${noun(run.done, unit)} read`, next: 'review' as const,
    notice: line.waitingCount ? `${waiting} for your review. Nothing is in the record until you accept it.` : '' };
}

type Props = { vault: string; vaultName: string; work: ModelWork; view: ProcessView; go: (view: ProcessView) => void; back: () => void; calls: ProcessCalls; onOpenVault?: (vaultId: string) => void };

export function RunningView({ vault, vaultName, work, view, go, back, calls, onOpenVault }: Props) {
  const { line, run, loaded } = useRunLine(vault, work, view);
  const runId = run?.runId;
  const reads = useRunReads(vault, runId, `${run?.state}:${run?.done}:${run?.failed}:${run?.remaining}:${taskRevision(line)}`, true, !!run && ACTIVE.includes(run.state));
  const phase = runPhase(run, reads.summary, loaded);
  const acting = !!work.busy;
  const blocker = work.planError ? null : work.plan?.blocker ?? null;
  const elsewhere = blocker && blocker.vaultId !== vault ? blocker : null;
  const show = showJob(blocker, vault, work.tasks, go, onOpenVault);
  const read = line?.task.output.kind === 'read_text' && run ? readingRun(line, run, phase, work) : null;
  const review = (read ? line?.waitingCount : line?.counts?.review) ?? 0;
  const finishedReading = run?.state === 'finished' && run.done > 0 && line?.task.output.kind === 'read_text' ? run.runId : null;
  const refreshed = useRef<string | null>(null);
  useEffect(() => {
    // A page run can finish before the task list ever sees it running.
    if (!finishedReading || review || refreshed.current === finishedReading) return;
    refreshed.current = finishedReading;
    void work.reload();
  }, [finishedReading, review, work.reload]);
  const going = phase === 'active' || phase === 'queued';
  const recovery = () => run && go({ at: 'recovery', taskId: line!.task.id, runId: run.runId });
  const pause = () => { if (!run) return; void work.pause(run.runId).then(() => go({ at: 'recovery', taskId: line!.task.id, runId: run.runId })); };
  return <section className="pt-view pt-running" aria-label={read ? read.heading : "Work in progress"} data-running-state={phase}>
    <div className="pt-actions"><h2>{read?.heading ?? 'Work in progress — keep browsing'}</h2><button type="button" onClick={back}>Back to worklist</button></div>
    <div className="pt-work">
      <section className="pt-list" aria-label="Current work">
        <h3>Current work</h3>
        {phase === 'loading' && <p role="status">Reading this run…</p>}
        {phase === 'missing' && <p role="status">This run is no longer in this vault's tasks.</p>}
        {elsewhere && phase !== 'queued' && <div className="pt-job" data-elsewhere>
          <h4>{jobName(elsewhere)}{elsewhere.vaultId ? ` · ${elsewhere.vaultName ?? 'another vault'}` : ''}</h4>
          {elsewhere.queued > 0 ? <p className="pt-big">{count(elsewhere.completed)} of {count(elsewhere.queued)} complete</p> : <p>Progress not reported.</p>}
          <p>This job holds the worker{elsewhere.vaultId ? ' in another vault' : ''}.</p>
          {show && <button type="button" className="vs-btn" onClick={show}>Show job</button>}
        </div>}
        {line && run && <div className="pt-job" data-run={phase}>
          <h4>{line.task.name} · {vaultName}</h4>
          {phase === 'queued' ? <>
            <p className="pt-big">Queued, not running</p>
            <p>{line.task.name} · {vaultName} · {noun(run.total || run.remaining, 'item')}</p>
            <p>{blocker ? `Waits for ${jobName(blocker)}${elsewhere ? ` in ${elsewhere.vaultName ?? 'another vault'}` : ''}.` : 'Waits for the worker. It starts when the worker is free.'}</p>
            {blocker && <button type="button" className="vs-btn" disabled={!show} onClick={() => show?.()}>Show blocking job</button>}
          </> : read ? <>
            {read.big && <p className="pt-big">{read.big}</p>}
            {phase === 'active' && run.total > 0 && <progress value={run.done} max={run.total} />}
            <p>{read.model}</p>
            {read.notice && <p className={read.failed ? 'pt-notice warn' : 'pt-notice'} role="status">{read.notice}</p>}
            {phase === 'waiting' && <p className="pt-notice warn" role="status">{run.reason}</p>}
            {phase === 'interrupted' && <p className="pt-notice warn" role="status">This run was interrupted. The {count(run.done)} finished readings are kept.</p>}
          </> : <>
            <p className="pt-big">{phase === 'active' && run.total === 0 ? 'Checking items…' : `${count(run.done)} of ${count(run.total)} complete`}</p>
            {run.total > 0 && <progress value={run.done} max={run.total} />}
            <p>{where(line)} · duration not measured{run.failed ? ` · ${noun(run.failed, 'item')} failed` : ''}</p>
            {phase === 'active' && run.done === 0 && <p>Checking supported content. No completion time is known.</p>}
            {phase === 'interrupted' && <p className="pt-notice warn" role="status">This run was interrupted: no worker is on it now. {count(run.done)} complete are kept.</p>}
            {phase === 'paused' && <p className="pt-notice" role="status">Paused · {count(run.done)} of {count(run.total)} kept.</p>}
            {phase === 'waiting' && <p className="pt-notice warn" role="status">Waiting: {run.reason ?? 'the reason was not reported'}</p>}
            {phase === 'done' && <p className="pt-notice" role="status">{run.state === 'finished' ? 'Finished' : 'Stopped with results kept'}: {count(run.done)} complete{line.task.output.kind === 'read_text' && run.skipped ? `, ${count(run.skipped)} already accepted or in review` : ''}{run.incomplete ? `, ${count(run.incomplete)} incomplete` : ''}{run.remaining ? `, ${count(run.remaining)} remaining` : ''}{line.task.review ? '; kept output is not accepted output.' : '.'}{run.reason ? ` ${run.reason}` : ''}</p>}
            <p className="pt-accept">{acceptanceWords(line)}</p>
          </>}
          {reads.itemsError && <p role="alert">{reads.itemsError}</p>}
          {reads.page && reads.page.length > 0 && <ol className="pt-items" start={reads.offset + 1} aria-label="Items of this run">
            {reads.page.map((item, n) => <li key={`${item.path}:${n}`} data-item={item.state}><span className="mw-name" title={name(item.path)}>{name(item.path)}{item.page != null ? ` · page ${item.page}` : ''}</span><b>{itemWords(item, line, going)}</b>{(item.state === 'incomplete' || !read && item.state === 'failed') && <small>{item.reason || 'No reason was reported.'}</small>}</li>)}
          </ol>}
          {reads.page && (reads.offset > 0 || reads.page.length === PAGE) && <div className="pt-actions">
            {reads.offset > 0 && <button type="button" onClick={() => reads.setOffset(Math.max(0, reads.offset - PAGE))}>Previous</button>}
            {reads.page.length === PAGE && <button type="button" onClick={() => reads.setOffset(reads.offset + PAGE)}>Next</button>}
          </div>}
          <div className="pt-actions">
            {going && <button type="button" className="vs-btn" disabled={acting || !work.available} onClick={pause}>Pause this work</button>}
            {line.task.output.kind === 'read_text' && (going || phase === 'waiting') &&
              <button type="button" className="vs-btn" disabled={acting || !work.available} onClick={() => void work.stop(run.runId)}>Cancel run</button>}
            {(phase === 'paused' || phase === 'interrupted') && <button type="button" className="vs-btn pri" onClick={recovery}>See what is kept</button>}
            {phase === 'waiting' && <button type="button" className="vs-btn" onClick={() => go({ at: 'task', taskId: line.task.id })}>Review task</button>}
            {phase === 'done' && run.state === 'stopped' && run.remaining > 0 && line.task.output.kind !== 'read_text' && <button type="button" className="vs-btn" disabled={acting || !work.available} onClick={() => calls.run(line.task.id)}>Run the remaining {count(run.remaining)}</button>}
            {!read && run.failed > 0 && <button type="button" className="vs-btn" onClick={() => go({ at: 'failures', taskId: line.task.id, runId: run.runId })}>Review failures</button>}
          </div>
        </div>}
      </section>
      {read && line && run ? <aside className="pt-next" aria-label={read.next === 'during' ? 'While it reads' : 'Next'}>
        <h3>{read.next === 'during' ? 'While it reads' : 'Next'}</h3>
        {read.next === 'during' && <p>You can keep browsing. Readings that are finished are kept if you pause or cancel.</p>}
        {read.next === 'review' && review > 0 && <p>Check each reading against its page, then accept or discard it.</p>}
        {read.next === 'open' && <p>To read a page again, choose another model in the task.</p>}
        <div className="pt-actions">
          {read.next === 'failures' && <button type="button" className="vs-btn pri" onClick={() => go({ at: 'failures', taskId: line.task.id, runId: run.runId })}>See the {read.failed} that failed</button>}
          {read.next === 'ask' && <button type="button" className="vs-btn pri" disabled={acting || !work.available} onClick={() => calls.run(line.task.id)}>Ask again</button>}
          {read.next === 'open' && review === 0 && <button type="button" className="vs-btn pri" onClick={back}>Back to worklist</button>}
          {read.next === 'during' && <button type="button" className="vs-btn pri" onClick={calls.files}>Continue in Files</button>}
          {read.next !== 'ask' && review > 0 && <button type="button" className={`vs-btn${['review', 'open'].includes(read.next) ? ' pri' : ''}`} onClick={() => go({ at: 'triage', taskId: line.task.id })}>Review {noun(review, 'reading')}</button>}
          {read.next === 'review' && <button type="button" className={`vs-btn${review === 0 ? ' pri' : ''}`} onClick={calls.files}>Continue in Files</button>}
          {['open', 'ask'].includes(read.next) && <button type="button" className="vs-btn" onClick={() => go({ at: 'task', taskId: line.task.id })}>Open the task</button>}
        </div>
        <details><summary>Details</summary>
          <dl><dt>Run</dt><dd>{run.runId}</dd><dt>State</dt><dd>{run.state}</dd>{run.reason && <><dt>Reason</dt><dd>{run.reason}</dd></>}</dl>
        </details>
      </aside> : <aside className="pt-next" aria-label="Carry on with the archive">
        <h3>Carry on with the archive</h3>
        <p>You can browse originals and read accepted records while work runs.</p>
        <div className="pt-actions">
          <button type="button" className="vs-btn pri" onClick={calls.files}>Continue in Files</button>
          {line && review > 0 && <button type="button" className="vs-btn" onClick={() => go({ at: 'triage', taskId: line.task.id })}>Review {noun(review, 'proposal')}</button>}
        </div>
        <p>Completed outputs are kept if you pause.{line?.task.review ? ' Acceptance is a separate decision.' : ''}</p>
        <details><summary>Details</summary>
          {run ? <dl><dt>Run</dt><dd>{run.runId}</dd><dt>State</dt><dd>{run.state}</dd>{run.reason && <><dt>Reason</dt><dd>{run.reason}</dd></>}</dl> : <p>No run details.</p>}
        </details>
      </aside>}
    </div>
  </section>;
}

const PAUSED_WORDS: Record<NonNullable<RunSummary['pausedBy']>, string> = {
  person: 'You paused this run.',
  interrupted: 'Work was interrupted: MultiWell or this Mac stopped while the run was going. Everything saved before that is kept.',
  access: "Access to this vault's folders changed, so this run stopped.",
  'send-cancelled': 'You said no to sending items off this Mac, so nothing was sent and the run stopped.',
};

export function RecoveryView({ vault, vaultName, work, view, go, back, calls, folders, onRecheck, onChooseFiles }: Props & {
  /** The vault's folders, as the session last opened them: an away folder is named, never guessed. */
  folders: VaultFolder[];
  /** Open the vault again, which re-checks its folders. */
  onRecheck: () => Promise<unknown>;
  /** Choose files (ticket 04), over the originals that changed under this run's proposals. */
  onChooseFiles?: (ask: ChangedFilesAsk) => void;
}) {
  const { line, run, loaded } = useRunLine(vault, work, view);
  const runId = view.job ? undefined : run?.runId;
  const reads = useRunReads(vault, runId, `${run?.state}:${run?.done}:${run?.remaining}:${taskRevision(line)}`, false, !!run && ACTIVE.includes(run.state));
  const away = folders.filter(folder => folder.state === 'away');
  const state = recoveryState({ view, run, summary: reads.summary, summaryError: reads.summaryError, away: away.length, loaded });
  const s = reads.summary;
  const kept = s?.kept ?? run?.done ?? 0, pending = s?.pending ?? run?.remaining ?? 0, failed = s?.failed ?? run?.failed ?? 0;
  const acting = !!work.busy;
  const [checking, setChecking] = useState(false);
  // Resume carries on this run and no other: a paused retry resumes as itself, never as a run of the whole scope (ticket 05).
  const resume = () => { if (!line) return; void (run ? work.run(line.task, run.runId) : work.run(line.task)).then(() => go({ at: 'running', taskId: line.task.id, runId: run?.runId })); };
  const recheck = () => { setChecking(true); void onRecheck().then(() => work.reload()).finally(() => { setChecking(false); reads.reread(); }); };
  const job = view.job;
  return <section className="pt-view pt-running pt-recovery" aria-label="Resume" data-recovery-state={state}>
    <div className="pt-actions"><h2>Resume — keep the valid work</h2><button type="button" onClick={back}>Back to worklist</button></div>
    <div className="pt-work">
      <section className="pt-list" aria-label="Your completed work is kept">
        <h3>Your completed work is kept</h3>
        {state === 'loading' && <p role="status">Reading what this run kept…</p>}
        {state === 'missing' && <p role="status">This run is no longer in this vault's tasks.</p>}
        {job && <>
          <p className="pt-big">{count(job.completed)} of {count(job.queued)} kept</p>
          <p>{job.name} · {job.vaultName}. Its results so far stay in that vault's record; nothing in {vaultName} changed.</p>
        </>}
        {line && run && !job && <>
          <p className="pt-big">{keptWords(line, kept)} kept</p>
          <p>{noun(pending, 'item')} {pending === 1 ? 'remains' : 'remain'} in {line.task.name}{failed ? `, and ${noun(failed, 'item')} could not be done` : ''}. Human notes, accepted records and pending proposals remain distinct.</p>
          {line.task.review && line.task.output.kind !== 'embedding' && <p className="pt-accept">Kept is not accepted: each proposal still waits for your review.</p>}
          {state === 'incompatible' && <p className="pt-notice warn" data-task-changed>The task changed since this run — review before running.</p>}
          {s?.pausedBy && <p>{PAUSED_WORDS[s.pausedBy]}</p>}
          {!s?.pausedBy && run.reason && <p>{run.reason}</p>}
          {s && s.changedProposals !== null && s.changedProposals > 0 && <p className="pt-notice warn" data-changed>{noun(s.changedProposals, 'original')} changed. {s.changedProposals === 1 ? 'Its previous proposal cannot' : 'Their previous proposals cannot'} be accepted.</p>}
          {s && s.changedProposals === null && <p className="pt-notice warn" data-changed="unchecked">Changed originals: not checked. This run made more results than MultiWell checks here; a changed original still cannot be accepted in review.</p>}
          {state === 'away' && <p className="pt-notice warn" data-away>{away.length ? `${away.map(folder => folder.name).join(', ')} ${away.length === 1 ? 'is' : 'are'} not connected.` : 'A folder of this vault is not connected.'}{s?.disconnected ? ` ${noun(s.disconnected, 'waiting item')} ${s.disconnected === 1 ? 'is' : 'are'} in it.` : ''} Records remain readable.</p>}
          {reads.summaryError && <p role="alert">{reads.summaryError}</p>}
        </>}
      </section>
      <aside className="pt-next" aria-label="Continue this run">
        <h3>Continue this run</h3>
        {job && <div data-blocking>
          <h4>{job.name} · {job.vaultName}</h4>
          <p>{count(job.completed)} of {count(job.queued)} retained. {job.paused ? 'This job is paused' : 'This job pauses after the item it is on'}; {vaultName} has not started.</p>
          <p>The pause went to that exact job, in its own vault.</p>
          <button type="button" className="vs-btn pri" onClick={() => go({ at: 'searchable' })}>Return to {vaultName} task</button>
        </div>}
        {(state === 'paused' || state === 'interrupted') && <div>
          <p>{state === 'interrupted' ? `Resume checks the remaining ${count(pending)} against their originals before reading them; the ${count(kept)} kept are not redone.` : `Recheck the originals before resuming the remaining ${count(pending)}; the ${count(kept)} kept are not redone.`}</p>
          <button type="button" className="vs-btn pri" disabled={acting || !work.available} onClick={resume}>Resume unchanged work</button>
        </div>}
        {state === 'unknown' && <div data-unknown>
          <p>{reads.summaryError ? 'Resume waits until MultiWell can confirm what this run kept.' : 'Checking what this run kept before anything can resume…'}</p>
          <button type="button" className="vs-btn" onClick={reads.reread}>Check again</button>
        </div>}
        {state === 'incompatible' && line && <div data-incompatible>
          <p>Resuming would not carry on this run: the saved task now asks for something else, so Run would start a new one.</p>
          <button type="button" className="vs-btn pri" onClick={() => go({ at: 'task', taskId: line.task.id })}>Review the task</button>
        </div>}
        {state === 'changed' && line && (() => {
          const ask = onChooseFiles ? changedFilesAsk(line.task.id, s?.changedPaths) : null;
          return <div>
            <p>{ask ? `Review the ${noun(ask.paths!.length, 'changed file')} before resuming: Choose files lists exactly those, for ${line.task.name}.` : 'Review the task before resuming. Opens this task, where its scope is set.'}</p>
            <button type="button" className="vs-btn pri" onClick={() => ask ? onChooseFiles!(ask) : go({ at: 'task', taskId: line.task.id })}>{ask ? 'Review changed files' : 'Review the task'}</button>
          </div>;
        })()}
        {state === 'away' && <div>
          <p>Reconnect the folder, then recheck before resuming.</p>
          <button type="button" className="vs-btn pri" disabled={checking} onClick={recheck}>{checking ? 'Rechecking…' : 'Reconnect and recheck'}</button>
        </div>}
        {state === 'pausing' && <p role="status">Pausing after the item it is on. Results so far are kept.</p>}
        {state === 'other' && run && <div>
          <p>This run is {run.state === 'finished' ? 'finished' : ACTIVE.includes(run.state) || run.state === 'queued' ? 'going again' : run.state === 'stopped' ? 'stopped' : run.state}; there is nothing here to resume.</p>
          <button type="button" className="vs-btn" onClick={() => go({ at: 'running', taskId: line?.task.id, runId: run.runId })}>Show this run</button>
        </div>}
        <div className="pt-actions">
          <button type="button" className="vs-btn" onClick={calls.files}>Keep paused and browse</button>
          {failed > 0 && line && run && !job && <button type="button" className="vs-btn" onClick={() => go({ at: 'failures', taskId: line.task.id, runId: run.runId })}>Review failures</button>}
        </div>
        <details><summary>Details</summary>
          <p>Resume binds to this saved task, model and scope; incompatible changes require review.</p>
          {run && !job && <dl><dt>Run</dt><dd>{run.runId}</dd><dt>State</dt><dd>{run.state}</dd>{run.reason && <><dt>Reason</dt><dd>{run.reason}</dd></>}</dl>}
        </details>
      </aside>
    </div>
  </section>;
}
