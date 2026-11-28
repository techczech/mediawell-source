// Link accompanying text: the person picks one plain-text file that MediaWell has already found
// in an open folder, then confirms the exact pair. Only then are the two issued references sent
// to the engine (browseApi.link), which checks both again and reads the text as strict UTF-8.
// No file is suggested by its name or folder; the list is in discovery order, filtered only by
// what the person types.
import { useMemo, useState } from 'react';
import { FileText } from 'lucide-react';
import { Modal } from './session-commands';
import type { Collection, CollectionItem } from './mediawell-browse-state';
import { browseApi, BrowseRequestError } from './mediawell-browse-api';
import { refOf } from './mediawell-browse-text';

const SHOWN = 200;
type Candidate = { item: CollectionItem; collection: Collection };

export function LinkTextDialog({ target, collections, onClose, onLinked }: {
  target: CollectionItem; collections: Collection[]; onClose: () => void; onLinked: () => void;
}) {
  const [filter, setFilter] = useState('');
  const [chosen, setChosen] = useState<Candidate | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const candidates = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const rows: Candidate[] = [];
    for (const collection of collections) {
      if (collection.source !== 'folder' || collection.disconnected) continue;
      for (const item of collection.items) if (item.kind === 'text' && item.availability === 'available' && (!needle || item.name.toLowerCase().includes(needle))) rows.push({ item, collection });
    }
    return rows;
  }, [collections, filter]);
  const partial = collections.some(collection => collection.source === 'folder' && !collection.retrieved);

  async function confirm() {
    const targetRef = refOf(target), textRef = chosen && refOf(chosen.item);
    if (!targetRef || !textRef || busy) return;
    setBusy(true); setError('');
    try { await browseApi.link(targetRef, textRef); onLinked(); onClose(); }
    catch (failure) { setError(failure instanceof BrowseRequestError ? failure.message : 'The text could not be linked.'); }
    finally { setBusy(false); }
  }

  return <Modal open onClose={onClose} title={chosen ? 'Confirm accompanying text' : 'Link accompanying text'}>
    <div className="mw-link-dialog">
      {!chosen ? <>
        <p>Choose a plain-text file (.txt, .md, .vtt or .srt) that belongs with <strong>{target.name}</strong>. Only files already found in open folders are listed{partial ? '; folders still being listed may hold more' : ''}.</p>
        <label className="filter-input"><input autoFocus aria-label="Find a text file" placeholder="Find a text file…" value={filter} onChange={event => setFilter(event.target.value)} /></label>
        <div className="mw-link-list" role="list" aria-label="Text files">
          {candidates.slice(0, SHOWN).map(({ item, collection }) => <button type="button" role="listitem" key={collection.key + item.id} onClick={() => setChosen({ item, collection })}>
            <FileText size={14} aria-hidden="true" /><span><span className="mw-name" title={item.name}>{item.name}</span><small>{collection.title}{item.folder ? ` / ${item.folder}` : ''}</small></span>
          </button>)}
          {!candidates.length && <p className="mw-inspector-note">{filter.trim() ? 'No text file matches that name.' : 'No plain-text files have been found in the open folders.'}</p>}
          {candidates.length > SHOWN && <p className="mw-inspector-note">Showing {SHOWN} of {candidates.length.toLocaleString('en-GB')}. Type part of a name to narrow the list.</p>}
        </div>
      </> : <>
        <p>Link <strong>{chosen.item.name}</strong> <small>({chosen.collection.title}{chosen.item.folder ? ` / ${chosen.item.folder}` : ''})</small> to <strong>{target.name}</strong>?</p>
        <ul className="mw-link-terms">
          <li>The text is shown beside this source as associated source text, as plain text.</li>
          <li>The link lasts until you close either folder or quit MultiWell. It is not remembered.</li>
          <li>No file is changed, copied or processed. If the text file changes, MultiWell stops showing it.</li>
        </ul>
        {error && <p className="mw-inspector-refusal" role="alert">{error}</p>}
        <div className="mw-link-actions">
          <button type="button" onClick={() => { setChosen(null); setError(''); }} disabled={busy}>Choose another</button>
          <button type="button" className="primary" onClick={() => void confirm()} disabled={busy}>{busy ? 'Linking…' : 'Link text'}</button>
        </div>
      </>}
    </div>
  </Modal>;
}
