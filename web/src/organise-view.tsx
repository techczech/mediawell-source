// Organise, a view of the Explore place (contract `organise`: states categories, playlist, gallery and empty; C3, C6),
// and a saved gallery reopened in Explore (`explore:gallery`). Drawn in drawings/organise.html and explore.html.
// Categories are several memberships per item: the person's own (their record's person tags, changed with
// `tasks.setCategories`, which touches nothing else in the record) beside those accepted from a model's suggestions,
// which change only through triage ("Review suggested categories"). A gallery is a named category, kind and layout,
// saved in the vault's record folder (`tasks.saveOrganisation`, `_multiwell/selections.md`) and reopened by name in
// Explore. Every change names the revision it was shown; a stale one is refused by the engine in words, shown here
// with a way to reload. Playlists keep the place for ticket 15.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CollectionItem } from './mediawell-browse-state';
import { plural, vaultRefusal } from './vault-api';
import { taskBridge, type ArchivePage, type ArchiveRow, type Kind, type Organisation, type OrganisationDraft, type Organisations, type TaskRow } from './tasks-api';
import { FILTERS, filterOf, type Filter } from './search-coverage';
import './process-triage.css';
import './organise-view.css';

export type OrganiseTab = 'categories' | 'playlist' | 'gallery';
type Layout = 'gallery' | 'list';
/** The item of the open vault at a vault path, or null when it is not listed. */
export type Locate = (path: string) => CollectionItem | null;

const sameKinds = (a: readonly string[] | undefined, b: readonly string[] | undefined) => !!a && !!b && a.length === b.length && a.every(kind => b.includes(kind));
/** The media filter a saved gallery names, or null when its kinds are not one of Explore's filters. */
export const filterFor = (kinds?: Kind[]): Filter | null => !kinds?.length ? 'all' : FILTERS.find(entry => sameKinds(entry.kinds, kinds))?.id ?? null;
const KIND_WORDS: Record<string, string> = { image: 'pictures', pdf: 'PDFs', document: 'documents', text: 'text files', audio: 'audio', video: 'video' };
/** What a gallery holds, in the drawing's words: "Pictures · Waterways · gallery". */
export function galleryWords(entry: Pick<Organisation, 'filter' | 'layout'>): string {
  const which = filterFor(entry.filter?.kinds);
  const media = which ? filterOf(which).label : (entry.filter?.kinds ?? []).map(kind => KIND_WORDS[kind] ?? kind).join(', ');
  return [media, entry.filter?.category ?? 'All categories', entry.layout === 'list' ? 'list' : 'gallery'].join(' · ');
}
const nameOf = (path: string, locate: Locate) => locate(path)?.name ?? path.split('/').pop() ?? path;

// ---- reading and changing what is saved ----

export type OrganiseState = ReturnType<typeof useOrganisations>;
/** The vault's saved organisation and its revision. A change names the revision shown; the answer replaces both. */
export function useOrganisations(vault: string) {
  const bridge = taskBridge();
  const [saved, setSaved] = useState<Organisations | null>(null);
  const [error, setError] = useState('');
  const turn = useRef(0);
  const available = !!bridge?.organisations && !!bridge.saveOrganisation;
  const reload = useCallback(async () => {
    const mine = ++turn.current;
    if (!bridge?.organisations) return;
    try { const found = await bridge.organisations(vault); if (mine === turn.current) { setSaved(found); setError(''); } }
    catch (failure) { if (mine === turn.current) { setSaved(null); setError(vaultRefusal(failure, "MultiWell could not read this vault's saved organisation. Nothing was changed.")); } }
  }, [bridge, vault]);
  useEffect(() => { setSaved(null); setError(''); void reload(); }, [reload]);
  /** Save an entry; the saved entry, or the person's sentence for why not. */
  const save = useCallback(async (entry: OrganisationDraft): Promise<Organisation | string> => {
    if (!bridge?.saveOrganisation || !saved) return 'Saved organisation cannot be changed by this version of the engine.';
    try { const answer = await bridge.saveOrganisation(vault, entry, saved.revision); ++turn.current; setSaved({ entries: answer.entries, revision: answer.revision }); return answer.entry; }
    catch (failure) { return vaultRefusal(failure, 'MultiWell could not save this. Nothing was changed.'); }
  }, [bridge, vault, saved]);
  const remove = useCallback(async (id: string): Promise<string | null> => {
    if (!bridge?.removeOrganisation || !saved) return 'Saved organisation cannot be changed by this version of the engine.';
    try { const answer = await bridge.removeOrganisation(vault, id, saved.revision); ++turn.current; setSaved(answer); return null; }
    catch (failure) { return vaultRefusal(failure, 'MultiWell could not remove this. Nothing was changed.'); }
  }, [bridge, vault, saved]);
  return { saved, error, available, reload, save, remove, galleries: (saved?.entries ?? []).filter(entry => entry.type === 'gallery') };
}

/** One page of accepted records, by category and kinds, read again when `refresh` changes. */
function useArchive(vault: string, tag: string, kinds: Kind[] | undefined, offset: number, refresh = 0) {
  const bridge = taskBridge();
  const [page, setPage] = useState<ArchivePage | null>(null);
  const [error, setError] = useState('');
  const key = kinds?.join('+') ?? '';
  useEffect(() => {
    let alive = true; setPage(null); setError('');
    if (bridge?.archiveItems) void bridge.archiveItems(vault, offset, tag || undefined, key ? key.split('+') as Kind[] : undefined)
      .then(value => { if (alive) setPage(value); }).catch(failure => { if (alive) setError(vaultRefusal(failure, "This vault's records could not be read.")); });
    return () => { alive = false; };
  }, [bridge, vault, tag, key, offset, refresh]);
  return { page, error, readable: !!bridge?.archiveItems };
}

/** Earlier and later pages of records. */
function usePaging() {
  const [offset, setOffset] = useState(0), [previous, setPrevious] = useState<number[]>([]);
  return { offset, reset: () => { setOffset(0); setPrevious([]); },
    back: previous.length ? () => { setOffset(previous[previous.length - 1]); setPrevious(previous.slice(0, -1)); } : null,
    next: (to: number | null) => to == null ? null : () => { setPrevious([...previous, offset]); setOffset(to); } };
}

function Pager({ paging, next }: { paging: ReturnType<typeof usePaging>; next: number | null }) {
  const later = paging.next(next);
  if (!paging.back && !later) return null;
  return <div className="pt-actions">{paging.back && <button type="button" className="vs-btn" onClick={paging.back}>Previous records</button>}{later && <button type="button" className="vs-btn" onClick={later}>Next records</button>}</div>;
}

/** The person's categories and those accepted from a model, apart: the same item belongs to each. */
function Memberships({ row }: { row: ArchiveRow }) {
  const own = row.person ?? [];
  const made = row.tags.filter(tag => !own.includes(tag));
  if (!row.tags.length) return <span className="og-none">{row.tagsLimited ? 'Categories omitted' : 'No categories'}</span>;
  return <span className="og-tags">{own.map(tag => <span key={`p:${tag}`} className="og-tag" data-by="person">{tag}</span>)}
    {made.map(tag => <span key={`m:${tag}`} className="og-tag" data-by="model" title="Accepted from a model's suggestions">{tag}</span>)}
    {row.tagsLimited && <span className="og-none">and more</span>}</span>;
}

/** Accepted records as tiles or a list, each opening its original. */
export function RecordsGrid({ rows, layout, locate, onOpen }: { rows: ArchiveRow[]; layout: Layout; locate: Locate; onOpen: (item: CollectionItem) => void }) {
  return <div className={layout === 'gallery' ? 'pt-archive-grid og-grid' : 'pt-archive-list og-list'} data-layout={layout}>{rows.map(row => {
    const item = locate(row.path);
    return <article key={row.path} data-kind={row.kind}>{item?.previewUrl && <img src={item.previewUrl} alt="" />}<b>{item?.name ?? nameOf(row.path, locate)}</b>
      <Memberships row={row} /><p>{row.description || 'No accepted description.'}</p>
      {item ? <button type="button" className="vs-btn sm" onClick={() => onOpen(item)}>Open original</button> : <span className="mx-mut">Original not listed or unavailable</span>}</article>;
  })}</div>;
}

function PageNotes({ page, error, readable, empty }: { page: ArchivePage | null; error: string; readable: boolean; empty: string }) {
  return <>{!readable && <p>Records cannot be read by this version of the engine.</p>}{error && <p role="alert">{error}</p>}
    {page?.unreadable ? <p role="alert">{plural(page.unreadable, 'record')} could not be read and {page.unreadable === 1 ? 'was' : 'were'} left out.</p> : null}
    {page && !page.items.length && <p className="mx-mut">{page.nextOffset != null ? `${empty} in this batch. Continue to the next records.` : empty}.</p>}</>;
}

// ---- Categories ----

type Editing = { path: string; name: string; state: 'loading' | 'ready' | 'saving' | 'conflict' | 'failed'; own: string[]; made: string[]; revision: string | null; word: string; message: string };

function CategoryEditor({ vault, editing, setEditing, onSaved }: { vault: string; editing: Editing; setEditing: (next: Editing | null) => void; onSaved: (name: string) => void }) {
  const bridge = taskBridge();
  const add = () => { const word = editing.word.trim(); if (!word) return; setEditing({ ...editing, own: editing.own.includes(word) ? editing.own : [...editing.own, word], word: '' }); };
  const save = async () => {
    if (!bridge?.setCategories) return;
    setEditing({ ...editing, state: 'saving', message: '' });
    try { await bridge.setCategories(vault, editing.path, editing.own, editing.revision); setEditing(null); onSaved(editing.name); }
    catch (failure) {
      const message = vaultRefusal(failure, 'MultiWell could not save these categories. Nothing was changed.');
      setEditing({ ...editing, state: /changed since it was shown/.test(message) ? 'conflict' : 'failed', message });
    }
  };
  if (editing.state === 'loading') return <div className="og-edit" role="status">Reading the record of {editing.name}…</div>;
  return <div className="og-edit" data-part="edit-categories">
    <b>Your categories for {editing.name}</b>
    <div className="og-tags">{editing.own.length ? editing.own.map(tag => <span key={tag} className="og-tag" data-by="person">{tag}
      <button type="button" aria-label={`Remove ${tag}`} onClick={() => setEditing({ ...editing, own: editing.own.filter(other => other !== tag) })}>×</button></span>) : <span className="og-none">None of your own yet.</span>}</div>
    <form className="og-add" onSubmit={event => { event.preventDefault(); add(); }}>
      <input aria-label="Add a category" maxLength={200} placeholder="Add a category" value={editing.word} onChange={event => setEditing({ ...editing, word: event.target.value })} />
      <button type="submit" className="vs-btn sm" disabled={!editing.word.trim()}>Add</button>
    </form>
    {editing.made.length > 0 && <p className="mx-mut">Accepted from a model's suggestions: {editing.made.join(', ')}. These change only in triage.</p>}
    {editing.message && <p className="og-warn" role="alert">{editing.message}</p>}
    <div className="pt-actions">
      {editing.state === 'conflict'
        ? <button type="button" className="vs-btn pri" data-part="reload-record" onClick={() => setEditing({ ...editing, state: 'loading', message: '' })}>Reload this record</button>
        : <button type="button" className="vs-btn pri" disabled={editing.state === 'saving'} onClick={() => void save()}>Save categories</button>}
      <button type="button" className="vs-btn" onClick={() => setEditing(null)}>Cancel</button>
    </div>
  </div>;
}

function CategoriesTab({ vault, locate, tagsTask, onReviewCategories, onSaved }: { vault: string; locate: Locate; tagsTask: TaskRow | null; onReviewCategories?: (taskId: string) => void; onSaved: (text: string) => void }) {
  const bridge = taskBridge();
  const [tag, setTag] = useState(''), [refresh, setRefresh] = useState(0);
  const paging = usePaging();
  const { page, error, readable } = useArchive(vault, tag, undefined, paging.offset, refresh);
  const [editing, setEditing] = useState<Editing | null>(null);
  // A record is read for its categories and revision when its editor opens, and again after a conflict.
  useEffect(() => {
    if (editing?.state !== 'loading' || !bridge?.itemRecord) return;
    let alive = true;
    const at = editing.path;
    void bridge.itemRecord(vault, at).then(record => { if (alive) setEditing(held => held?.path === at ? { ...held, state: 'ready', own: record.tags.person, made: record.tags.machine.filter(t => !record.tags.person.includes(t)), revision: record.revision } : held); })
      .catch(failure => { if (alive) setEditing(held => held?.path === at ? { ...held, state: 'failed', message: vaultRefusal(failure, "This item's record could not be read.") } : held); });
    return () => { alive = false; };
  }, [bridge, vault, editing?.path, editing?.state]);
  const editable = !!bridge?.setCategories && !!bridge.itemRecord;
  return <div data-state="categories">
    <div className="pt-actions og-controls"><label>Category <select aria-label="Category" value={tag} onChange={event => { setTag(event.target.value); paging.reset(); }}>
      <option value="">All categories</option>{[...new Set([...(tag ? [tag] : []), ...(page?.categories ?? [])])].map(value => <option key={value}>{value}</option>)}</select></label>
      <span className="og-key"><span className="og-tag" data-by="person">yours</span><span className="og-tag" data-by="model">accepted from a model</span></span></div>
    <p className="mx-sum">One item can belong to several categories.</p>
    <PageNotes page={page} error={error} readable={readable} empty="No accepted records with this category" />
    <div className="og-rows" role="list" aria-label="Items and their categories">{page?.items.map(row => <div key={row.path} className="og-row" role="listitem" data-path={row.path}>
      <div className="og-row-head"><b>{nameOf(row.path, locate)}</b><Memberships row={row} />
        {editable && editing?.path !== row.path && <button type="button" className="vs-btn sm" onClick={() => setEditing({ path: row.path, name: nameOf(row.path, locate), state: 'loading', own: [], made: [], revision: null, word: '', message: '' })}>Edit categories</button>}</div>
      {editing?.path === row.path && <CategoryEditor vault={vault} editing={editing} setEditing={setEditing} onSaved={name => { setRefresh(n => n + 1); onSaved(`Categories saved for ${name}.`); }} />}
    </div>)}</div>
    <Pager paging={paging} next={page?.nextOffset ?? null} />
    <div className="og-review">
      <button type="button" className="vs-btn" disabled={!tagsTask || !onReviewCategories} onClick={() => tagsTask && onReviewCategories?.(tagsTask.id)}>Review suggested categories</button>
      <small className="mx-mut">{tagsTask ? `Suggestions from ${tagsTask.name} wait in triage until you keep, edit or reject them.` : 'No task in this vault suggests categories yet. Make one in Process and triage.'}</small>
    </div>
  </div>;
}

// ---- Gallery ----

type Draft = { id?: string; name: string; category: string; media: Filter; layout: Layout };
const draftOf = (entry?: Organisation | null): Draft => entry ? { id: entry.id, name: entry.name, category: entry.filter?.category ?? '', media: filterFor(entry.filter?.kinds) ?? 'all', layout: entry.layout ?? 'gallery' } : { name: '', category: '', media: 'all', layout: 'gallery' };
const entryOf = (draft: Draft): OrganisationDraft => {
  const kinds = filterOf(draft.media).kinds;
  const filter = { ...(draft.category ? { category: draft.category } : {}), ...(kinds ? { kinds } : {}) };
  return { ...(draft.id ? { id: draft.id } : {}), type: 'gallery', name: draft.name.trim(), ...(Object.keys(filter).length ? { filter } : {}), layout: draft.layout };
};

function GalleryTab({ vault, locate, onOpen, draft, setDraft }: { vault: string; locate: Locate; onOpen: (item: CollectionItem) => void; draft: Draft; setDraft: (next: Draft) => void }) {
  const paging = usePaging();
  const { page, error, readable } = useArchive(vault, draft.category, filterOf(draft.media).kinds, paging.offset);
  const change = (next: Partial<Draft>) => { setDraft({ ...draft, ...next }); paging.reset(); };
  return <div data-state="gallery">
    <div className="pt-actions og-controls">
      <label>Category <select aria-label="Gallery category" value={draft.category} onChange={event => change({ category: event.target.value })}>
        <option value="">All categories</option>{[...new Set([...(draft.category ? [draft.category] : []), ...(page?.categories ?? [])])].map(value => <option key={value}>{value}</option>)}</select></label>
      <label>Media <select aria-label="Gallery media" value={draft.media} onChange={event => change({ media: event.target.value as Filter })}>{FILTERS.map(entry => <option key={entry.id} value={entry.id}>{entry.label}</option>)}</select></label>
      <div className="fo-seg" role="group" aria-label="Layout">{(['gallery', 'list'] as const).map(layout => <button key={layout} type="button" aria-pressed={draft.layout === layout} onClick={() => setDraft({ ...draft, layout })}>{layout === 'gallery' ? 'Gallery' : 'List'}</button>)}</div>
    </div>
    <p className="mx-sum" data-part="gallery-words">{galleryWords(entryOf(draft))}</p>
    <PageNotes page={page} error={error} readable={readable} empty="No accepted records match this gallery" />
    {page && <RecordsGrid rows={page.items} layout={draft.layout} locate={locate} onOpen={onOpen} />}
    <Pager paging={paging} next={page?.nextOffset ?? null} />
  </div>;
}

/** A gallery reopened in Explore by its name: its category, kind and layout, as it was saved. */
export function SavedGallery({ vault, entry, locate, onOpen, onChange, onClose }: { vault: string; entry: Organisation; locate: Locate; onOpen: (item: CollectionItem) => void; onChange: () => void; onClose: () => void }) {
  const paging = usePaging();
  const { page, error, readable } = useArchive(vault, entry.filter?.category ?? '', entry.filter?.kinds, paging.offset);
  return <section className="og-saved" data-state="gallery" aria-label={`Saved gallery ${entry.name}`}>
    <div className="og-saved-head"><h3 data-saved-name>{entry.name}</h3><span className="mx-mut" data-part="gallery-words">{galleryWords(entry)}</span><span className="mx-sp" />
      <button type="button" className="vs-btn" onClick={onChange}>Change organisation</button><button type="button" className="vs-btn" onClick={onClose}>Close gallery</button></div>
    <PageNotes page={page} error={error} readable={readable} empty="No accepted records match this gallery now" />
    {page && <RecordsGrid rows={page.items} layout={entry.layout ?? 'gallery'} locate={locate} onOpen={onOpen} />}
    {page && page.items.length > 0 && <p className="mx-mut" data-part="count">{plural(page.items.length, 'item')}{page.nextOffset != null ? ' in this batch' : ''}.</p>}
    <Pager paging={paging} next={page?.nextOffset ?? null} />
  </section>;
}

/** Explore's saved views: each gallery opens by name. */
export function SavedViews({ organised, onOpen, onOrganise }: { organised: OrganiseState; onOpen: (entry: Organisation) => void; onOrganise: () => void }) {
  return <section className="og-views" aria-label="Saved views" data-part="saved-views">
    <div className="og-saved-head"><h3>Saved views</h3><span className="mx-sp" /><button type="button" className="vs-btn" onClick={onOrganise}>Organise accepted records</button></div>
    {organised.error && <p className="og-warn" role="alert">{organised.error}</p>}
    {organised.saved && !organised.galleries.length && <p className="mx-mut">No saved gallery yet. Name one in Organise and it opens here.</p>}
    {organised.galleries.length > 0 && <div className="og-chips">{organised.galleries.map(entry => <button key={entry.id} type="button" className="vs-btn" data-gallery={entry.id} onClick={() => onOpen(entry)}>
      <b>{entry.name}</b><span className="mx-mut">{galleryWords(entry)}</span></button>)}</div>}
  </section>;
}

// ---- the view ----

export function OrganiseView({ vault, locate, organised, start, onOpen, onOpenInExplore, onReviewCategories, onBack }: {
  vault: string; locate: Locate; organised: OrganiseState;
  /** A saved gallery to change, or null for a new one. */
  start?: Organisation | null; onOpen: (item: CollectionItem) => void; onOpenInExplore: (entry: Organisation) => void;
  /** Review suggested categories: triage of the task that suggests them. */
  onReviewCategories?: (taskId: string) => void; onBack: () => void;
}) {
  const bridge = taskBridge();
  const [tab, setTab] = useState<OrganiseTab>(start ? 'gallery' : 'categories');
  const [draft, setDraft] = useState<Draft>(() => draftOf(start));
  const [status, setStatus] = useState<{ text: string; warn?: boolean; conflict?: boolean } | null>(null);
  const [savedNow, setSavedNow] = useState<Organisation | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  useEffect(() => { let alive = true; void bridge?.list(vault).then(rows => { if (alive) setTasks(rows); }).catch(() => {}); return () => { alive = false; }; }, [bridge, vault]);
  const tagsTask = useMemo(() => tasks.find(task => task.output.kind === 'tags') ?? null, [tasks]);
  const entries = organised.saved?.entries ?? [];
  const playlists = entries.filter(entry => entry.type === 'playlist');
  const named = draft.name.trim().length > 0;

  const edit = (next: Draft) => { setDraft(next); if (savedNow) setSavedNow(null); };
  const save = async () => {
    if (!named || busy) return;
    setBusy(true); setStatus(null);
    const answer = await organised.save(entryOf(draft));
    setBusy(false);
    if (typeof answer === 'string') { setStatus({ text: answer, warn: true, conflict: /changed since it was shown/.test(answer) }); return; }
    setDraft(draftOf(answer)); setSavedNow(answer);
    setStatus({ text: `Saved “${answer.name}”. It opens in Explore whenever you come back.` });
  };
  const remove = async (entry: Organisation) => {
    const refused = await organised.remove(entry.id);
    setRemoving(null);
    if (refused) { setStatus({ text: refused, warn: true, conflict: /changed since it was shown/.test(refused) }); return; }
    if (draft.id === entry.id) { setDraft(draftOf(null)); setSavedNow(null); }
    setStatus({ text: `Removed “${entry.name}”. The records and originals are unchanged.` });
  };

  return <div className="og-view" data-part="organise" data-tab={tab}>
    <div className="og-head"><div><small className="mx-mut">Explore / Organise</small><h2>Organise — reusable ways into the archive</h2></div><span className="mx-sp" />
      <button type="button" className="vs-btn" onClick={onBack}>Back to search</button></div>
    <div className="og-split">
      <section className="og-main" aria-label="Organise accepted material">
        <h3>Organise accepted material</h3>
        <div className="fo-seg" role="tablist" aria-label="Organise">{(['categories', 'playlist', 'gallery'] as const).map(id => <button key={id} type="button" role="tab" aria-selected={tab === id} aria-pressed={tab === id} onClick={() => setTab(id)}>
          {id === 'categories' ? 'Categories' : id === 'playlist' ? 'Playlist' : 'Gallery'}</button>)}</div>
        {tab === 'categories' && <CategoriesTab vault={vault} locate={locate} tagsTask={tagsTask} onReviewCategories={onReviewCategories} onSaved={text => setStatus({ text })} />}
        {tab === 'playlist' && <div data-state="playlist">
          <h4>Playlists</h4>
          <p>A playlist keeps moments from recordings, and pages and slides from documents, in the order you choose. The sources stay where they are.</p>
          <p className="mx-mut">Adding moments to a playlist is not available yet.</p>
          {playlists.length > 0 && <ul>{playlists.map(entry => <li key={entry.id}>{entry.name} · {plural(entry.items?.length ?? 0, 'moment')}</li>)}</ul>}
        </div>}
        {tab === 'gallery' && <GalleryTab vault={vault} locate={locate} onOpen={onOpen} draft={draft} setDraft={edit} />}
      </section>
      <section className="og-side" aria-label="Save this way into the archive">
        <h3>Save this way into the archive</h3>
        {tab === 'gallery' ? <>
          <label className="og-name">Name <input data-org-name aria-label="Gallery name" maxLength={120} value={draft.name} placeholder="Name this gallery" onChange={event => edit({ ...draft, name: event.target.value })} /></label>
          <p className="mx-mut">A gallery keeps its category, media and layout, and opens again by its name.</p>
          <div className="pt-actions">
            <button type="button" className="vs-btn pri" data-save-org disabled={!named || busy || !organised.available || !organised.saved} onClick={() => void save()}>{draft.id ? 'Save changes' : 'Save gallery'}</button>
            {draft.id && <button type="button" className="vs-btn" onClick={() => { setDraft({ ...draftOf(null), category: draft.category, media: draft.media, layout: draft.layout }); setSavedNow(null); setStatus(null); }}>New gallery</button>}
          </div>
          {!named && <small className="mx-mut" data-part="name-needed">Give the gallery a name to save it.</small>}
          <button type="button" className="vs-btn" disabled={!savedNow} onClick={() => savedNow && onOpenInExplore(savedNow)}>Open in Explore</button>
        </> : tab === 'categories'
          ? <p className="mx-mut">Your categories are saved in each item's record when you save them. They stay apart from categories accepted from a model.</p>
          : <p className="mx-mut">Playlists are saved here once adding moments is available.</p>}
        <p className={status?.warn ? 'og-warn' : 'mx-sum'} data-org-status role="status">{status?.text ?? (tab === 'gallery' ? (draft.id ? 'Saved. Change it and save again.' : 'Not saved yet.') : '')}</p>
        {status?.conflict && <button type="button" className="vs-btn" onClick={() => { void organised.reload(); setStatus({ text: 'Reloaded. Save again to keep your change.' }); }}>Reload saved organisation</button>}
        {organised.error && <p className="og-warn" role="alert">{organised.error}</p>}
        <p className="mx-mut">Different researchers can organise the same records differently.</p>
        <h4>Saved galleries</h4>
        {organised.saved && !organised.galleries.length && <p data-state="empty" className="mx-sum">No saved organisation yet. Name your first view.</p>}
        <ul className="og-list-saved">{organised.galleries.map(entry => <li key={entry.id} data-gallery={entry.id} aria-current={draft.id === entry.id || undefined}>
          <span><b>{entry.name}</b><small className="mx-mut">{galleryWords(entry)}</small></span>
          {removing === entry.id
            ? <span className="pt-actions"><button type="button" className="vs-btn sm" onClick={() => void remove(entry)}>Remove “{entry.name}”</button><button type="button" className="vs-btn sm" onClick={() => setRemoving(null)}>Keep</button></span>
            : <span className="pt-actions"><button type="button" className="vs-btn sm" onClick={() => onOpenInExplore(entry)}>Open</button>
              <button type="button" className="vs-btn sm" onClick={() => { setTab('gallery'); setDraft(draftOf(entry)); setSavedNow(entry); setStatus(null); }}>Edit</button>
              <button type="button" className="vs-btn sm" onClick={() => setRemoving(entry.id)}>Remove</button></span>}
        </li>)}</ul>
      </section>
    </div>
  </div>;
}
