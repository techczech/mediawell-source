// Returning later (contract `complete`, states reopen, saved and done; ticket 17): at the top of Process and triage, a
// receipt for each task's latest work, read from the engine's `receipt` (what is accepted, awaiting review, failed and
// remaining, counted once per item so the numbers add up), and the direct ways back into the work: Review, Resume
// remaining, Reopen saved gallery and Browse originals. There is no "since last visit": it is always the latest work.
// The words come from `receiptCard` (tasks-api.ts); this file reads, orders and draws them.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ModelWork } from './models-session';
import { useOrganisations } from './organise-state';
import { viewOf, type ProcessCalls, type ProcessView } from './process-worklist';
import { receiptCard, taskBridge, type ProcessAction, type Receipt, type ReceiptCard, type TaskRow } from './tasks-api';
import { vaultRefusal } from './vault-api';
import './process-receipt.css';

/** Tasks whose results go into the record. Make searchable has its own coverage check, so it has no receipt here. */
const recorded = (tasks: TaskRow[]) => tasks.filter(task => task.output.kind !== 'embedding');
/** Latest work first; tasks that never ran after those that did, in their saved order. */
const latestFirst = (tasks: TaskRow[]) => [...tasks].sort((a, b) => (b.lastRun?.createdAt ?? '').localeCompare(a.lastRun?.createdAt ?? ''));

/** Each recorded task's receipt, read again when a run starts, changes state or ends, and on every full read of the
 *  vault's work (focus, a finished run). Not on every progress poll: a receipt walks the scope and reads the record. */
function useReceipts(vault: string, work: ModelWork) {
  const bridge = taskBridge();
  const tasks = useMemo(() => latestFirst(recorded(work.tasks)), [work.tasks]);
  const [read, setRead] = useState<Record<string, Receipt | string>>({});
  const key = tasks.map(task => `${task.id}:${task.version}:${task.lastRun?.runId ?? ''}:${task.lastRun?.state ?? ''}`).join(',');
  const turn = useRef(0);
  useEffect(() => {
    if (!bridge?.receipt || !work.loaded) return;
    const mine = ++turn.current;
    void Promise.all(tasks.map(async task => [task.id, await bridge.receipt!(vault, task.id).catch(failure => vaultRefusal(failure, 'MultiWell could not read what this task left.'))] as const))
      .then(found => { if (mine === turn.current) setRead(Object.fromEntries(found)); });
  }, [vault, key, work.cover, work.loaded]); // eslint-disable-line react-hooks/exhaustive-deps
  return { available: !!bridge?.receipt, tasks, read };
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

export function Receipts({ vault, vaultName, work, go, calls, onOpenGallery }: {
  vault: string; vaultName: string; work: ModelWork; go: (view: ProcessView) => void; calls: ProcessCalls;
  /** Reopen a saved gallery in Explore, by its id (ticket 14's reopen). */
  onOpenGallery?: (id: string) => void;
}) {
  const { available, tasks, read } = useReceipts(vault, work);
  const organised = useOrganisations(vault);
  const gallery = [...organised.galleries].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0] ?? null;
  if (!available || !tasks.length) return null;
  return <section className="pt-receipts" aria-label="Returning later" data-receipts>
    <div className="pt-rc-main">
      <h3>Last work on {vaultName}</h3>
      <div className="pt-rc-cards">{tasks.map(task => {
        const found = read[task.id];
        if (found === undefined) return <article key={task.id} className="pt-rc" data-task={task.id}><h4>{task.name}</h4><p role="status">Reading what this task left…</p></article>;
        if (typeof found === 'string') return <article key={task.id} className="pt-rc" data-task={task.id} data-receipt="unread"><h4>{task.name}</h4><p>{found}</p></article>;
        return <Card key={task.id} card={receiptCard(task, found)} work={work} go={go} calls={calls} />;
      })}</div>
    </div>
    <aside className="pt-rc-side" aria-label="Pick up where you left off">
      <h3>Pick up where you left off</h3>
      {gallery && onOpenGallery && <p><button type="button" className="vs-btn" data-reopen-gallery={gallery.id} onClick={() => onOpenGallery(gallery.id)}>Reopen saved gallery</button><small>{gallery.name}</small></p>}
      <p><button type="button" className="vs-btn" onClick={calls.files}>Browse originals</button></p>
      <p className="pt-rc-note">Files, Process and triage and Explore are connected, repeatable activities.</p>
    </aside>
  </section>;
}
