// Returning later (contract `complete`, states reopen, saved and done; ticket 17): the Process view "Return later —
// done and remaining", a receipt for each task's latest work read from the engine's `receipts` (what is accepted,
// awaiting review, failed and remaining, counted once per item so the numbers add up), beside the direct ways back
// into the work: Review, Resume remaining, Reopen saved gallery and Browse originals. The worklist carries one line
// that leads here. There is no "since last visit": it is always the latest work. The first time Process is shown for
// a vault in this app session, it opens here when a task that ran has work waiting or remaining.
// The words come from `receiptCard` (tasks-api.ts); this file reads, orders and draws them.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ModelWork } from './models-session';
import { useOrganisations } from './organise-state';
import { viewOf, type ProcessCalls, type ProcessView } from './process-worklist';
import { count, receiptCard, taskBridge, type Organisation, type ProcessAction, type Receipt, type ReceiptCard, type TaskRow } from './tasks-api';
import { vaultRefusal } from './vault-api';
import './process-receipt.css';

export const COMPLETE: ProcessView = { at: 'complete' };
/** Tasks whose results go into the record. Make searchable has its own coverage check, so it has no receipt here. */
const recorded = (tasks: TaskRow[]) => tasks.filter(task => task.output.kind !== 'embedding');
/** Latest work first; tasks that never ran after those that did, in their saved order. */
const latestFirst = (tasks: TaskRow[]) => [...tasks].sort((a, b) => (b.lastRun?.createdAt ?? '').localeCompare(a.lastRun?.createdAt ?? ''));

type ReadCards = Record<string, Receipt | string | undefined>;
export type Receipts = {
  available: boolean; tasks: TaskRow[]; read: ReadCards; settled: boolean;
  error?: string; changing: boolean; retryBatch: () => void; retryTask?: (id: string) => void;
};
const unread = 'MultiWell could not read what this task left.';
/** One batch in flight per vault, since it walks the vault and reads its records. */
const lanes = new Map<string, Promise<unknown>>();
function inTurn<T>(vault: string, ask: () => Promise<T>): Promise<T> {
  const mine = (lanes.get(vault) ?? Promise.resolve()).catch(() => undefined).then(ask);
  const settled = mine.catch(() => undefined);
  lanes.set(vault, settled);
  void settled.then(() => { if (lanes.get(vault) === settled) lanes.delete(vault); });
  return mine;
}
function wasChanging(answer: object) {
  return 'changing' in answer && answer.changing === true;
}

async function readAgainIfChanging<T extends object>(ask: () => Promise<T>, current: () => boolean): Promise<T> {
  const answer = await ask();
  return wasChanging(answer) && current() ? ask() : answer;
}

/** Each recorded task's receipt, read only while `wanted` (the worklist or this view is showing), again when a run
 *  starts, changes state or ends, and on every full read of the vault's work (focus, a finished run). Not on every
 *  progress poll. One response fills every card, and a superseded read drops its response. */
export function useReceipts(vault: string, work: ModelWork, wanted: boolean): Receipts {
  const bridge = taskBridge();
  const tasks = useMemo(() => latestFirst(recorded(work.tasks)), [work.tasks]);
  const [held, setHeld] = useState<{ vault: string; read: ReadCards; error?: string; changing?: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = tasks.map(task => `${task.id}:${task.version}:${task.lastRun?.runId ?? ''}:${task.lastRun?.state ?? ''}`).join(',');
  const turn = useRef(0);
  useEffect(() => {
    if (!bridge?.receipts || !work.loaded || !wanted || !tasks.length) return;
    const mine = ++turn.current;
    void inTurn(vault, async () => {
      if (mine !== turn.current) return;
      try {
        const answer = await readAgainIfChanging(() => bridge.receipts!(vault), () => mine === turn.current);
        const { receipts } = answer;
        if (mine !== turn.current) return;
        const read = Object.fromEntries(tasks.map(task => {
          const entry = receipts[task.id];
          return [task.id, entry && 'error' in entry ? entry.error : entry ?? unread];
        }));
        setHeld({ vault, read, changing: wasChanging(answer) });
      } catch (failure) {
        if (mine === turn.current) setHeld({ vault, read: {}, error: vaultRefusal(failure, 'MultiWell could not read what the tasks left.') });
      }
    });
    return () => { if (mine === turn.current) turn.current++; };
  }, [vault, key, work.cover, work.loaded, wanted, attempt]); // eslint-disable-line react-hooks/exhaustive-deps

  const current = held?.vault === vault ? held : null;
  const read = current?.read ?? {};
  const error = current?.error;
  const retryBatch = () => {
    setHeld(null);
    setAttempt(value => value + 1);
  };
  const retryTask = bridge?.receipt ? (id: string) => {
    if (typeof read[id] !== 'string') return;
    const mine = turn.current;
    const update = (value: ReadCards[string]) => setHeld(latest =>
      latest?.vault === vault && !latest.error ? { ...latest, read: { ...latest.read, [id]: value } } : latest);
    update(undefined);
    void inTurn(vault, async () => {
      if (mine !== turn.current) return;
      const result = await readAgainIfChanging(() => bridge.receipt!(vault, id), () => mine === turn.current).catch(() => unread);
      if (mine === turn.current) update(result);
    });
  } : undefined;
  const changing = !!current?.changing || tasks.some(task => {
    const receipt = read[task.id];
    return !!receipt && typeof receipt !== 'string' && wasChanging(receipt);
  });
  return { available: !!bridge?.receipts, tasks, read, error, changing, retryBatch, retryTask,
    settled: work.loaded && (!!error || tasks.every(task => read[task.id] !== undefined)) };
}

const receiptOf = (receipts: Receipts, task: TaskRow) => { const found = receipts.read[task.id]; return found && typeof found !== 'string' ? found : null; };
/** The latest task that ran, with its receipt: what the worklist line names. */
function lastWork(receipts: Receipts) {
  for (const task of receipts.tasks) { const found = receiptOf(receipts, task); if (found?.everRan) return { task, receipt: found }; }
  return null;
}
/** Whether returning to this vault should open on the summary: a task that ran has work waiting or remaining. */
export const worthReturning = (receipts: Receipts) => receipts.tasks.some(task => { const found = receiptOf(receipts, task); return !!found?.everRan && (found.awaiting > 0 || found.remaining > 0); });

/** Vaults whose Process place was shown in this app session. Only the first showing may open on the summary. */
const shown = new Set<string>();
/** For fixtures: start a new app session, in which these vaults' Process was already shown. */
export const resetShownVaults = (already: string[] = []) => { shown.clear(); already.forEach(id => shown.add(id)); };
/** The first time Process is shown for this vault in the session, and it opened on the worklist, it moves to the
 *  summary once the receipts are read and one is worth returning to. Anything the person opens meanwhile wins. */
export function useReturnLanding(vault: string, view: ProcessView, receipts: Receipts, onView: (view: ProcessView) => void) {
  const first = useRef<boolean | null>(null);
  if (first.current === null) { first.current = !shown.has(vault) && view.at === 'worklist'; shown.add(vault); }
  useEffect(() => {
    if (!first.current) return;
    if (view.at !== 'worklist') { first.current = false; return; }
    if (!receipts.available || !receipts.settled) return;
    first.current = false;
    if (worthReturning(receipts)) onView(COMPLETE);
  }, [view.at, receipts.settled, receipts.read]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** The worklist's one line about the latest work, leading to the summary. */
export function LastWorkLine({ receipts, go }: { receipts: Receipts; go: (view: ProcessView) => void }) {
  const last = lastWork(receipts);
  if (!last) {
    if (!receipts.error && !receipts.tasks.some(task => typeof receipts.read[task.id] === 'string')) return null;
    return <p className="pt-last"><button type="button" className="fo-textbtn" onClick={() => go(COMPLETE)}>See summary</button></p>;
  }
  return <p className="pt-last" data-last-work={last.task.id}>Last work: {last.task.name} · {count(last.receipt.awaiting)} awaiting review · {count(last.receipt.remaining)} remaining · <button type="button" className="fo-textbtn" onClick={() => go(COMPLETE)}>See summary</button></p>;
}

function CardActions({ actions, work, go, calls }: { actions: ProcessAction[]; work: ModelWork; go: (view: ProcessView) => void; calls: ProcessCalls }) {
  if (!actions.length) return null;
  return <div className="pt-actions">{actions.map((action, n) => {
    const view = viewOf(action);
    const changes = action.do === 'resume';
    return <button key={action.do + action.label} type="button" className={`vs-btn${n === 0 ? ' pri' : ''}`} disabled={changes && (!work.available || !work.loaded || !!work.busy)}
      onClick={() => view ? go(view) : changes ? calls.run(action.taskId!) : undefined}>{action.label}</button>;
  })}</div>;
}

function Card({ card, work, go, calls }: { card: ReceiptCard; work: ModelWork; go: (view: ProcessView) => void; calls: ProcessCalls }) {
  return <article className="pt-rc" data-receipt={card.state} data-task={card.taskId} aria-label={`${card.name}: what was done`}>
    <h4>{card.heading}</h4>
    {card.heading !== card.name && <small className="pt-rc-name">{card.name}</small>}
    <p>{card.says}</p>
    {card.rows.length > 0 && <dl>{card.rows.map(([label, value]) => <div key={label} data-count={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
    <CardActions actions={card.actions} work={work} go={go} calls={calls} />
  </article>;
}

/** The view `complete`: the receipts in the main column, "Pick up where you left off" beside them. */
export function CompleteView({ vault, vaultName, receipts, work, go, back, calls, onOpenGallery }: {
  vault: string; vaultName: string; receipts: Receipts; work: ModelWork; go: (view: ProcessView) => void; back: () => void; calls: ProcessCalls;
  /** Reopen a saved gallery in Explore (the app's `FindStart`, as ticket 15 opens one). */
  onOpenGallery?: (entry: Organisation) => void;
}) {
  const organised = useOrganisations(vault);
  const gallery = [...organised.galleries].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0] ?? null;
  return <section className="pt-complete" aria-label="Return later — done and remaining" data-receipts>
    <div className="pt-complete-head"><div><small>MultiWell / Return later — done and remaining</small><h2>Return later — done and remaining</h2></div>
      <button type="button" className="vs-btn" onClick={back}>Back to worklist</button></div>
    <div className="pt-receipts">
      <div className="pt-rc-main">
        <h3>Last work on {vaultName}</h3>
        {!receipts.available && <p>What was done cannot be read by this version of the engine.</p>}
        {receipts.available && !receipts.tasks.length && <p>No task has been saved in this vault yet.</p>}
        {receipts.error && <div role="status"><p>{receipts.error}</p>
          <button type="button" className="vs-btn" onClick={receipts.retryBatch}>Try again</button></div>}
        {receipts.changing && <p role="status">This vault changed while MultiWell was reading these counts.</p>}
        {!receipts.error && <div className="pt-rc-cards">{receipts.tasks.map(task => {
          const found = receipts.read[task.id];
          if (found === undefined) return <article key={task.id} className="pt-rc" data-task={task.id}><h4>{task.name}</h4><p role="status">Reading what this task left…</p></article>;
          if (typeof found === 'string') return <article key={task.id} className="pt-rc" data-task={task.id} data-receipt="unread">
            <h4>{task.name}</h4><p>{found}</p>
            {receipts.retryTask && <button type="button" className="vs-btn" onClick={() => receipts.retryTask?.(task.id)}>Try again</button>}
          </article>;
          return <Card key={task.id} card={receiptCard(task, found)} work={work} go={go} calls={calls} />;
        })}</div>}
      </div>
      <aside className="pt-rc-side" aria-label="Pick up where you left off">
        <h3>Pick up where you left off</h3>
        {gallery && onOpenGallery && <p><button type="button" className="vs-btn" data-reopen-gallery={gallery.id} onClick={() => onOpenGallery(gallery)}>Reopen saved gallery</button><small>{gallery.name}</small></p>}
        <p><button type="button" className="vs-btn" onClick={calls.files}>Browse originals</button></p>
        <p className="pt-rc-note">Files, Process and triage and Explore are connected, repeatable activities.</p>
      </aside>
    </div>
  </section>;
}
