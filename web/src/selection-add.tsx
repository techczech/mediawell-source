import { useLayoutEffect, useRef, useState } from 'react';
import { ListPlus } from 'lucide-react';
import { browseApi } from './mediawell-browse-api';
import { refOf } from './mediawell-browse-text';
import type { CollectionItem } from './mediawell-browse-state';
import type { OrganiseState } from './organise-state';
import { placeWords, sameAnchor, useDismiss } from './playlists';
import type { Organisation, OrganisationItem, SourcePlace } from './tasks-api';
import { plural } from './vault-api';
import './playlists.css';

export type SelectionChooserLook = { className: string; up?: boolean; start?: boolean; inline?: boolean };

type Props = {
  organised: OrganiseState;
  item: CollectionItem;
  path: string;
  place?: SourcePlace;
  look: SelectionChooserLook;
  moment?: boolean;
  inactive?: boolean;
  onSaved?: (entry: Organisation) => void;
};

/** The checked place is captured when the chooser opens, even while a recording is advancing. */
export function AddToSelection({ organised, item, path, place, look, moment, inactive, onSaved }: Props) {
  const [held, setHeld] = useState<OrganisationItem | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null);
  const pending = useRef<AbortController | null>(null);
  const disabled = !!inactive || item.availability !== 'available' || !refOf(item);
  const close = () => {
    pending.current?.abort();
    pending.current = null;
    setBusy(false);
    setHeld(null);
  };
  const wrap = useDismiss(!!held, close);
  useLayoutEffect(() => {
    if (held && look.inline) wrap.current?.querySelector('[role="dialog"]')?.scrollIntoView({ block: 'nearest' });
  }, [held, look.inline, wrap]);
  useLayoutEffect(() => {
    if (disabled) close();
    return () => { pending.current?.abort(); pending.current = null; };
  }, [disabled, item.id, item.revision]);
  const entries = organised.saved?.entries.filter(entry => entry.type === 'selection') ?? [];
  const label = moment ? 'Add this moment to a selection' : 'Add to a selection';

  async function add(entry?: Organisation) {
    const ref = refOf(item);
    if (!held || !ref || !organised.saved || pending.current || disabled) return;
    const items = entry?.items ?? [];
    if (items.some(item => sameAnchor(item, held))) {
      setMessage({ text: 'This place is already in the selection.', failed: true });
      return;
    }
    const stop = new AbortController();
    pending.current = stop;
    setBusy(true);
    setMessage(null);
    try {
      const checked = await browseApi.inspect(ref, stop.signal);
      if (stop.signal.aborted) return;
      if (checked.availability !== 'available' || !checked.sourceStamp) throw new Error('The original is unavailable. Open it again and retry.');
      const anchor = { ...held, source_stamp: checked.sourceStamp };
      const answer = await organised.save({ type: 'selection', name: entry?.name ?? name.trim(), ...(entry ? { id: entry.id } : {}), items: [...items, anchor] });
      if (stop.signal.aborted) return;
      if (typeof answer === 'string') setMessage({ text: answer, failed: true });
      else {
        setHeld(null);
        setName('');
        setMessage({ text: `Added to ${answer.name}.`, failed: false });
        onSaved?.(answer);
      }
    } catch {
      if (!stop.signal.aborted) setMessage({ text: 'The original is unavailable. Open it again and retry.', failed: true });
    } finally {
      if (!stop.signal.aborted) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  return <span className={`pl-wrap${look.inline ? ' pl-inline' : ''}`} ref={wrap}>
    <button type="button" className={look.className} aria-haspopup="dialog" aria-expanded={!!held} disabled={disabled}
      onClick={() => { setMessage(null); if (held) close(); else setHeld(place ? { path, place } : { path }); }}>
      <ListPlus size={15} aria-hidden="true" /><span>{label}</span>
    </button>
    {held && <div className={`pl-pop${look.up ? ' up' : ''}${look.start ? ' start' : ''}`} role="dialog" aria-label={label} data-part="add-to-selection">
      <b className="pl-what">Add {[item.name, placeWords(held.place)].filter(Boolean).join(' · ')}</b>
      {organised.error && <p role="alert" className="pl-warn">{organised.error}</p>}
      {!organised.saved && !organised.error && <p role="status" className="pl-mut">Reading the selections…</p>}
      {organised.saved && (entries.length ? <div className="pl-choices" role="group" aria-label="Selections">
        {entries.map(entry => <button type="button" key={entry.id} className="pl-choice" disabled={busy} onClick={() => void add(entry)}>
          <span>{entry.name}</span><small>{plural(entry.items?.length ?? 0, 'item')}</small>
        </button>)}
      </div> : <p className="pl-mut">No selection yet. Name the first one.</p>)}
      <form className="pl-new" onSubmit={event => { event.preventDefault(); if (name.trim()) void add(); }}>
        <input aria-label="New selection name" placeholder="New selection name" maxLength={120} value={name} onChange={event => setName(event.target.value)} />
        <button type="submit" className="pl-btn pri" disabled={!name.trim() || busy || !organised.saved}>Create and add</button>
      </form>
      {message?.failed && <p role="alert" className="pl-warn">{message.text}</p>}
      {message?.failed && message.text.includes('changed since it was shown') && <button type="button" className="pl-btn" onClick={() => {
        setMessage(null); void organised.reload();
      }}>Reload the selections</button>}
    </div>}
    {!held && message && !message.failed && <span className="pl-said" role="status">{message.text}</span>}
  </span>;
}
