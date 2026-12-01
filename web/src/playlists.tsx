// Playlists of source moments, in order, and links across media (contract `organise:playlist` and the "links keep source
// anchors" part of `organise` and `source`; C6). Drawn in drawings/organise.html and source.html.
// Everything is saved with ticket 14's verbs and nothing else: a playlist is a `type:'playlist'` entry whose items are
// anchors (a path in one of the vault's folders, and a moment {start, end}, a {page} or a {slide}; none for a picture);
// a link is a `type:'link'` entry of exactly two anchors. Each change sends the whole entry with the revision shown
// (`tasks.saveOrganisation`); a stale one is refused by the engine in words and offered a reload. The renderer never
// sends or makes a fingerprint: an anchor without one takes its record's in the engine (organisation_store.py).
// Before a saved anchor is opened, its record is read (`tasks.itemRecord`): an original whose bytes changed since the
// anchor was saved is said in the bottom status, with Open anyway, rather than opened silently at a place that may now
// be elsewhere. Play in order and a link waiting for its second place are held here, outside any screen, so they
// survive moving between Explore and the viewers; both are said in the bottom status bar only, never as a banner.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowDown, ArrowUp, Link2, ListPlus, Play } from 'lucide-react';
import type { BrowseController } from './mediawell-browse-controller';
import type { CollectionItem } from './mediawell-browse-state';
import { stamp } from './session-types';
import { pathIn, plural, type VaultView } from './vault-api';
import { taskBridge, type FindHit, type ItemRecord, type Kind, type Organisation, type OrganisationDraft, type OrganisationItem, type SourcePlace } from './tasks-api';
import type { OrganiseState } from './organise-state';
import './playlists.css';

/** A place in a source as it is saved: a path in one of the vault's folders, and where in it. */
export type Anchor = { path: string; place?: SourcePlace; fingerprint?: string };
/** The item of the open vault at a vault path, or null when it is not listed now. */
export type Locate = (path: string) => CollectionItem | null;
/** Opens an item in its viewer at the place in `hit` (the app's showItem). */
export type Show = (item: CollectionItem, hit: FindHit | null) => void;
type Said = { text: string; warn?: boolean; conflict?: boolean } | null;

const MAX_ITEMS = 500;
const MAX_NAME = 120;
const CHANGED = /changed since it was shown/;

/** The item a path is, among the folders of the open vault, or null. An indexed path starts with the folder's id, not its name. */
export function locate(browse: BrowseController, view: VaultView & { folders: (VaultView['folders'][number] & { location?: { locationId: string } | null })[] }, path: string | null): CollectionItem | null {
  if (!path) return null;
  for (const folder of view.folders) {
    const key = folder.location?.locationId;
    const held = key ? browse.state.collections[key] : null;
    const found = held?.items.find(item => pathIn(folder.folderId, item) === path);
    if (found) return found;
  }
  return null;
}

// ---- words and drafts (pure) ----

const clock = (seconds: number) => stamp(seconds) || '00:00';
/** Where in its source an anchor is, as a person says it: "at 12:40", "12:40–13:25", "page 4", "slide 2"; nothing for a whole item. */
export function placeWords(place?: SourcePlace): string {
  if (!place) return '';
  if ('start' in place) return place.end > place.start ? `${clock(place.start)}–${clock(place.end)}` : `at ${clock(place.start)}`;
  return 'page' in place ? `page ${place.page}${place.figure ? `, Figure ${place.figure}` : ''}` : `slide ${place.slide}`;
}
export const nameOf = (path: string, find: Locate) => find(path)?.name ?? path.split('/').pop() ?? path;
/** An anchor in a list: the item's name and its place, "Interview-01.wav · 12:40–13:25". */
export const anchorWords = (anchor: Anchor, find: Locate) => [nameOf(anchor.path, find), placeWords(anchor.place)].filter(Boolean).join(' · ');
export const sameAnchor = (a: Anchor, b: Anchor) => a.path === b.path && JSON.stringify(a.place ?? null) === JSON.stringify(b.place ?? null);

/** The place of an Explore result: its start–end, page or slide. */
export function placeOfHit(place: FindHit['place']): SourcePlace | undefined {
  if (typeof place.start === 'number') return { start: place.start, end: typeof place.end === 'number' && place.end >= place.start ? place.end : place.start };
  if (typeof place.page === 'number') return { page: place.page };
  if (typeof place.slide === 'number') return { slide: place.slide };
  return undefined;
}
/** The moment, page or slide a viewer opens an anchor at, as the app's showItem reads a result. */
export function anchorHit(vault: string, anchor: Anchor, item: CollectionItem): FindHit {
  const place = anchor.place;
  return { id: `saved:${anchor.path}`, vault_id: vault, path: anchor.path, name: item.name, kind: item.kind as Kind, text: null, score: 0,
    place: !place ? {} : 'start' in place ? { start: place.start, end: place.end } : 'page' in place ? { page: place.page, ...(place.figure ? { figure: place.figure } : {}) } : { slide: place.slide } };
}

/** A saved entry as a change sends it: its id, type, name and parts, never its dates. */
function draftOf(entry: Organisation, items: OrganisationItem[]): OrganisationDraft {
  return { id: entry.id, type: entry.type, name: entry.name, ...(entry.filter ? { filter: entry.filter } : {}), ...(entry.layout ? { layout: entry.layout } : {}), items };
}
const itemOf = (anchor: Anchor): OrganisationItem => ({ path: anchor.path, ...(anchor.fingerprint ? { fingerprint: anchor.fingerprint } : {}), ...(anchor.place ? { place: anchor.place } : {}) });
/** The playlist with the moment at `index` moved one place up (-1) or down (+1), or null at either end. */
export function moved(entry: Organisation, index: number, delta: -1 | 1): OrganisationDraft | null {
  const items = [...(entry.items ?? [])], to = index + delta;
  if (index < 0 || index >= items.length || to < 0 || to >= items.length) return null;
  [items[index], items[to]] = [items[to], items[index]];
  return draftOf(entry, items);
}
/** The playlist with one moment taken out. */
export const without = (entry: Organisation, index: number) => draftOf(entry, (entry.items ?? []).filter((_, n) => n !== index));
/** The playlist with the anchor added at the end, or the reason it cannot be. */
export function withAnchor(entry: Organisation, anchor: Anchor, find: Locate): OrganisationDraft | string {
  const items = entry.items ?? [];
  if (items.some(item => sameAnchor(item, anchor))) return `${anchorWords(anchor, find)} is already in ${entry.name}.`;
  if (items.length >= MAX_ITEMS) return `${entry.name} already holds ${MAX_ITEMS} moments, the most a playlist can hold.`;
  return draftOf(entry, [...items, itemOf(anchor)]);
}
/** A new link between two anchors; its name says both, cut to what a name can hold. */
export const linkDraft = (name: string, from: Anchor, to: Anchor): OrganisationDraft => ({ type: 'link', name: name.trim().slice(0, MAX_NAME), items: [itemOf(from), itemOf(to)] });

/** What saved organisation includes the item at `path`: the playlists with its places in them, the galleries it would
 *  show in (listed in it, or its record's categories and kind fit the gallery's), and the links with their other end. */
export function memberships(entries: Organisation[], path: string, record?: Pick<ItemRecord, 'kind' | 'tags'> | null) {
  const tags = record ? new Set([...record.tags.person, ...record.tags.machine]) : null;
  const fits = (entry: Organisation) => (entry.items ?? []).some(item => item.path === path) || (!!record && !!tags
    && (!entry.filter?.category || tags.has(entry.filter.category)) && (!entry.filter?.kinds || entry.filter.kinds.includes(record.kind)));
  return {
    playlists: entries.filter(entry => entry.type === 'playlist').flatMap(entry => {
      const at = (entry.items ?? []).flatMap((item, index) => item.path === path ? [{ index, item }] : []);
      return at.length ? [{ entry, at }] : [];
    }),
    galleries: entries.filter(entry => entry.type === 'gallery' && fits(entry)),
    links: entries.filter(entry => entry.type === 'link' && entry.items?.length === 2 && entry.items.some(item => item.path === path)).map(entry => {
      const [a, b] = entry.items!;
      // A link between two places of this one item leads to the second; otherwise to the end that is elsewhere.
      return { entry, other: a.path === path ? b : a };
    }),
  };
}

// ---- what outlives a screen: Play in order, a link waiting for its second place, and a report about an original ----

type Shared = {
  run: { vault: string; entry: Organisation; index: number } | null;
  linking: { vault: string; anchor: Anchor; words: string } | null;
  notice: { vault: string; text: string; open?: () => void } | null;
};
let shared: Shared = { run: null, linking: null, notice: null };
const listeners = new Set<() => void>();
const put = (next: Partial<Shared>) => { shared = { ...shared, ...next }; listeners.forEach(listener => listener()); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const useShared = () => useSyncExternalStore(subscribe, () => shared);
/** For the fixtures: forget anything held, as a new window would. */
export const forgetShared = () => put({ run: null, linking: null, notice: null });

/** Why an anchor should not be opened without asking: its original's bytes are not the ones it was saved on. Read from
 *  the item's record; null when nothing says so (or the record cannot be read: the viewer says that itself). */
async function changedWords(vault: string, anchor: Anchor, find: Locate): Promise<string | null> {
  const bridge = taskBridge();
  if (!bridge?.itemRecord) return null;
  let record: ItemRecord;
  try { record = await bridge.itemRecord(vault, anchor.path); } catch { return null; }
  const other = !!anchor.fingerprint && !!record.fingerprint && anchor.fingerprint !== record.fingerprint;
  if (record.original !== 'changed' && !other) return null;
  const where = placeWords(anchor.place);
  return `${nameOf(anchor.path, find)} has changed since this was saved${where ? `, so ${where} may not be the same place now` : ''}.`;
}

/** Opens a saved anchor in its viewer at its place, unless its original changed since: that is said in the bottom
 *  status with Open anyway. An item that is not listed now (its folder away or the file gone) is said, not guessed. */
export async function openSaved(vault: string, anchor: Anchor, find: Locate, show: Show, force = false): Promise<boolean> {
  const item = find(anchor.path);
  if (!item) { put({ notice: { vault, text: `${nameOf(anchor.path, find)} is not in the folders listed now, so it cannot be opened.` } }); return false; }
  if (!force) {
    const changed = await changedWords(vault, anchor, find);
    if (changed) { put({ notice: { vault, text: changed, open: () => void openSaved(vault, anchor, find, show, true) } }); return false; }
  }
  put({ notice: null });
  show(item, anchorHit(vault, anchor, item));
  return true;
}

/** Play in order: the playlist's first moment opens at its start; Next and Previous in the bottom status open the others. */
export function playInOrder(vault: string, entry: Organisation, find: Locate, show: Show) {
  if (!entry.items?.length) return;
  put({ run: { vault, entry, index: 0 } });
  void openSaved(vault, entry.items[0], find, show);
}
function step(delta: -1 | 1, find: Locate, show: Show) {
  const run = shared.run;
  if (!run?.entry.items) return;
  const index = run.index + delta;
  if (index < 0 || index >= run.entry.items.length) return;
  put({ run: { ...run, index } });
  void openSaved(run.vault, run.entry.items[index], find, show);
}

/** The bottom status while a playlist plays in order, a link waits for its second place, or an original changed. */
export function PlaylistStatus({ vault, find, show }: { vault: string | undefined; find: Locate; show: Show }) {
  const { run, linking, notice } = useShared();
  const mine = <T extends { vault: string } | null>(held: T) => held && held.vault === vault ? held : null;
  const playing = mine(run), waiting = mine(linking), said = mine(notice);
  if (!playing && !waiting && !said) return null;
  const count = playing?.entry.items?.length ?? 0;
  return <span className="pl-status" data-part="playlist-status">
    {said && <span role="alert" data-part="anchor-notice">{said.text}{said.open && <> <button type="button" className="vf-link" onClick={said.open}>Open anyway</button></>}
      {' '}<button type="button" className="vf-link" onClick={() => put({ notice: null })}>Dismiss</button></span>}
    {playing && <span role="status" data-part="playing">Playing {playing.entry.name} in order · {playing.index + 1} of {count}
      {' '}<button type="button" className="vf-link" disabled={playing.index === 0} onClick={() => step(-1, find, show)}>Previous</button>
      {' '}<button type="button" className="vf-link" disabled={playing.index >= count - 1} onClick={() => step(1, find, show)}>Next</button>
      {' '}<button type="button" className="vf-link" onClick={() => put({ run: null })}>Stop</button></span>}
    {waiting && <span role="status" data-part="linking">Linking from {waiting.words}. Open the other place and choose Link here.
      {' '}<button type="button" className="vf-link" onClick={() => put({ linking: null })}>Cancel link</button></span>}
  </span>;
}

// ---- in the viewers and in Explore: Add to playlist… and Link to… ----

/** Closes a popover on a click outside it or Escape. */
export function useDismiss(open: boolean, close: () => void) {
  const wrap = useRef<HTMLSpanElement>(null);
  const shut = useRef(close); shut.current = close;
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (!wrap.current?.contains(event.target as Node)) shut.current(); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); shut.current(); } };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', escape, true); };
  }, [open]);
  return wrap;
}

/** The button's class in its screen, and where its popover opens: above it (`up`), and from its left edge (`start`) rather than its right. */
type Look = { className: string; up?: boolean; start?: boolean };

/** "Add to playlist…": the anchor in view goes at the end of an existing playlist, or into a new one named here. */
export function AddToPlaylist({ organised, anchor, find, look }: { organised: OrganiseState; anchor: Anchor; find: Locate; look: Look }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  const wrap = useDismiss(open, () => setOpen(false));
  const playlists = (organised.saved?.entries ?? []).filter(entry => entry.type === 'playlist');
  // The anchor as it was when the popover opened: a recording keeps playing, but the moment chosen is the one asked about.
  const held = useRef(anchor);
  const words = anchorWords(held.current, find);
  const add = async (entry?: Organisation) => {
    if (busy) return;
    const draft = entry ? withAnchor(entry, held.current, find) : { type: 'playlist' as const, name: name.trim(), items: [itemOf(held.current)] };
    if (typeof draft === 'string') { setSaid({ text: draft, warn: true }); return; }
    setBusy(true); setSaid(null);
    const answer = await organised.save(draft);
    setBusy(false);
    if (typeof answer === 'string') { setSaid({ text: answer, warn: true, conflict: CHANGED.test(answer) }); return; }
    setOpen(false); setName('');
    setSaid({ text: `Added to ${answer.name}.` });
  };
  return <span className="pl-wrap" ref={wrap}>
    <button type="button" className={look.className} aria-haspopup="dialog" aria-expanded={open} disabled={!organised.available}
      onClick={() => { held.current = anchor; setSaid(null); setOpen(value => !value); }}><ListPlus size={15} aria-hidden="true" /><span>Add to playlist…</span></button>
    {open && <div className={`pl-pop${look.up ? ' up' : ''}${look.start ? ' start' : ''}`} role="dialog" aria-label="Add to playlist" data-part="add-to-playlist">
      <b className="pl-what">Add {words}</b>
      {organised.error && <p className="pl-warn" role="alert">{organised.error}</p>}
      {!organised.saved && !organised.error && <p className="pl-mut" role="status">Reading the playlists…</p>}
      {organised.saved && (playlists.length
        ? <div className="pl-choices" role="group" aria-label="Playlists">{playlists.map(entry => <button key={entry.id} type="button" className="pl-choice" disabled={busy} onClick={() => void add(entry)}>
          <span>{entry.name}</span><small>{plural(entry.items?.length ?? 0, 'moment')}</small></button>)}</div>
        : <p className="pl-mut">No playlist yet. Name the first one.</p>)}
      <form className="pl-new" onSubmit={event => { event.preventDefault(); if (name.trim()) void add(); }}>
        <input aria-label="New playlist name" placeholder="New playlist name" maxLength={MAX_NAME} value={name} onChange={event => setName(event.target.value)} />
        <button type="submit" className="pl-btn pri" disabled={!name.trim() || busy || !organised.saved}>Create and add</button>
      </form>
      {said?.warn && <p className="pl-warn" role="alert">{said.text}</p>}
      {said?.conflict && <button type="button" className="pl-btn" onClick={() => { void organised.reload(); setSaid(null); }}>Reload the playlists</button>}
    </div>}
    {said && !said.warn && !open && <span className="pl-said" role="status">{said.text}</span>}
  </span>;
}

/** "Link to…": this place is held, the person opens the other place, and there "Link here" saves the pair as a link. */
export function LinkTo({ vault, organised, anchor, find, look }: { vault: string; organised: OrganiseState; anchor: Anchor; find: Locate; look: Look }) {
  const { linking } = useShared();
  const from = linking && linking.vault === vault ? linking : null;
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  const held = useRef(anchor);
  const wrap = useDismiss(open, () => setOpen(false));
  const here = from && sameAnchor(from.anchor, anchor);
  if (!from || here) return <span className="pl-wrap">
    <button type="button" className={look.className} aria-pressed={!!here} disabled={!organised.available}
      onClick={() => { setSaid(null); put({ linking: here ? null : { vault, anchor, words: anchorWords(anchor, find) } }); }}><Link2 size={15} aria-hidden="true" /><span>{here ? 'Linking from here' : 'Link to…'}</span></button>
    {said && <span className="pl-said" role="status">{said.text}</span>}
  </span>;
  const save = async () => {
    if (busy || !name.trim()) return;
    setBusy(true); setSaid(null);
    const answer = await organised.save(linkDraft(name, from.anchor, held.current));
    setBusy(false);
    if (typeof answer === 'string') { setSaid({ text: answer, warn: true, conflict: CHANGED.test(answer) }); return; }
    setOpen(false); put({ linking: null });
    setSaid({ text: `Linked to ${from.words}.` });
  };
  return <span className="pl-wrap" ref={wrap}>
    <button type="button" className={look.className} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => { held.current = anchor; setName(`${from.words} and ${anchorWords(anchor, find)}`.slice(0, MAX_NAME)); setSaid(null); setOpen(value => !value); }}><Link2 size={15} aria-hidden="true" /><span>Link here</span></button>
    {open && <div className={`pl-pop${look.up ? ' up' : ''}${look.start ? ' start' : ''}`} role="dialog" aria-label="Link two places" data-part="link-here">
      <b className="pl-what">Link {from.words} and {anchorWords(held.current, find)}</b>
      <p className="pl-mut">Both places keep their moment, page or slide. The originals stay where they are.</p>
      <form className="pl-new" onSubmit={event => { event.preventDefault(); void save(); }}>
        <input aria-label="Link name" maxLength={MAX_NAME} value={name} onChange={event => setName(event.target.value)} />
        <button type="submit" className="pl-btn pri" disabled={!name.trim() || busy || !organised.saved}>Save link</button>
      </form>
      {said?.warn && <p className="pl-warn" role="alert">{said.text}</p>}
      {said?.conflict && <button type="button" className="pl-btn" onClick={() => { void organised.reload(); setSaid(null); }}>Reload saved organisation</button>}
    </div>}
  </span>;
}

/** The viewers' two actions for the place in view. */
export function SourceActions({ vault, organised, anchor, find, look }: { vault: string; organised: OrganiseState; anchor: Anchor; find: Locate; look: Look }) {
  return <><AddToPlaylist organised={organised} anchor={anchor} find={find} look={look} /><LinkTo vault={vault} organised={organised} anchor={anchor} find={find} look={look} /></>;
}

// ---- in the record panel: what includes this item, each opening there ----

const KIND_WORD: Record<string, string> = { image: 'picture', audio: 'recording', video: 'recording', pdf: 'document', document: 'document', text: 'document' };

export function RecordOrganisation({ organised, path, record, find, onOpenAnchor, onOpenEntry }: {
  organised: OrganiseState; path: string; record: ItemRecord | null; find: Locate;
  onOpenAnchor?: (anchor: Anchor) => void; onOpenEntry?: (entry: Organisation) => void;
}) {
  const found = organised.saved ? memberships(organised.saved.entries, path, record) : null;
  const none = found && !found.playlists.length && !found.galleries.length && !found.links.length;
  return <section className="sr-part" data-part="organisation" aria-label="Playlists, galleries and links">
    <h3>Playlists, galleries and links</h3>
    {organised.error && <p className="sr-none" role="alert">{organised.error}</p>}
    {!found && !organised.error && <p className="sr-none" role="status">Reading saved organisation…</p>}
    {none && <p className="sr-none">Not in a playlist, gallery or link yet.</p>}
    {found && (found.playlists.length > 0 || found.galleries.length > 0) && <ul className="pl-in">
      {found.playlists.map(({ entry, at }) => <li key={entry.id} data-playlist={entry.id}>
        <span><b>{entry.name}</b> <small>Playlist · {at.map(({ index, item }) => [`${index + 1} of ${entry.items!.length}`, placeWords(item.place)].filter(Boolean).join(', ')).join('; ')}</small></span>
        {onOpenEntry && <button type="button" className="sr-btn" onClick={() => onOpenEntry(entry)}>Open playlist</button>}</li>)}
      {found.galleries.map(entry => <li key={entry.id} data-gallery={entry.id}>
        <span><b>{entry.name}</b> <small>Gallery</small></span>
        {onOpenEntry && <button type="button" className="sr-btn" onClick={() => onOpenEntry(entry)}>Open gallery</button>}</li>)}
    </ul>}
    {found && found.links.length > 0 && <>
      <h4>Related media</h4>
      <ul className="pl-in">{found.links.map(({ entry, other }) => <li key={entry.id} data-link={entry.id}>
        <span><b className="mw-name" title={anchorWords(other, find)}>{anchorWords(other, find)}</b> <small>linked to this {KIND_WORD[record?.kind ?? ''] ?? 'item'} · {entry.name}</small></span>
        {onOpenAnchor && <button type="button" className="sr-btn" onClick={() => onOpenAnchor(other)}>{placeWords(other.place) ? `Open ${placeWords(other.place)}` : `Open ${nameOf(other.path, find)}`}</button>}</li>)}</ul>
    </>}
  </section>;
}

// ---- in Organise: the Playlist tab ----

/** The playlists, the chosen one's moments in order with Move up and Move down (one save each), and Play in order. */
export function PlaylistTab({ vault, organised, find, show, chosen, onChoose, onSaid }: {
  vault: string; organised: OrganiseState; find: Locate; show: Show;
  chosen: string | null; onChoose: (id: string) => void;
  /** The side's status line: what a change did, or the engine's words for why not. */
  onSaid: (said: Said) => void;
}) {
  const [busy, setBusy] = useState(false);
  const playlists = (organised.saved?.entries ?? []).filter(entry => entry.type === 'playlist');
  const entry = playlists.find(each => each.id === chosen) ?? playlists[0] ?? null;
  const items = entry?.items ?? [];
  const change = async (draft: OrganisationDraft | null, done: string) => {
    if (!draft || busy) return;
    setBusy(true); onSaid(null);
    const answer = await organised.save(draft);
    setBusy(false);
    onSaid(typeof answer === 'string' ? { text: answer, warn: true, conflict: CHANGED.test(answer) } : { text: done });
  };
  return <div data-state="playlist">
    {playlists.length > 1 && <div className="fo-seg pl-pick" role="group" aria-label="Playlists">{playlists.map(each => <button key={each.id} type="button" aria-pressed={each.id === entry?.id} onClick={() => onChoose(each.id)}>{each.name}</button>)}</div>}
    {organised.saved && !playlists.length && <p className="mx-sum" data-state="empty">No playlist yet. Open a recording, a document or a picture and choose Add to playlist…, or name one here.</p>}
    {entry && <>
      <div className="pl-head"><h4 data-playlist-name>{entry.name}</h4><span className="mx-mut">{plural(items.length, 'moment')}</span><span className="mx-sp" />
        <button type="button" className="vs-btn pri" disabled={!items.length} onClick={() => playInOrder(vault, entry, find, show)}><Play size={14} aria-hidden="true" />Play in order</button></div>
      {!items.length && <p className="mx-mut">Nothing in it yet. Add a moment, a page or a picture with Add to playlist… where it opens.</p>}
      <ol className="pl-items" data-playlist={entry.id} aria-label={`Moments in ${entry.name}`}>{items.map((item, index) => <li key={`${index}:${item.path}:${placeWords(item.place)}`} data-path={item.path}>
        <span className="pl-n" aria-hidden="true">{index + 1}</span><span className="pl-it"><b className="mw-name" title={nameOf(item.path, find)}>{nameOf(item.path, find)}</b><span className="mx-mut">{placeWords(item.place) || 'whole item'}</span></span>
        <span className="pt-actions">
          <button type="button" className="vs-btn sm" onClick={() => void openSaved(vault, item, find, show)}>Open</button>
          <button type="button" className="vs-btn sm" disabled={busy || index === 0} onClick={() => void change(moved(entry, index, -1), `Moved ${anchorWords(item, find)} up.`)}><ArrowUp size={13} aria-hidden="true" />Move up</button>
          <button type="button" className="vs-btn sm" disabled={busy || index === items.length - 1} onClick={() => void change(moved(entry, index, 1), `Moved ${anchorWords(item, find)} down.`)}><ArrowDown size={13} aria-hidden="true" />Move down</button>
          <button type="button" className="vs-btn sm" disabled={busy} onClick={() => void change(without(entry, index), `Took ${anchorWords(item, find)} out of ${entry.name}. The original is unchanged.`)}>Take out</button>
        </span>
      </li>)}</ol>
      <p className="mx-mut">Sources stay in place. Playlist entries keep their source moments, pages and slides.</p>
    </>}
  </div>;
}

/** The side of the Playlist tab: name a new playlist, and the saved ones to choose or remove. */
export function PlaylistSide({ organised, chosen, onChoose, onSaid, busy: outside }: {
  organised: OrganiseState; chosen: string | null; onChoose: (id: string) => void; onSaid: (said: Said) => void; busy?: boolean;
}) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const playlists = (organised.saved?.entries ?? []).filter(entry => entry.type === 'playlist');
  const shown = playlists.find(each => each.id === chosen) ?? playlists[0] ?? null;
  const create = async () => {
    if (!name.trim() || busy) return;
    setBusy(true); onSaid(null);
    const answer = await organised.save({ type: 'playlist', name: name.trim(), items: [] });
    setBusy(false);
    if (typeof answer === 'string') { onSaid({ text: answer, warn: true, conflict: CHANGED.test(answer) }); return; }
    setName(''); onChoose(answer.id); onSaid({ text: `Saved the playlist “${answer.name}”. Add moments to it where they open.` });
  };
  const remove = async (entry: Organisation) => {
    const refused = await organised.remove(entry.id);
    setRemoving(null);
    onSaid(refused ? { text: refused, warn: true, conflict: CHANGED.test(refused) } : { text: `Removed “${entry.name}”. The records and originals are unchanged.` });
  };
  return <>
    <label className="og-name">Name <input aria-label="Playlist name" maxLength={MAX_NAME} value={name} placeholder="Name a new playlist" onChange={event => setName(event.target.value)} /></label>
    <div className="pt-actions"><button type="button" className="vs-btn pri" disabled={!name.trim() || busy || outside || !organised.available || !organised.saved} onClick={() => void create()}>Save playlist</button></div>
    <p className="mx-mut">A playlist keeps moments of recordings, pages and slides of documents, and pictures, in the order you choose.</p>
    <h4>Saved playlists</h4>
    {organised.saved && !playlists.length && <p className="mx-sum">No saved playlist yet.</p>}
    <ul className="og-list-saved">{playlists.map(entry => <li key={entry.id} data-playlist={entry.id} aria-current={shown?.id === entry.id || undefined}>
      <span><b>{entry.name}</b><small className="mx-mut">{plural(entry.items?.length ?? 0, 'moment')}</small></span>
      {removing === entry.id
        ? <span className="pt-actions"><button type="button" className="vs-btn sm" onClick={() => void remove(entry)}>Remove “{entry.name}”</button><button type="button" className="vs-btn sm" onClick={() => setRemoving(null)}>Keep</button></span>
        : <span className="pt-actions"><button type="button" className="vs-btn sm" onClick={() => onChoose(entry.id)}>Show</button><button type="button" className="vs-btn sm" onClick={() => setRemoving(entry.id)}>Remove</button></span>}
    </li>)}</ul>
  </>;
}
