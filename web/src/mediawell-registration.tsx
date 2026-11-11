import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { registrationApi } from './mediawell-browse-api';
import { refOf } from './mediawell-browse-text';
import type { CollectionItem } from './mediawell-browse-state';
import type { RegistrationReview, RegistrationOutcome } from './mediawell-browse-types';

// Project changes invalidate pending replies synchronously; ordinary gallery changes
// deliberately retain the captured selection and operation authority.
export function useRegistration() {
  const [review, setReview] = useState<RegistrationReview | null>(null);
  const [outcome, setOutcome] = useState<RegistrationOutcome | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [names, setNames] = useState<string[]>([]);
  const [shown, setShown] = useState(false);
  const capturedItems = useRef<CollectionItem[]>([]);
  const [uncertain, setUncertain] = useState(false);
  const [needsReview, setNeedsReview] = useState(false);
  const [now, setNow] = useState(Date.now()/1000);
  useEffect(() => { if (!shown) return; const timer = setInterval(() => setNow(Date.now()/1000), 1000); return () => clearInterval(timer); }, [shown]);
  const generation = useRef(0), mounted = useRef(false), pending = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true; ++generation.current; pending.current = false;
    setReview(null); setOutcome(null); setBusy(false); setShown(false); setMessage('');
    return () => { mounted.current = false; ++generation.current; };
  }, []);
  const start = async (items: CollectionItem[]) => {
    if (pending.current) return;
    if (uncertain || outcome?.state === 'admitted') { setShown(true); setMessage('Check the existing operation outcome before starting another review.'); return; }
    capturedItems.current = items.map(item => ({ ...item })); setNeedsReview(false); setUncertain(false); setNow(Date.now()/1000);
    const selection = items.map(refOf);
    setNames(items.map(item => item.name));
    setShown(true); setMessage(''); setOutcome(null); setReview(null);
    if (!selection.length || selection.length > 512 || selection.some(ref => !ref) || items.some(item => item.availability !== 'available')) {
      setMessage('Select 1 to 512 available originals. Reconnect saved or unavailable sources first.'); return;
    }
    const token = generation.current; pending.current = true; setBusy(true);
    try {
      const value = await registrationApi.review(selection.filter(ref => ref !== null));
      if (JSON.stringify(value.selection) !== JSON.stringify(selection)) throw new Error('Registration selection did not match the captured sources.');
      if (mounted.current && token === generation.current) setReview(value);
      else void registrationApi.cancel({ operationId: value.operationId, confirmation: value.confirmation }).catch(() => {});
    } catch (error) { if (mounted.current && token === generation.current) setMessage((error as Error).message); }
    finally { if (mounted.current && token === generation.current) { pending.current = false; setBusy(false); } }
  };
  const run = async (action: 'confirm' | 'cancel' | 'outcome') => {
    if (!review || pending.current || action === 'confirm' && uncertain) return;
    const captured = review, token = generation.current;
    pending.current = true; setBusy(true); setMessage('');
    if (action === 'confirm') { setUncertain(true); setOutcome(null); }
    try {
      let result: RegistrationOutcome;
      try { result = await (action === 'outcome' ? registrationApi.outcome(captured.operationId) : registrationApi[action]({ operationId: captured.operationId, confirmation: captured.confirmation })); }
      catch (error) {
        if (action !== 'confirm') throw error;
        if (mounted.current && token === generation.current) setNeedsReview(true);
        // A missing reply is ambiguous. Only this operation's durable receipt resolves it.
        result = await registrationApi.outcome(captured.operationId);
      }
      if (result.operationId !== captured.operationId) throw new Error('Registration operation did not match.');
      if (mounted.current && token === generation.current) { setOutcome(result); setUncertain(false); }
    } catch (error) { if (mounted.current && token === generation.current) { setNeedsReview(true); setMessage(`${(error as Error).message} Outcome unknown; check this operation again before reviewing again.`); } }
    finally { if (mounted.current && token === generation.current) { pending.current = false; setBusy(false); } }
  };
  const invalidate = () => { capturedItems.current = []; setNeedsReview(false); setUncertain(false); ++generation.current; pending.current = false; setReview(null); setOutcome(null); setShown(false); setBusy(false); setMessage(''); };
  return { uncertain, now, needsReview, rereview: () => start(capturedItems.current), invalidate, names, review, outcome, busy, message, shown, start, run, close: () => setShown(false), reopen: () => setShown(true) };
}

/** The captured name of a source the engine reported by its id. */
const nameOf = (r: ReturnType<typeof useRegistration>, itemId: string) => r.names[r.review?.selection.findIndex(ref => ref.itemId === itemId) ?? -1] ?? 'A captured source';

export function RegistrationPanel({ registration: r }: { registration: ReturnType<typeof useRegistration> }) {
  if (!r.shown) return null;
  return <section className="mw-registration" aria-label="Add selected sources to library">
    <h2>Add to library</h2>
    <p>Reference these originals in place. This does not copy, rename or start processing.</p>
    {r.busy && <p role="status">Checking the captured selection. Please wait…</p>}
    {r.message && <p role="alert">{r.message}</p>}
    {r.review && <>
      <p>{r.review.selection.length} captured sources · {r.review.ready} prepared for confirmation. Prepared sources have not been added.</p>
      <p>{r.now >= r.review.expiresAt ? 'This review has run out. Review the same sources again to confirm.' : 'Changed sources or a changed project need a fresh review.'}</p>
      <ul>{r.review.selection.map((ref, i) => <li key={`${ref.locationId}:${ref.itemId}`}>{r.names[i]}</li>)}</ul>
      {(!r.outcome || r.outcome.state === 'reviewed') && <><button disabled={r.busy || r.uncertain || !r.review.ready || r.now >= r.review.expiresAt} onClick={() => void r.run('confirm')}>Confirm add to library</button>
        <button disabled={r.busy} onClick={() => void r.run('cancel')}>Cancel registration</button></>}
      <button disabled={r.busy} onClick={() => void r.run('outcome')}>Check operation outcome</button>
      {r.review.failures.map((failure, i) => <p key={i}>{nameOf(r, failure.source.itemId)}: {failure.reason}</p>)}
    </>}
    {r.outcome && <div role="status"><p>Registration {r.outcome.state}.</p>
      {r.outcome.state === 'committed' && <p>{r.outcome.counts.added} added · {r.outcome.counts.duplicates} duplicate matches · {r.outcome.counts.repaired} repaired. New additions await processing. Duplicate matches retain their existing processing state. Registration does not make new sources searchable.</p>}
      {r.outcome.state === 'reviewed' && <p>No admission or committed outcome yet. Continue with this captured selection or cancel.</p>}
      {r.outcome.failures.map((failure, i) => <p key={i}>{nameOf(r, failure.source.itemId)}: {failure.reason}</p>)}
    </div>}
    {r.review && <details className="mw-details"><summary>Details</summary>
      <p>Confirmation expires at {new Date(r.review.expiresAt * 1000).toLocaleTimeString()}.</p>
      <p>Operation <code>{r.review.operationId}</code>. Retrieve its outcome through the CLI even after closing this panel.</p>
      <ul>{r.review.selection.map((ref, i) => <li key={`${ref.locationId}:${ref.itemId}`}>{r.names[i]} · {ref.itemId} · revision {ref.revision}</li>)}</ul>
      {r.outcome?.mapping.map((item, i) => <p key={i}>{item.source.itemId} → {item.catalogueId} ({item.action})</p>)}
    </details>}
    {!r.uncertain && r.review && (!r.outcome || ['reviewed', 'interrupted', 'failed', 'cancelled'].includes(r.outcome.state)) && (r.needsReview && r.outcome?.state === 'reviewed' || r.now >= r.review.expiresAt || !!r.outcome && r.outcome.state !== 'reviewed') && <button disabled={r.busy} onClick={() => void r.rereview()}>Review captured sources again</button>}
    <button disabled={r.busy} onClick={r.close}>Close review</button>
  </section>;
}
