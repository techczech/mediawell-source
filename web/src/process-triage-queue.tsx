// Triage — keep, edit or reject (contract `triage`, states pending, conflict, decided and empty; C3, C6). The whole
// review queue of one task, a page at a time: the current item's source, what its record already holds, the
// person's own note and the proposal with its model, instruction version and date, each kept apart.
// Every decision is the existing `decideProposal` for one proposal with the revision that item was shown at. Accept
// checked and Reject checked call it once per checked, shown, unedited proposal, in order, and each item says its
// own outcome: there is no bulk verb and no new authority. A refusal because the record changed blocks that item
// until "Reload latest record" reads it again.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ModelWork } from './models-session';
import type { ProcessView } from './process-worklist';
import type { Command } from './session-types';
import { count, noun, taskBridge, type ReviewItem, type ReviewOffset, type ReviewPage } from './tasks-api';
import { ReadingSourcePreview } from './reading-source';
import { PageXmlOverlay, ReadingLines } from './page-xml-review';
import { RecognitionProvenance, readingHasPositions, readingWords } from './recognition-provenance';
import type { CollectionItem } from './mediawell-browse-state';
import { vaultRefusal } from './vault-api';
import './process-triage-queue.css';

type Proposal = ReviewItem['proposals'][number];
export type Entry = { key: string; item: ReviewItem; proposal: Proposal };
/** What happened to one proposal here. Accepted, rejected and gone are settled; a conflict waits for a reload. */
type ReadingRecord = { text: string; unavailable?: boolean; model: string; provider?: string };
export type Mark = { record?: ReadingRecord | null; recordFailed?: boolean; state: 'accepted' | 'rejected' | 'edited' | 'conflict' | 'refused' | 'gone'; says: string };
/** The original behind a record path, when this window lists it. */
export type Original = { name: string; previewUrl?: string | null; open: (page?: number) => void; item?: CollectionItem };
type Queue = { entries: Entry[]; marks: Record<string, Mark>; drafts: Record<string, string>; checked: string[] };

const CONFLICT = 'The record changed since it was shown.';
/** The engine's refusals that mean what was shown is out of date (task_runner.decideProposal). */
const STALE = /^(The record changed|This proposal changed)/;
const EMPTY_QUEUE: Queue = { entries: [], marks: {}, drafts: {}, checked: [] };
const keyOf = (path: string, proposal: string) => `${path}\u0000${proposal}`;
const entryName = (entry: Entry) => nameOf(entry.item.path) + (entry.proposal.recognition?.page ? ` · page ${entry.proposal.recognition.page}` : '');
const shown = (proposal: Proposal) => proposal.edited_text ?? proposal.text;
const nameOf = (path: string) => path.split('/').pop() || path;
/** A proposal a decision can still be made on: nothing saved yet, an edit saved, or a refusal that left it waiting. */
export const undecided = (mark?: Mark) => !mark || mark.state === 'edited' || mark.state === 'refused';
const unedited = (queue: Queue, entry: Entry) => (queue.drafts[entry.key] ?? shown(entry.proposal)) === shown(entry.proposal);
/** Accept checked and Reject checked act on exactly these: checked, shown on this page, still open and unedited. */
export const included = (queue: Queue) => queue.entries.filter(entry => queue.checked.includes(entry.key) && undecided(queue.marks[entry.key]) && unedited(queue, entry));
const dateWords = (value: string) => { const date = /^\d{4}-\d{2}-\d{2}/.test(value) ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : value; };
const entriesOf = (page: ReviewPage): Entry[] => page.items.flatMap(item => item.proposals.map(proposal => ({ key: keyOf(item.path, proposal.id), item, proposal })));

/** A page read again over what was shown: settled items keep their outcome where they were, open ones take the
 * fresh record (and its revision), ones no longer waiting say so, and new ones join at the end. An unsaved edit or
 * a check survives only while the proposal it was made on is unchanged. */
export function merge(queue: Queue, fresh: Entry[]): Queue {
  const byKey = new Map(fresh.map(entry => [entry.key, entry]));
  const marks: Record<string, Mark> = {}, drafts: Record<string, string> = {};
  const entries = queue.entries.map(old => {
    const mark = queue.marks[old.key], next = byKey.get(old.key);
    if (mark && (mark.state === 'accepted' || mark.state === 'rejected')) { marks[old.key] = mark; return old; }
    if (!next) { marks[old.key] = { state: 'gone', says: 'No longer waiting: it was decided elsewhere, or its record changed.' }; return old; }
    if (mark?.state === 'edited' && next.proposal.edited_text != null) marks[old.key] = mark;
    if (old.key in queue.drafts && shown(next.proposal) === shown(old.proposal)) drafts[old.key] = queue.drafts[old.key];
    return next;
  });
  const known = new Set(queue.entries.map(entry => entry.key));
  entries.push(...fresh.filter(entry => !known.has(entry.key)));
  const same = (key: string) => { const before = queue.entries.find(entry => entry.key === key), after = byKey.get(key); return !!before && !!after && shown(before.proposal) === shown(after.proposal); };
  return { entries, marks, drafts, checked: queue.checked.filter(key => undecided(marks[key]) && same(key)) };
}

type Meta = Pick<ReviewPage, 'nextOffset' | 'unreadable' | 'blocked'>;
/** One task's queue: the page shown, what happened to each of its proposals, and the decisions. */
function useTriageQueue(vault: string, taskId: string, after: () => void, reading?: boolean) {
  const bridge = taskBridge();
  const [queue, setQueueState] = useState<Queue>(EMPTY_QUEUE);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [countBasis, setCountBasis] = useState<{ inline: number | null; legacy: number | null } | null>(null);
  const [countResult, setCountResult] = useState<{ basis: typeof countBasis; total: number | null } | null>(null);
  const [offset, setOffsetState] = useState<ReviewOffset>(0);
  const [previous, setPrevious] = useState<ReviewOffset[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [say, setSay] = useState('');
  const alive = useRef(true), locked = useRef(false);
  const latest = useRef(queue), at = useRef<ReviewOffset>(0);
  const setQueue = (change: (queue: Queue) => Queue) => setQueueState(current => (latest.current = change(current)));
  const setOffset = (value: ReviewOffset) => { at.current = value; setOffsetState(value); };
  latest.current = queue;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const getCount = reading && countBasis && countBasis.inline === null ? bridge?.reviewCount : undefined;
  const cancelCount = bridge?.cancelReviewCount;
  useEffect(() => {
    if (!countBasis || !getCount) return;
    let current = true;
    const requestId = crypto.randomUUID();
    void getCount(vault, taskId, requestId).then(
      ({ waitingTotal }) => { if (current) setCountResult({ basis: countBasis, total: waitingTotal }); },
      () => { if (current) setCountResult({ basis: countBasis, total: null }); },
    );
    return () => {
      current = false;
      void cancelCount?.(requestId).catch(() => {});
    };
  }, [cancelCount, countBasis, getCount, taskId, vault]);

  const act = async (fn: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError('');
    try { await fn(); } catch (e) { if (alive.current) setError(vaultRefusal(e, reading ? 'MultiWell could not read the readings of this task.' : 'MultiWell could not read the proposals of this task.')); }
    finally { locked.current = false; if (alive.current) setBusy(false); }
  };
  /** Reads a page. `keep` lays it over what is shown (a reload); otherwise it replaces it (another page). */
  const read = async (want: ReviewOffset, keep: boolean, refreshCount = true): Promise<ReviewOffset | undefined> => {
    if (!bridge?.reviewItems) throw new Error('Record review is unavailable in this window.');
    let page: ReviewPage, from = want;
    try { page = await bridge.reviewItems(vault, taskId, want); }
    catch (e) {
      if (want === 0) throw e;
      // A page that starts inside a record can only be read while that record is unchanged.
      page = await bridge.reviewItems(vault, taskId, 0); from = 0; keep = false;
      if (alive.current) { setPrevious([]); setSay('A record on this page changed, so the queue was read again from its first page.'); }
    }
    if (!alive.current) return undefined;
    const fresh = entriesOf(page);
    // Direct entry can load the queue before the task list identifies it as Read text.
    if (refreshCount) {
      const legacy = page.waitingTotal === undefined && from === 0 && page.nextOffset == null && !page.unreadable
        ? fresh.length + (page.blocked?.length ?? 0) : null;
      setCountBasis({ inline: page.waitingTotal ?? null, legacy });
    }
    setOffset(from);
    setMeta({ nextOffset: page.nextOffset, unreadable: page.unreadable, blocked: page.blocked });
    setQueue(current => keep ? merge(current, fresh) : { ...EMPTY_QUEUE, entries: fresh });
    return from;
  };
  // Other proposal queues still refresh worklist coverage when they open.
  useEffect(() => {
    let current = true;
    setQueue(() => EMPTY_QUEUE); setMeta(null); setCountBasis(null); setPrevious([]); setSay('');
    void act(async () => { if (await read(0, false) !== undefined && current) after(); });
    return () => { current = false; };
  }, [vault, taskId]); // eslint-disable-line react-hooks/exhaustive-deps

  /** One existing decision for one proposal, at the revision it was shown at. Says what happened; never throws. */
  const decideOne = async (entry: Entry, action: 'accept' | 'edit' | 'reject', text?: string): Promise<Mark> => {
    if (!bridge?.decideProposal) return { state: 'refused', says: 'Record decisions are unavailable in this window.' };
    try {
      const answer = await bridge.decideProposal(vault, taskId, entry.item.path, entry.proposal.id, action, entry.item.revision, text);
      if (!answer?.saved) return { state: 'refused', says: 'MultiWell did not save this decision.' };
      const reading = entry.proposal.recognition;
      if (reading && action !== 'edit') {
        const name = nameOf(entry.item.path) + (reading.page == null ? '' : `, page ${reading.page}`);
        const mark: Mark = action === 'reject'
          ? { state: 'rejected', says: `Discarded. The record of ${name} stays as it was.` }
          : { state: 'accepted', says: `Accepted. This reading is now in the record of ${name}${answer.indexPending
            ? '. Exact words will find it after the next search refreshes the index.'
            : ', and Exact words can find it.'}` };
        try {
          if (!bridge.itemRecord) throw new Error('Record unavailable');
          const fresh = await bridge.itemRecord(vault, entry.item.path, reading.page ?? undefined);
          const accepted = fresh.accepted.find(value => value.field === 'read_text' && (value.recognition?.page ?? null) === (reading.page ?? null));
          mark.record = accepted ? { text: accepted.text, unavailable: accepted.recognition?.unavailable,
            model: accepted.recognition?.model_name || accepted.model, provider: accepted.provider ?? undefined } : null;
        } catch { mark.recordFailed = true; }
        return mark;
      }
      return action === 'accept' ? { state: 'accepted', says: answer.indexPending
        ? 'Saved. Exact words will refresh this reading when you search.' : 'Accepted into the record.' }
        : action === 'reject' ? { state: 'rejected', says: 'Rejected. The record keeps what it held.' }
          : { state: 'edited', says: 'Edit saved. It stays waiting until you accept it.' };
    } catch (e) {
      const why = vaultRefusal(e, 'MultiWell could not save this decision.');
      return STALE.test(why) ? { state: 'conflict', says: CONFLICT } : { state: 'refused', says: why };
    }
  };
  const settle = (key: string, mark: Mark) => setQueue(current => ({ ...current, marks: { ...current.marks, [key]: mark },
    checked: undecided(mark) ? current.checked : current.checked.filter(entry => entry !== key) }));

  const decide = (key: string, action: 'accept' | 'edit' | 'reject', text?: string) => act(async () => {
    const entry = latest.current.entries.find(candidate => candidate.key === key);
    if (!entry || !undecided(latest.current.marks[key])) return;
    setSay('');
    const mark = await decideOne(entry, action, text);
    if (!alive.current) return;
    settle(key, mark);
    if (mark.state === 'edited') {
      setQueue(current => { const drafts = { ...current.drafts }; delete drafts[key]; return { ...current, drafts }; });
      await read(at.current, true);   // the edit changed the record: show it again at its new revision
    } else if (entry.proposal.recognition && (mark.state === 'accepted' || mark.state === 'rejected')) {
      // Other pages of this PDF share the record just written. Refresh their review revisions.
      await read(at.current, true);
    }
    after();
  });
  const bulk = (action: 'accept' | 'reject') => act(async () => {
    const chosen = included(latest.current);
    if (!chosen.length) return;
    setSay('');
    let saved = 0;
    for (const entry of chosen) {
      const mark = await decideOne(entry, action);
      if (!alive.current) return;
      settle(entry.key, mark);
      if (mark.state === 'accepted' || mark.state === 'rejected') saved++;
    }
    const verb = action === 'accept' ? 'Accepted' : 'Rejected';
    setSay(`${verb} ${count(saved)} of ${noun(chosen.length, 'checked proposal')}.${saved < chosen.length ? ` ${noun(chosen.length - saved, 'proposal')} ${chosen.length - saved === 1 ? 'was' : 'were'} not saved; each says why.` : ''}`);
    after();
  });
  const reload = () => act(async () => { setSay(''); await read(at.current, true); });
  const page = (step: 'next' | 'previous' | 'first') => act(async () => {
    setSay('');
    if (step === 'next' && meta?.nextOffset != null) { const from = at.current; if (await read(meta.nextOffset, false, false) === meta.nextOffset) setPrevious(stack => [...stack, from]); }
    else if (step === 'previous' && previous.length) { const target = previous[previous.length - 1]; if (await read(target, false, false) === target) setPrevious(stack => stack.slice(0, -1)); }
    else if (step === 'first') { await read(0, false, false); setPrevious([]); }
  });
  const edit = (key: string, text: string) => setQueue(current => ({ ...current, drafts: { ...current.drafts, [key]: text } }));
  const check = (key: string, on: boolean) => setQueue(current => ({ ...current, checked: on ? [...current.checked.filter(entry => entry !== key), key] : current.checked.filter(entry => entry !== key) }));
  return { available: !!bridge?.reviewItems, queue, meta,
    countPending: !!getCount && countResult?.basis !== countBasis,
    readingTotal: countBasis?.inline ?? (countResult?.basis === countBasis ? countResult?.total : null)
      ?? countBasis?.legacy ?? null,
    offset, previous, busy, error, say, decide, bulk, reload, page, edit, check };
}

function Source({ entry, original, reading }: { entry: Entry; reading?: boolean; original?: (path: string) => Original | null }) {
  const found = original?.(entry.item.path) ?? null;
  const page = entry.proposal.recognition?.page;
  const layout = reading ? entry.proposal.recognition?.layout : undefined;
  const [showLines, setShowLines] = useState(false);
  const [focused, setFocused] = useState<string | null>(null);
  return <div className="tq-source">
    <ReadingSourcePreview source={found} page={page} overlay={showLines && layout
      ? media => <PageXmlOverlay image={media} layout={layout} focused={focused} /> : undefined} />
    {!reading && <><b className="mw-name" title={entryName(entry)}>{entryName(entry)}</b>
      <small>The original stays unchanged. Its fingerprint is checked again when you decide.</small></>}
    <button type="button" className="vs-btn" disabled={!found} onClick={() => found?.open(page ?? undefined)}>{page != null ? `Open page ${page}` : 'Open original'}</button>
    {reading && <small>The original stays unchanged.</small>}
    {found && layout && readingHasPositions(layout) && <button type="button" className="vs-btn" aria-pressed={showLines}
      onClick={() => setShowLines(shown => !shown)}>{showLines ? 'Hide lines' : 'Show lines'}</button>}
    {showLines && layout && <ReadingLines layout={layout} focus={setFocused} />}
    {!found && <small>This original is not listed in the connected folders right now.</small>}
  </div>;
}

function Current({ entry, mark, draft, busy, waiting, more, readingWaiting, original, back, onEdit, onDecide, onReload, onNext }: {
  entry: Entry; mark?: Mark; draft: string; busy: boolean; waiting: number; more: boolean;
  readingWaiting: number | null; original?: Original | null; back: () => void;
  onEdit: (text: string) => void; onDecide: (action: 'accept' | 'edit' | 'reject', text?: string) => void; onReload: () => void; onNext: (() => void) | null;
}) {
  const { item, proposal } = entry;
  const accepted = mark?.record === undefined ? item.entries[proposal.field]?.active : mark.record;
  const reading = proposal.recognition;
  const field = reading ? 'recognised text' : proposal.field;
  const settledReading = reading && (mark?.state === 'accepted' || mark?.state === 'rejected');
  const file = nameOf(item.path);
  const source = reading?.page != null ? 'page' : 'picture';
  const recordName = reading?.page != null ? `${file}, page ${reading.page}` : file;
  const acceptedText = accepted && (reading ? readingWords(accepted.text, accepted.unavailable) : accepted.text);
  const edited = draft !== shown(proposal);
  const later = `${noun(waiting, 'proposal')} still waiting on this page${more ? ', and more on later pages' : ''}.`;
  const status = !mark ? 'No decision saved for this proposal.'
    : mark.state === 'accepted' ? reading ? `${mark.says} ${later}` : `Decision saved: accepted into this item's record. Only this proposal changed; ${later}`
      : mark.state === 'rejected' ? `Decision saved: rejected. This item's record keeps what it held; ${later}`
        : mark.state === 'conflict' ? 'Decisions on this item wait until you reload it.'
          : mark.state === 'refused' ? `Not saved: ${mark.says}` : mark.says;
  const state = mark?.state === 'conflict' ? 'conflict' : mark && !undecided(mark) ? 'decided' : 'pending';
  const recordPanel = (
    <div className="tq-record">
        <article className="tq-accepted"><h4>{reading ? 'In the record now' : `Accepted ${field}`}</h4>
          {(accepted || !reading) && <small>{accepted
            ? `${reading ? '' : 'In the record · from '}${accepted.model} · ${accepted.provider ?? 'on this Mac'}`
            : 'In the record'}</small>}
          <p>{acceptedText ?? (reading ? `No reading of this ${source} has been accepted yet.` : `No accepted ${field} yet.`)}</p></article>
        {!reading && <article className="tq-note"><h4>Your note</h4><small>Written by you, not by a model. Read only here.</small>
          <p>{item.notes?.trim() ? item.notes : 'No note on this item.'}</p>
          {item.notesLimited && <small>Showing the first 2,000 characters of your note.</small>}</article>}
      </div>
  );
  return <div className="tq-current" data-state={state} data-proposal={entry.key}>
    {reading && <h3 className="mw-name" title={entryName(entry)}>{entryName(entry)}</h3>}
    <div className="tq-compare">
      {!reading && recordPanel}
      <article className="tq-proposal"><h4>{reading ? 'This reading' : `Proposed ${field}`}</h4>
        {reading ? <>
          <p className="tq-reading">{readingWords(proposal.text, reading.unavailable)}</p>
          <RecognitionProvenance value={reading} />
        </> : <>
          <small>{proposal.model} · {proposal.provider ?? 'on this Mac'} · instruction version {proposal.instruction_version} · {dateWords(proposal.generated_at)}</small>
          {proposal.edited_text != null && <small>Edited by you. Not in the record until you accept it.</small>}
          <textarea aria-label={`Proposed ${field} for ${nameOf(item.path)}`} value={draft} maxLength={32000} disabled={busy || !undecided(mark)} onChange={e => onEdit(e.target.value)} />
        </>}
      </article>
      {reading && recordPanel}
    </div>
    {mark?.state === 'conflict' && <div className="pt-notice warn tq-conflict" role="alert">{CONFLICT} <button type="button" className="vs-btn" disabled={busy} onClick={onReload}>Reload latest record</button></div>}
    {undecided(mark) && <div className="pt-actions tq-decide">
      <button type="button" className="vs-btn pri" disabled={busy || edited || reading?.unavailable} onClick={() => onDecide('accept')}>{reading ? accepted ? 'Replace the accepted reading with this one' : 'Accept this reading' : 'Accept this proposal'}</button>
      <button type="button" className="vs-btn" disabled={busy} onClick={() => onDecide('reject')}>{reading ? accepted ? 'Keep the accepted reading, discard this one' : 'Discard this reading' : 'Reject this proposal'}</button>
      {!reading && <button type="button" className="vs-btn" disabled={busy || !edited || !draft.trim()} onClick={() => onDecide('edit', draft)}>Save edit for review</button>}
    </div>}
    {undecided(mark) && edited && <small>Save the edit first: Accept takes the proposal as it is saved.</small>}
    {reading && undecided(mark) && <p className="small">{accepted
      ? 'A replaced reading is not deleted: it stays in the record as an earlier reading.'
      : `Accept puts this reading in the record of ${recordName} and makes its words searchable. Discard removes it from review; the record stays as it is. The ${source === 'page' ? 'PDF' : 'picture'} itself is never changed.`}</p>}
    {mark?.recordFailed && <p className="pt-notice warn" role="alert">MultiWell could not read the record again. Reopen Review results to see it.</p>}
    {settledReading ? <>
      <p className="pt-notice" role="status" data-decision-status>{mark.says}{' '}{readingWaiting === null ? (more ? 'More pages are available to check.' : '') : readingWaiting > 0
        ? `${noun(readingWaiting, 'reading')} still ${readingWaiting === 1 ? 'waits' : 'wait'} for review.`
        : 'Every reading of this task has been reviewed.'}</p>
      <div className="pt-actions">
        {readingWaiting === 0 ? <button type="button" className="vs-btn pri" onClick={back}>Back to worklist</button>
          : onNext && <button type="button" className="vs-btn pri" onClick={onNext}>Next reading</button>}
        {original && <button type="button" className="vs-btn tq-open" title={file} onClick={() => original.open(reading.page ?? undefined)}><span className="mw-name">Open {file} in Files</span></button>}
      </div>
    </> : <>
      {(!reading || mark) && <p className="tq-status" role="status" data-decision-status>{status}</p>}
      {!undecided(mark) && mark?.state !== 'conflict' && onNext && <button type="button" className="vs-btn" onClick={onNext}>{reading ? 'Next reading' : 'Next proposal'}</button>}
    </>}
  </div>;
}

const TAG: Record<Mark['state'], string> = { accepted: 'Accepted', rejected: 'Rejected', edited: 'Edited', conflict: 'Record changed', refused: 'Not saved', gone: 'No longer waiting' };
const READING_COMMANDS: Record<string, string> = { 'triage-accept': 'Accept this reading', 'triage-reject': 'Discard this reading', 'triage-next': 'Show next reading' };
const COMMANDS: Record<string, string> = { 'triage-accept': 'Accept this proposal', 'triage-reject': 'Reject this proposal', 'triage-next': 'Show next proposal' };

function TaskQueue({ vault, taskId, waitingCount, work, original, onCommands, onOrganise, reading, back, taskName, taskPicker }: {
  vault: string; taskId: string; waitingCount: number | null; back: () => void; work: ModelWork; reading?: boolean;
  taskName?: string; taskPicker: ReactNode;
  original?: (path: string) => Original | null; onCommands?: (commands: Command[]) => void; onOrganise?: () => void;
}) {
  const q = useTriageQueue(vault, taskId, () => { if (!reading) void work.reload(); }, reading);
  const { entries, marks, drafts } = q.queue;
  const [picked, setPicked] = useState<string | null>(null);
  const current = entries.find(entry => entry.key === picked) ?? entries.find(entry => undecided(marks[entry.key])) ?? entries[0] ?? null;
  const waiting = entries.filter(entry => undecided(marks[entry.key])).length;
  const chosen = included(q.queue);
  const left = q.queue.checked.length - chosen.length;
  const more = q.meta?.nextOffset != null;
  const meta = q.meta;
  const readingCount = q.busy || q.error ? null : q.readingTotal;
  const readingHeading = reading && taskName && <p className="tq-subhead" role="status">{taskName} · {
    !q.available || q.error ? 'Count unavailable'
      : q.busy || q.countPending ? (meta ? 'Review count updating…' : 'Counting readings…')
        : readingCount === null ? (meta ? 'Count unavailable' : 'Counting readings…')
          : readingCount === 0 ? 'Nothing waits for review'
            : `${noun(readingCount, 'reading')} ${readingCount === 1 ? 'waits' : 'wait'} for review`}</p>;
  const frame = (body: ReactNode) => <>{readingHeading}{taskPicker}{body}</>;
  /** The next open proposal after the current one, then from the top; then the next page. */
  const following = current ? [...entries.slice(entries.indexOf(current) + 1), ...entries.slice(0, entries.indexOf(current))].find(entry => undecided(marks[entry.key])) : undefined;
  const next = following ? () => setPicked(following.key) : more ? () => { setPicked(null); void q.page('next'); } : null;
  // A decision keeps its item on screen, so its outcome (decided or conflict) is what the person sees next.
  const decide = (key: string, action: 'accept' | 'edit' | 'reject', text?: string) => { setPicked(key); void q.decide(key, action, text); };
  const bulk = (action: 'accept' | 'reject') => { if (current) setPicked(current.key); void q.bulk(action); };
  const canDecide = !!current && undecided(marks[current.key]) && !q.busy;
  const canAccept = canDecide && !current!.proposal.recognition?.unavailable && (drafts[current!.key] ?? shown(current!.proposal)) === shown(current!.proposal);

  // Accept, Reject and Next as registered commands (shared/mediawell-shell.mjs), present only when they can act.
  const run = useRef<Record<string, () => void>>({});
  run.current = { 'triage-accept': () => current && decide(current.key, 'accept'), 'triage-reject': () => current && decide(current.key, 'reject'), 'triage-next': () => next?.() };
  const ids = [canAccept && 'triage-accept', canDecide && 'triage-reject', !q.busy && next && 'triage-next'].filter(Boolean).join(',');
  useEffect(() => { onCommands?.(ids ? ids.split(',').map(id => ({ id, label: (reading ? READING_COMMANDS : COMMANDS)[id], shortcut: '', run: () => run.current[id]() })) : []); }, [ids, reading]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onCommands?.([]), []); // eslint-disable-line react-hooks/exhaustive-deps

  if (!q.available) return frame(<p role="alert">Record review is unavailable in this window.</p>);
  const empty = !!q.meta && !entries.length && !q.meta.blocked?.length && !more;
  const firstPage = q.offset === 0 && !q.previous.length;
  const complete = firstPage && (!reading || readingCount === 0);
  if (empty) return frame(<div className="tq-empty" data-state="empty">
    {q.error && <p role="alert">{q.error}</p>}
    <p className="pt-big">{complete ? reading ? 'No readings wait for review.' : 'No proposals waiting for this task.' : reading ? 'No readings on this page.' : 'No proposals on this page.'}</p>
    {complete ? <p>{reading ? "Every reading of this task has been reviewed. Accepted readings are in each item's record."
      : "Review is complete for this task. What you accepted is in each item's record, and organisation remains available."}</p>
      : !firstPage && <button type="button" className="vs-btn" disabled={q.busy} onClick={() => void q.page('first')}>Back to the first page</button>}
    {!reading && onOrganise && <button type="button" className="vs-btn" onClick={onOrganise}>Organise accepted records</button>}
  </div>);
  return frame(<div className={`tq-layout${reading ? " tq-read-layout" : ""}`}>
    <section className="tq-queue" aria-label="Review queue">
      <h3>{reading ? 'Readings of this task' : waitingCount != null ? `${count(waitingCount)} to review` : 'To review'}</h3>
      {current && !reading && <Source entry={current} original={original} />}
      {!q.meta && !q.error && <p role="status">{reading ? 'Opening the readings…' : 'Reading the proposals…'}</p>}
      <ul className="tq-list">{entries.map(entry => {
        const mark = marks[entry.key];
        return <li key={entry.key} className={entry === current ? 'on' : undefined}>
          {!reading && <input type="checkbox" aria-label={`Check ${entryName(entry)}`} checked={q.queue.checked.includes(entry.key)} disabled={!undecided(mark)} onChange={e => q.check(entry.key, e.target.checked)} />}
          <button type="button" className="tq-pick" title={entryName(entry)} aria-current={entry === current ? 'true' : undefined} onClick={() => setPicked(entry.key)}><span className="mw-name">{nameOf(entry.item.path)}</span>{entry.proposal.recognition?.page
            ? <span className="tq-page-number">{` · page ${entry.proposal.recognition.page}`}</span> : null}</button>
          {mark ? <small className={`tq-tag ${mark.state}`}>{reading && mark.state === 'rejected' ? 'Discarded' : TAG[mark.state]}</small>
            : reading && <small className="tq-tag waiting">Waits for review</small>}
        </li>;
      })}</ul>
      {q.meta?.blocked?.map(item => <div key={`${item.path}:${item.proposalId}`} className="pt-notice warn"><b className="mw-name" title={nameOf(item.path)}>{nameOf(item.path)}</b><p>{item.reason}</p></div>)}
      {q.meta?.unreadable ? <p role="alert">{noun(q.meta.unreadable, 'record')} could not be read.</p> : null}
      <div className="pt-actions">
        {q.previous.length > 0 && <button type="button" className="vs-btn" disabled={q.busy} onClick={() => void q.page('previous')}>Previous page</button>}
        {more && <button type="button" className="vs-btn" disabled={q.busy} onClick={() => void q.page('next')}>Next page</button>}
      </div>
    </section>
    {reading && <div className="tq-page">{current && <Source key={current.key} entry={current} original={original} reading />}</div>}
    <section className="tq-pane" aria-label={reading ? "Reading and record" : "Does this belong in the record?"}>
      {!reading && <h3>Does this belong in the record?</h3>}
      {q.error && <p role="alert">{q.error}</p>}
      {q.say && <p className="pt-notice" role="status">{q.say}</p>}
      {current ? <Current key={current.key} entry={current} mark={marks[current.key]} draft={drafts[current.key] ?? shown(current.proposal)}
        busy={q.busy} waiting={waiting} more={more && (!reading || (!q.busy && !q.error))}
        readingWaiting={readingCount} original={original?.(current.item.path)} back={back}
        onEdit={text => q.edit(current.key, text)} onDecide={(action, text) => decide(current.key, action, text)} onReload={() => void q.reload()} onNext={next} />
        : q.meta && <p>Nothing on this page can be decided here.</p>}
      {!reading && <div className="tq-bulk">
        <p data-bulk-count>{noun(chosen.length, 'proposal')} selected{left > 0 ? `. ${noun(left, 'checked proposal')} ${left === 1 ? 'is' : 'are'} left out: edited and not saved, or waiting for a reload.` : ''}</p>
        <div className="pt-actions">
          <button type="button" className="vs-btn" disabled={q.busy || !chosen.length} onClick={() => bulk('accept')}>Accept checked ({count(chosen.length)})</button>
          <button type="button" className="vs-btn" disabled={q.busy || !chosen.length} onClick={() => bulk('reject')}>Reject checked ({count(chosen.length)})</button>
        </div>
      </div>}
      {!reading && onOrganise && <button type="button" className="vs-btn" onClick={onOrganise}>Organise accepted records</button>}
    </section>
  </div>);
}

/** The `triage` view of Process and triage: a switcher of tasks with proposals waiting, then that task's queue. */
export function TriageView({ vault, work, view, go, back, original, onCommands, onOrganise }: {
  vault: string; work: ModelWork; view: ProcessView; go: (view: ProcessView) => void; back: () => void;
  original?: (path: string) => Original | null; onCommands?: (commands: Command[]) => void; onOrganise?: () => void;
}) {
  const lines = (work.view?.lines ?? []).filter(line => line.task.review && (line.waitingCount > 0 || line.task.id === view.taskId));
  const taskId = view.taskId ?? lines.find(line => line.waitingCount > 0)?.task.id;
  const line = work.view?.lines.find(entry => entry.task.id === taskId);
  const reading = line?.task.output.kind === 'read_text';
  const taskPicker = lines.length > (reading ? 1 : 0) && <div className="tq-tasks" role="group" aria-label="Task to review">{lines.map(entry =>
    <button key={entry.task.id} type="button" className="vs-btn" aria-pressed={entry.task.id === taskId} onClick={() => go({ at: 'triage', taskId: entry.task.id })}>{entry.task.name} · {entry.task.output.kind === 'read_text' ? noun(entry.waitingCount, 'reading') : count(entry.waitingCount)} waiting</button>)}</div>;
  return <section className="pt-view tq" aria-label={reading ? 'Review results' : 'Triage'}>
    <div className="pt-actions"><h2>{reading ? 'Review results' : 'Triage — keep, edit or reject'}</h2><button type="button" onClick={back}>Back to worklist</button></div>
    {taskId ? <TaskQueue key={`${vault}:${taskId}`} vault={vault} taskId={taskId} reading={reading} back={back} waitingCount={line?.waitingCount ?? null}
        taskName={line?.task.name} taskPicker={taskPicker} work={work} original={original} onCommands={onCommands} onOrganise={onOrganise} />
      : <div className="tq-empty" data-state="empty">
        <p className="pt-big">{work.loaded ? 'No proposals waiting in this vault.' : 'Reading this vault’s tasks…'}</p>
        {work.loaded && <p>Review is complete. Organisation remains available.</p>}
        {!reading && onOrganise && <button type="button" className="vs-btn" onClick={onOrganise}>Organise accepted records</button>}
      </div>}
  </section>;
}
