import { useEffect, useMemo, useRef, useState } from 'react';
import { AudioLines, Columns2, ExternalLink, FileText, GripVertical, Image as ImageIcon, Play, TriangleAlert } from 'lucide-react';
import { AppWindow } from './app-window';
import type { BrowseController } from './mediawell-browse-controller';
import { PreviewQueue } from './mediawell-browse-previews';
import type { CollectionItem } from './mediawell-browse-state';
import { usePreview } from './mediawell-source-grid';
import { useOrganisations } from './organise-state';
import type { PhotoShell } from './photo-screen';
import { anchorWords, nameOf } from './playlists';
import { SelectionMedia, checkSelectionSource, isRecordingItem, useCheckedSelectionSource } from './selection-media';
import { kindOfPath, type OrganisationItem, type SelectionState } from './tasks-api';
import { pathIn, plural } from './vault-api';
import type { VaultSession } from './vault-session';
import './selection-screen.css';

const sourceKey = (anchor: OrganisationItem) => JSON.stringify([anchor.path, anchor.place, anchor.fingerprint, anchor.source_stamp]);
const NO_ITEMS: OrganisationItem[] = [];
function kindOf(anchor: OrganisationItem, item: CollectionItem | null) {
  const kind = item?.kind ?? kindOfPath(anchor.path);
  return kind === 'image' ? 'Picture' : kind === 'audio' || kind === 'video' ? 'Recording' : 'Document';
}
const stateWords = (state: SelectionState | undefined) => state === 'changed' ? 'This file has changed.' : 'This file has moved.';

function RowPreview({ item, stamp, kind, queue }: { item: CollectionItem | null; stamp?: string; kind: string; queue: PreviewQueue }) {
  const checked = useCheckedSelectionSource(item?.kind === 'image' ? item : null, stamp);
  const preview = usePreview(queue, item?.id ?? '', checked ? item?.previewUrl ?? null : null);
  const Icon = kind === 'Recording' ? AudioLines : kind === 'Picture' ? ImageIcon : FileText;
  return <span className="se-thumb" aria-hidden="true">{checked && preview?.state === 'ready' ? <img src={preview.url} alt="" /> : <Icon size={23} />}</span>;
}

type Props = {
  session: VaultSession;
  browse: BrowseController;
  shell: PhotoShell;
  id: string;
  onBack: () => void;
  onOpen: (item: CollectionItem, anchor: OrganisationItem) => void;
};

export function SelectionScreen({ session, browse, shell, id, onBack, onOpen }: Props) {
  const view = session.current!.view;
  const organised = useOrganisations(view.vaultId);
  const entry = organised.saved?.entries.find(entry => entry.type === 'selection' && entry.id === id);
  const items = entry?.items ?? NO_ITEMS;
  const states = organised.saved?.selection_states?.[id];
  const queue = useMemo(() => new PreviewQueue(), []);
  useEffect(() => () => queue.dispose(), [queue]);
  const { collections } = browse.state;
  const sources = useMemo(() => {
    const wanted = new Set(items.map(item => item.path));
    const found = new Map<string, CollectionItem>();
    for (const folder of view.folders) {
      if (!folder.location) continue;
      for (const item of collections[folder.location.locationId]?.items ?? []) {
        const path = pathIn(folder.folderId, item);
        if (wanted.delete(path)) found.set(path, item);
        if (!wanted.size) return found;
      }
    }
    return found;
  }, [items, view.folders, collections]);
  const find = (path: string) => sources.get(path) ?? null;
  const [selected, setSelected] = useState(0);
  const [compare, setCompare] = useState<{ rows: [number, number]; active: 0 | 1 } | null>(null);
  const [run, setRun] = useState<number | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [lost, setLost] = useState<Set<string>>(new Set());
  const [repair, setRepair] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const stop = useRef<AbortController | null>(null);
  useEffect(() => () => stop.current?.abort(), []);
  const original = (at: number) => items[at] ? find(items[at].path) : null;
  const stateAt = (at: number) => states?.[at] === 'changed' ? 'changed' : lost.has(sourceKey(items[at])) ? 'missing' : states?.[at];
  const available = (at: number) => !!items[at] && stateAt(at) === 'available' && original(at)?.availability === 'available';
  const next = (after: number) => items.findIndex((_anchor, at) => {
    if (at <= after || !available(at)) return false;
    const item = original(at);
    return !!item && isRecordingItem(item);
  });
  const advance = (after: number) => {
    const at = next(after);
    setRun(at < 0 ? null : at);
    if (at >= 0) setSelected(at);
  };

  async function update(replacement: OrganisationItem[]) {
    if (!entry || busy) return false;
    setBusy(true);
    setMessage('');
    const result = await organised.save({ id, type: 'selection', name: entry.name, items: replacement });
    await organised.reload();
    setBusy(false);
    if (typeof result === 'string') { setMessage(result); return false; }
    return true;
  }

  async function reorder(from: number, to: number) {
    setDrag(null);
    if (from === to || to < 0 || to >= items.length) return;
    setRun(null);
    const replacement = [...items];
    const [moved] = replacement.splice(from, 1);
    replacement.splice(to, 0, moved);
    if (await update(replacement)) {
      setSelected(to);
      setCompare(held => {
        if (!held) return null;
        const movedIndex = (at: number) => at === from ? to
          : from < to && at > from && at <= to ? at - 1
          : to < from && at >= to && at < from ? at + 1 : at;
        return { ...held, rows: [movedIndex(held.rows[0]), movedIndex(held.rows[1])] };
      });
    }
  }

  function unavailable(at: number) {
    const anchor = items[at];
    if (!anchor) return;
    setLost(old => {
      const unavailable = new Set(old);
      for (const item of items) {
        if (item.path === anchor.path && item.fingerprint === anchor.fingerprint) unavailable.add(sourceKey(item));
      }
      return unavailable;
    });
    if (run === at) advance(at);
    void organised.reload();
    browse.recheck();
  }

  async function openOriginal() {
    const item = original(selected);
    if (!item || !available(selected)) return;
    stop.current?.abort();
    const request = new AbortController();
    stop.current = request;
    const checked = await checkSelectionSource(item, items[selected].source_stamp, request.signal);
    if (stop.current === request) stop.current = null;
    if (request.signal.aborted) return;
    if (checked) onOpen(item, items[selected]);
    else unavailable(selected);
  }

  const candidates = repair === null || !query.trim() ? [] : view.folders.flatMap(folder =>
    (folder.location ? browse.state.collections[folder.location.locationId]?.items ?? [] : [])
      .filter(item => item.availability === 'available' && `${item.folder}/${item.name}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
      .slice(0, 20).map(item => ({ item, path: pathIn(folder.folderId, item), folder: folder.name }))).slice(0, 20);
  async function reconnect(path: string) {
    if (repair === null) return;
    const old = items[repair];
    const replacement = items.map((item, at) => at === repair ? { path, fingerprint: old.fingerprint, ...(old.place ? { place: old.place } : {}) } : item);
    if (await update(replacement)) { setRepair(null); setQuery(''); }
  }

  function choose(at: number) {
    stop.current?.abort();
    setRun(null);
    setSelected(at);
    setCompare(held => {
      if (!held) return null;
      if (held.rows[0] === at) return { ...held, active: 0 };
      if (held.rows[1] === at) return { ...held, active: 1 };
      const rows: [number, number] = [...held.rows];
      rows[held.active] = at;
      return { ...held, rows };
    });
  }

  function toggleCompare() {
    stop.current?.abort();
    setRun(null);
    if (compare) { setCompare(null); return; }
    const other = items.findIndex((_anchor, at) => available(at) && at !== selected);
    if (other < 0) return;
    setCompare({ rows: [selected, other], active: 1 });
    setSelected(other);
  }

  function media(at: number, playing = false) {
    const item = original(at);
    const anchor = items[at];
    if (anchor && item && available(at)) return <SelectionMedia
      key={`${at}:${sourceKey(anchor)}:${item.revision}:${playing ? 'play' : 'preview'}`}
      item={item} anchor={anchor} queue={queue} playing={playing}
      onFinished={() => advance(at)} onLost={() => unavailable(at)} />;
    const state = anchor && stateAt(at);
    return <div className="se-media se-message" role="status">
      {!anchor ? 'No items in this selection.' : state === undefined ? 'Checking the original…'
        : state === 'available' ? 'Waiting for the original to be listed…' : stateWords(state)}
    </div>;
  }

  const current = items[selected];
  return <AppWindow {...shell} back={{ label: `Back to ${view.name}`, onBack }}
    location={entry ? <span data-part="name"><b>{entry.name}</b><span className="se-count">, {plural(items.length, 'item')}</span></span> : 'Selection'}>
    <div className="se">
      <div className="se-tools">
        <button type="button" className="se-btn pri" data-part="play" disabled={!entry || next(-1) < 0} onClick={() => { setCompare(null); advance(-1); }}>
          <Play size={16} aria-hidden="true" />Play all
        </button>
        <button type="button" className="se-btn" data-part="compare" aria-pressed={!!compare}
          disabled={!compare && (!available(selected) || items.filter((_item, at) => available(at)).length < 2)} onClick={toggleCompare}>
          <Columns2 size={16} aria-hidden="true" />Compare
        </button>
        <span className="se-spacer" />
        <div data-part="actions">
          <button type="button" className="se-btn" disabled={!available(selected)} onClick={() => void openOriginal()}><ExternalLink size={15} aria-hidden="true" />Open original</button>
        </div>
      </div>
      {(message || organised.error) && <div className="se-error" role="alert">{message || organised.error}</div>}
      {!entry && !organised.error && <p className="se-wait" role="status">{organised.saved ? 'This selection is no longer saved.' : 'Reading the selection…'}</p>}
      {entry && <div className="se-body">
        <section className="se-list" data-part="list" aria-label="In this order">
          <h2>In this order</h2>
          <div className="se-rows">
            {items.map((anchor, index) => {
              const item = original(index);
              const state = stateAt(index);
              const gone = state === 'missing' || state === 'changed';
              const kind = kindOf(anchor, item);
              return <div key={`${sourceKey(anchor)}:${index}`} data-anchor-state={state ?? 'checking'}
                className={`se-row${index === selected ? ' sel' : ''}${gone ? ' gone' : ''}`}
                onDragOver={event => { if (drag !== null && !busy) event.preventDefault(); }}
                onDrop={event => { event.preventDefault(); if (drag !== null) void reorder(drag, index); }}>
                <button type="button" className="se-grip" aria-label={`Reorder item ${index + 1}`} aria-disabled={busy}
                  title="Drag, or use the up and down arrow keys" draggable={!busy}
                  onDragStart={event => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', String(index)); setDrag(index); }}
                  onDragEnd={() => setDrag(null)}
                  onKeyDown={event => {
                    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                    event.preventDefault();
                    void reorder(index, index + (event.key === 'ArrowUp' ? -1 : 1));
                  }}><GripVertical size={17} aria-hidden="true" /></button>
                <span className="se-number">{index + 1}</span>
                <button type="button" className="se-pick" aria-pressed={index === selected} onClick={() => choose(index)}>
                  <RowPreview item={gone ? null : item} stamp={anchor.source_stamp} kind={kind} queue={queue} />
                  <span className="se-row-words"><b title={anchorWords(anchor, find)}>{anchorWords(anchor, find)}</b>
                    <span className={gone ? 'se-gone' : 'se-kind'}>{gone && <TriangleAlert size={13} aria-hidden="true" />}{gone ? stateWords(state) : kind}</span>
                  </span>
                </button>
                {gone && <button type="button" className="se-btn sm" onClick={() => { setRepair(index); setQuery(''); }}>Find the file…</button>}
              </div>;
            })}
          </div>
        </section>
        <section className="se-stage" aria-label="Selection preview">
          {compare ? <div className="se-compare">
            {(['A', 'B'] as const).map((side, index) => {
              const pane = index === 0 ? 0 : 1;
              const at = compare.rows[pane];
              return <section className="se-pane" key={side} aria-label={`Comparison ${side}`}>
                {media(at)}
                <button type="button" className="se-caption se-side" aria-label={`Choose source for ${side}`}
                  aria-pressed={compare.active === pane} onClick={() => {
                    if (compare.active !== pane || selected !== at) choose(at);
                  }}>
                  <b>{side}</b><span>{items[at] && anchorWords(items[at], find)}</span>
                </button>
              </section>;
            })}
          </div> : <>
            {media(selected, run !== null)}
            {current && <div className="se-caption"><b>{selected + 1} of {items.length}</b><span>{anchorWords(current, find)}</span></div>}
            <div className="se-segments" aria-hidden="true">{items.map((anchor, index) =>
              <i key={index} className={selected === index ? 'current' : ''} style={{ flex: anchor.place && 'start' in anchor.place ? Math.max(anchor.place.end - anchor.place.start, 8) : 8 }} />)}</div>
          </>}
        </section>
      </div>}
      {repair !== null && items[repair] && <div className="vf-modal">
        <div className="vf-dialog" role="dialog" aria-modal="true" aria-label="Find the file">
          <h2>Find the file</h2><p>Choose the original for {nameOf(items[repair].path, find)} in this vault.</p>
          <label className="vf-field"><span>File name or folder</span><input type="search" value={query} onChange={event => setQuery(event.target.value)} autoFocus /></label>
          <div className="se-candidates">{candidates.map(candidate => <button type="button" key={candidate.path} disabled={busy}
            onClick={() => void reconnect(candidate.path)}>{[candidate.folder, candidate.item.folder, candidate.item.name].filter(Boolean).join(' / ')}</button>)}</div>
          {message && <p role="alert" className="vf-err">{message}</p>}
          <div className="vf-acts"><button type="button" onClick={() => setRepair(null)}>Cancel</button></div>
        </div>
      </div>}
    </div>
  </AppWindow>;
}
