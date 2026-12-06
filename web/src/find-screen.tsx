// Explore (contract `explore`, states semantic, text, names and none; C1, C3, C5, C6): one query, an explicit method
// (By meaning, Exact words, File names), a vault scope and a media filter, with a coverage line beside the results
// that says which method, which vaults, which media and how much was covered. It never claims that something is not
// there: no results keep the scope and coverage and offer Broaden and search again and Process missing coverage.
// The search is `tasks.find`: main names the vaults that are reachable now and looks again before anything is
// returned, so a vault that is not open comes back "not searched" with its reason, never silently left out.
// File names are matched in the granted folders of the chosen vaults and need no index. Exact words are
// found by the engine in records and transcripts, with no model. The words of coverage are made in search-coverage.ts.
// Organise is a view of this place (organise-view.tsx): categories, playlists and named galleries, and a saved gallery
// reopens here by its name with its category, kind and layout.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FileText, Film, Image as ImageIcon, Plus, Check } from 'lucide-react';
import { AppWindow } from './app-window';
import { PlaceSwitch, Switcher } from './vault-frame';
import type { FolderShell } from './folder-screen';
import type { BrowseController } from './mediawell-browse-controller';
import type { CollectionItem } from './mediawell-browse-state';
import type { VaultSession } from './vault-session';
import { plural, vaultRefusal, type VaultView } from './vault-api';
import { taskBridge, type ArchivePage, type EmbedCover, type FindAnswer, type FindHit } from './tasks-api';
import { FILTERS, METHODS, anchorLabel, coverLine, fieldWords, filterOf, placeWords, type Filter, type SearchMethod } from './search-coverage';
import { OrganiseView, SavedGallery, SavedViews, filterFor, useOrganisations } from './organise-view';
import type { Organisation } from './tasks-api';
import { AddToSelection } from './selection-add';
import { AddToPlaylist, locate, placeOfHit } from './playlists';
import './folder-screen.css';
import './vault-screens.css';
import './models-screens.css';
import './process-triage.css';
import './search-coverage.css';

export { placeWords, type Filter, type SearchMethod };

/** The item a hit is, among the folders of the open vault, or null (playlists.tsx, where saved places are found the same way). */
export { locate };
/** What Explore opens with when it is reached from a record panel: a playlist in Organise, or a gallery by its name. */
export type FindStart = { playlist: string } | { gallery: Organisation };

type CompletedSearch = {
  searched: { query: string; method: SearchMethod };
  vaults: string[];
  filter: Filter;
  answer: FindAnswer;
  covers: Record<string, EmbedCover | null>;
};

/** The matches the engine marked, by their offsets: never by matching the words again here. */
function Offsets({ text, offsets }: { text: string; offsets: [number, number][] }) {
  const parts: ReactNode[] = [];
  let at = 0;
  offsets.forEach(([start, end], index) => { if (start < at || end > text.length) return; parts.push(text.slice(at, start), <mark key={index}>{text.slice(start, end)}</mark>); at = end; });
  parts.push(text.slice(at));
  return <>{parts}</>;
}

function Marked({ text, terms }: { text: string; terms: string[] }) {
  if (!terms.length) return <>{text}</>;
  const pattern = new RegExp(`(${terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'ig');
  return <>{text.split(pattern).map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part)}</>;
}

const KindIcon = ({ kind }: { kind: string }) => kind === 'image' ? <ImageIcon size={16} aria-hidden="true" /> : kind === 'audio' || kind === 'video' ? <Film size={16} aria-hidden="true" /> : <FileText size={16} aria-hidden="true" />;

function ArchiveOrganisation({vault,browse,view,onOpen}: {vault:string; browse:BrowseController; view:VaultView; onOpen:(item:CollectionItem,hit:FindHit|null)=>void}) {
  const bridge = taskBridge();
  const [page, setPage] = useState<ArchivePage | null>(null);
  const [lastCategories, setLastCategories] = useState<{ vault: string; names: string[] } | null>(null);
  const [tag, setTag] = useState('');
  const [offset, setOffset] = useState(0);
  const [layout, setLayout] = useState('gallery');
  const [error, setError] = useState('');
  const [previous, setPrevious] = useState<number[]>([]);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    setPage(null);
    setError('');
    if (bridge?.archiveItems) {
      void bridge.archiveItems(vault, offset, tag || undefined)
        .then(value => {
          if (!alive) return;
          setPage(value);
          // Keep the category picker usable while another batch is loading or refused.
          setLastCategories({ vault, names: value.categories });
        })
        .catch(failure => { if (alive) setError(vaultRefusal(failure, 'This batch of accepted records could not be read.')); });
    }
    return () => { alive = false; };
  }, [bridge, vault, tag, offset, attempt]);
  const names = lastCategories?.vault === vault ? lastCategories.names : [];
  const categories = [...new Set([...(tag ? [tag] : []), ...names])];
  return <section className="pt-archive" aria-label="Explore accepted records">
    <div className="pt-actions">
      <h2>Explore processed data</h2>
      <label>Category <select value={tag} onChange={event => {
        setTag(event.target.value);
        setOffset(0);
        setPrevious([]);
      }}>
        <option value="">All categories</option>
        {categories.map(name => <option key={name}>{name}</option>)}
      </select></label>
      <label>View <select value={layout} onChange={event => setLayout(event.target.value)}>
        <option value="gallery">Gallery</option>
        <option value="list">Archive list</option>
      </select></label>
    </div>
    <p>Accepted descriptions and category tags from this vault's records. Open an item to see its original. To keep a category, media and layout as a named gallery, use Organise.</p>
    {!bridge?.archiveItems && <p>Archive records cannot be read by this version of the engine.</p>}{error && <p role="alert">{error}</p>}{page?.unreadable ? <p role="alert">{page.unreadable} unreadable records were left out.</p>:null}
    {page && <p>Categories shown come from this page of records.{page.categoriesLimited ? ' Some category names are omitted from this page.' : ''}</p>}
    {page && !page.items.length && <p>{page.nextOffset != null ? 'No matching accepted records in this batch. Continue to the next records.' : 'No matching accepted records in this batch.'}</p>}
    <div className={layout==='gallery'?'pt-archive-grid':'pt-archive-list'}>{page?.items.map(row=>{const item=locate(browse,view as never,row.path);return <article key={row.path}>{item?.previewUrl && <img src={item.previewUrl} alt=""/>}<b className="mw-name" title={item?.name ?? row.path}>{item?.name ?? row.path}</b><small>{row.kind} · {row.tags.join(', ') || (row.tagsLimited ? 'Categories omitted' : 'No categories')}{row.tagsLimited ? ' · additional categories omitted' : ''}</small><p>{row.description || 'No accepted description.'}</p>{item ? <button className="vs-btn" onClick={()=>onOpen(item,null)}>Open original</button> : <span>Original not listed or unavailable</span>}</article>;})}</div>
    <div className="pt-actions">
      {previous.length>0 && <button onClick={()=>{setOffset(previous[previous.length-1]);setPrevious(previous.slice(0,-1));}}>Previous records</button>}
      {error && <button type="button" className="vs-btn" onClick={() => setAttempt(n => n + 1)}>Retry this batch</button>}
      {page?.nextOffset != null && <button onClick={()=>{setPrevious([...previous,offset]);setOffset(page.nextOffset!);}}>Next records</button>}
    </div>
  </section>;
}

export function FindScreen({ session, browse, shell, initial, initialMethod = 'meaning', start = null, itemsLine = null, onVaults, onNew, onSwitch, onFiles, onModels, onOpenHere, onOpenElsewhere, onOpenSelection, onMakeSearchable, onReviewCategories, status }: {
  session: VaultSession; browse: BrowseController; shell: FolderShell; initial: string;
  /** The method Explore opens with: Make searchable's Explore exact words opens it on Exact words. */
  initialMethod?: SearchMethod;
  /** A playlist to show in Organise, or a gallery to reopen, when Explore is opened from an item's record panel. */
  start?: FindStart | null;
  /** The window bar and toolbar are the vault's, as in Files and Process and triage: its name, its item count and the three places. */
  itemsLine?: string | null; onVaults: () => void; onNew: () => void; onSwitch: (id: string) => void; onFiles: () => void; onModels: () => void;
  /** Opens a result of the open vault: the folder screen shows it, a moment or page given. */
  /** `searched` is what the results on screen were found with, so a way back to Explore can search the same way again. */
  onOpenHere: (item: CollectionItem, hit: FindHit | null, searched?: { query: string; method: SearchMethod }) => void;
  /** Opens a result of another vault: that vault is opened first. */
  onOpenElsewhere: (vaultId: string, hit: FindHit) => void;
  onOpenSelection?: (entry: Organisation) => void;
  /** Process missing coverage: the Make searchable view of the open vault. */
  onMakeSearchable: () => void;
  /** Review suggested categories, from Organise: triage of the task that suggests them. */
  onReviewCategories?: (taskId: string) => void;
  status?: ReactNode;
}) {
  const current = session.current!.view;
  const bridge = taskBridge();
  const all = useMemo(() => (session.vaults ?? []).some(vault => vault.vaultId === current.vaultId) ? session.vaults! : [current as VaultView, ...(session.vaults ?? [])], [session.vaults, current]);
  const [method, setMethod] = useState<SearchMethod>(initialMethod);
  const [query, setQuery] = useState(initial);
  const [asked, setAsked] = useState('');
  const [scope, setScope] = useState<string[]>([current.vaultId]);
  const [filter, setFilter] = useState<Filter>('all');
  const [completed, setCompleted] = useState<CompletedSearch | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const turn = useRef(0);
  const pendingNameSearch = useRef<string | null>(null);
  /** Organise, a view of this place, or a saved gallery reopened here by its name. */
  const organised = useOrganisations(current.vaultId);
  const [organising, setOrganising] = useState<{ start: Organisation | null; playlist?: string } | null>(() => start && 'playlist' in start ? { start: null, playlist: start.playlist } : null);
  const [gallery, setGallery] = useState<Organisation | null>(() => start && 'gallery' in start ? start.gallery : null);
  const shownVault = useRef(current.vaultId);
  useEffect(() => { if (shownVault.current === current.vaultId) return; shownVault.current = current.vaultId; setOrganising(null); setGallery(null); }, [current.vaultId]);
  const at = (path: string) => locate(browse, current as never, path);
  /** A saved gallery opens with its kind as the media filter here too, so a search from it keeps that scope, and the
   *  coverage line says that media before anything is searched. */
  const reopen = (entry: Organisation) => {
    setOrganising(null); setGallery(entry);
    const which = filterFor(entry.filter?.kinds);
    if (which && which !== filter) media(which);
  };
  const savedViews = organised.available ? <SavedViews organised={organised} onOpen={reopen} onOrganise={() => setOrganising({ start: null })} /> : null;
  const nameOf = (id: string) => all.find(vault => vault.vaultId === id)?.name ?? 'Another vault';
  const scopeMode = (vaults: string[]) => vaults.length === 1 && vaults[0] === current.vaultId ? 'this' : vaults.length === all.length ? 'all' : 'chosen';
  const mode = scopeMode(scope);
  const shownVaults = completed?.vaults ?? scope;
  const shownMode = scopeMode(shownVaults);
  const where = shownMode === 'this' ? current.name : shownMode === 'all' ? `all ${plural(shownVaults.length, 'vault')}`
    : shownVaults.length <= 3 ? shownVaults.map(nameOf).join(' + ') : plural(shownVaults.length, 'chosen vault');

  const search = async (text: string, vaults: string[], which: Filter, how: SearchMethod = method) => {
    const words = text.trim();
    if (!words) return;
    const mine = ++turn.current;
    setCompleted(null);
    if (!bridge) return;
    const searchId = how === 'names' ? crypto.randomUUID() : null;
    if (searchId) pendingNameSearch.current = searchId;
    setBusy(true); setError(''); setAsked(words);
    try {
      const kinds = filterOf(which).kinds;
      const found = await bridge.find(vaults, { query: words, ...(kinds ? { kinds } : {}), limit: 30,
        ...(how !== 'meaning' ? { method: how } : {}), ...(searchId ? { searchId } : {}) });
      // Exact words bring their own coverage, counted under the filter; meaning reads what each vault has made searchable.
      const held = how !== 'meaning' ? [] : await Promise.all(found.vaults.filter(line => line.searched).map(async line => [line.vault_id, await bridge.searchCoverage(line.vault_id).catch(() => null)] as const));
      if (mine === turn.current) {
        setCompleted({ searched: { query: words, method: how }, vaults, filter: which, answer: found, covers: Object.fromEntries(held) });
      }
    } catch (failure) { if (mine === turn.current) setError(vaultRefusal(failure, 'MultiWell could not search. Nothing was changed.')); }
    finally {
      if (pendingNameSearch.current === searchId) pendingNameSearch.current = null;
      if (mine === turn.current) setBusy(false);
    }
  };
  useEffect(() => {
    if (initial.trim()) void search(initial, scope, filter);
    return () => {
      ++turn.current;
      const id = pendingNameSearch.current;
      if (id) void bridge?.cancelFind?.(id).catch(() => {});
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const rerun = (vaults: string[], which: Filter, how: SearchMethod = method) => { if (asked) void search(query || asked, vaults, which, how); };
  const toggle = (id: string) => { const next = scope.includes(id) ? scope.filter(other => other !== id) : [...scope, id]; if (!next.length) return; setScope(next); rerun(next, filter); };
  const choose = (vaults: string[]) => { setScope(vaults); rerun(vaults, filter); };
  /** A method keeps the query: the same words are searched again its way. */
  const pick = (how: SearchMethod) => {
    if (how === method) return;
    ++turn.current; setBusy(false); setMethod(how); setCompleted(null);
    rerun(scope, filter, how);
  };
  const media = (which: Filter) => { setFilter(which); rerun(scope, which); };

  const resultQuery = completed?.searched.query ?? '';
  const terms = useMemo(() => [...new Set(resultQuery.toLowerCase().split(/\s+/).filter(term => term.length > 1))], [resultQuery]);
  const line = coverLine({ method: completed?.searched.method ?? method, filter: completed?.filter ?? filter,
    answer: completed?.answer ?? null, covers: completed?.covers ?? {}, nameOf, where });
  const results = completed?.answer.hits.length ?? 0;
  const nothing = !!completed && !busy && results === 0;
  const broader = filter !== 'all' || scope.length < all.length;
  const broaden = () => {
    const vaults = all.map(vault => vault.vaultId);
    setFilter('all'); setScope(vaults); void search(query || asked, vaults, 'all');
  };
  const here = scope.includes(current.vaultId);
  const select = (item: CollectionItem) => browse.toggle(item.id);

  return <AppWindow
    back={{ label: 'Your vaults', onBack: onVaults }}
    location={<><h1 ref={shell.heading} tabIndex={-1} className="fo-name vf-h1"><Switcher name={current.name} session={session} onVaults={onVaults} onNew={onNew} onSwitch={onSwitch} /></h1>{itemsLine && <span className="fo-count">{itemsLine}</span>}</>}
    find={null}
    bindings={shell.bindings} onPalette={shell.onPalette} onCheat={shell.onCheat} onSettings={shell.onSettings}
    status={<>{status}{busy && <span role="status"> · Searching…</span>}</>}>
    <div className="mx-fbar"><PlaceSwitch place="explore" onFiles={onFiles} onModels={onModels} onExplore={() => {}} /><span className="mx-sp" /><label><input type="checkbox" checked={current.localOnly} disabled={!!session.opening} onChange={() => void session.setLocalOnly(!current.localOnly)} /> Local only</label></div>
    <div className="mx-stage">
      {organising && <OrganiseView key={current.vaultId} vault={current.vaultId} locate={at} organised={organised} start={organising.start} playlist={organising.playlist} onOpen={(item, hit) => onOpenHere(item, hit ?? null)}
        onOpenInExplore={reopen} onReviewCategories={onReviewCategories} onBack={() => setOrganising(null)} />}
      {!organising && <div className="mx-explore">
        <section className="mx-ex-side" aria-label="Search this archive">
          <h2>Search this archive</h2>
          <form className="mx-ex-find" role="search" onSubmit={event => { event.preventDefault(); void search(query, scope, filter); }}>
            <label>Find <input ref={shell.findInput} type="search" aria-label="Find" maxLength={200} value={query} placeholder={mode === 'this' ? 'Find in this vault' : mode === 'all' ? 'Find across all vaults' : 'Find in the chosen vaults'} onChange={event => setQuery(event.target.value)} /></label>
            <button type="submit" className="vs-btn">Search</button>
          </form>
          <div className="fo-seg" role="group" aria-label="Search method" data-part="method">
            {METHODS.map(entry => <button key={entry.id} type="button" aria-pressed={method === entry.id} onClick={() => pick(entry.id)}>{entry.label}</button>)}
          </div>
          <div className="mx-chips" role="group" aria-label="Where to search" data-part="scope">
            <div className="fo-seg">
              <button type="button" aria-pressed={mode === 'this'} onClick={() => choose([current.vaultId])}>This vault</button>
              <button type="button" aria-pressed={mode === 'all'} onClick={() => choose(all.map(vault => vault.vaultId))}>All vaults</button>
            </div>
            <details><summary>Choose vaults ▾</summary><div className="pt-vaults">{all.map(vault => <label key={vault.vaultId}><input type="checkbox" checked={scope.includes(vault.vaultId)} onChange={() => toggle(vault.vaultId)} />{vault.name}</label>)}</div></details>
          </div>
          <label className="mx-ex-media">Media <select aria-label="Media" data-part="filters" value={filter} onChange={e => media(e.target.value as Filter)}>
            {FILTERS.map(entry => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
          </select></label>
          <p className="mx-mut" data-part="reads">{METHODS.find(entry => entry.id === method)!.reads}</p>
          <div className="mx-ex-cover" data-part="coverage" role="status">
            <p className="mx-ex-scope" data-part="searchscope">{line.scope}</p>
            {line.summary && <p className="mx-sum" data-part="summary">{line.summary}{line.dropped && ` ${line.dropped}`}</p>}
            {line.partial.map(entry => <p className="mx-sum warn" key={entry.vaultId} data-part="partial">{entry.text}</p>)}
            {line.notSearched.map(entry => <p className="mx-sum warn" key={entry.vaultId || 'unlisted'} data-part="notsearched">{entry.text}</p>)}
            {!completed && !busy && <p className="mx-sum">{asked ? error ? 'Nothing was searched.' : 'Searching…' : 'Coverage is shown here once you search.'}</p>}
          </div>
          {here && !nothing && <button type="button" className="vs-btn" onClick={onMakeSearchable}>Process missing coverage</button>}
        </section>
        <section className="mx-ex-main" aria-label="Results and saved views">
          {error && <div className="mw-banner warning" role="alert"><span>{error}</span><button type="button" onClick={() => setError('')}>Dismiss</button></div>}
          {gallery && <SavedGallery key={`${current.vaultId}:${gallery.id}:${gallery.updated_at}`} vault={current.vaultId} entry={gallery} locate={at} onOpen={item => onOpenHere(item, null)}
            onChange={() => { setOrganising({ start: gallery }); setGallery(null); }} onClose={() => setGallery(null)} />}
          {!gallery && !asked && savedViews}
          {!asked && !gallery && <ArchiveOrganisation vault={current.vaultId} view={current} browse={browse} onOpen={onOpenHere} />}
          {!asked && !busy && !gallery && <p className="mx-sum" role="status">Choose a method, the vaults and the media, then type in Find. Explore says what each search covered.</p>}
          {!gallery && <>{nothing && <div className="mx-ex-none" data-part="none">
            <p className="mx-sum"><b>No result within this scope.</b> Check coverage before concluding absence.</p>
            {line.none && <p className="mx-sum">{line.none}</p>}
            <div className="pt-actions">
              <button type="button" className="vs-btn pri" disabled={!broader} onClick={broaden}>Broaden and search again</button>
              {here && <button type="button" className="vs-btn" onClick={onMakeSearchable}>Process missing coverage</button>}
            </div>
            {!broader && <small className="mx-mut">This already searches every vault and all media.</small>}
          </div>}
          <div className="mx-res" role="list" aria-label="Results" aria-busy={busy}>
            {completed?.answer.hits.map(hit => {
              const item = hit.vault_id === current.vaultId ? locate(browse, current as never, hit.path) : null;
              const source = hit.match?.source;
              const readingPage = source === 'record:read_text' && hit.place.page != null;
              const at = readingPage ? `· page ${hit.place.page} in recognised text` : placeWords(hit) || (source && !['place', 'passage'].includes(source) ? `in ${fieldWords(source, true)}` : '');
              return <div className="mx-hit" role="listitem" key={`${hit.vault_id}:${hit.id}`} data-kind={hit.kind}>
                <KindIcon kind={hit.kind} />
                <div className="mx-hit-body">
                  <b className="mw-name" title={hit.name}>{hit.name}{at && <span className="mx-mut"> {at}</span>}</b>
                  {hit.text && <span>{hit.match ? <Offsets text={hit.text} offsets={hit.match.offsets} /> : <Marked text={hit.text.length > 240 ? `${hit.text.slice(0, 240)}…` : hit.text} terms={terms} />}</span>}
                  {(shownVaults.length > 1 || hit.vault_id !== current.vaultId) && <span className="mx-tag" data-part="vaulttag">{nameOf(hit.vault_id)}</span>}
                </div>
                <div className="mx-hit-acts">
                  <button type="button" className="vs-btn sm" data-anchor onClick={() => item ? onOpenHere(item, hit, completed.searched) : onOpenElsewhere(hit.vault_id, hit)}>{anchorLabel(hit.kind, hit.place)}</button>
                  {item && <button type="button" className="vs-btn sm" aria-pressed={browse.state.selectedIds.includes(item.id)} onClick={() => select(item)}>
                    {browse.state.selectedIds.includes(item.id) ? <><Check size={13} aria-hidden="true" />Added</> : <><Plus size={13} aria-hidden="true" />Add to selection</>}</button>}
                  {item && hit.path && organised.available && !current.localOnlyLocked && <AddToSelection
                    key={`${current.vaultId}:${item.id}:${item.revision}`} organised={organised} item={item} path={hit.path}
                    place={placeOfHit(hit.place)} look={{ className: 'vs-btn sm' }} inactive={!!session.opening || busy} onSaved={onOpenSelection} />}
                  {/* The result's own start–end, page or slide goes into a playlist; the engine takes the fingerprint from its record. */}
                  {item && hit.path && organised.available && <AddToPlaylist organised={organised} anchor={{ path: hit.path, ...(placeOfHit(hit.place) ? { place: placeOfHit(hit.place) } : {}) }} find={path => locate(browse, current as never, path)} look={{ className: 'vs-btn sm' }} />}
                </div>
              </div>;
            })}
          </div>
          {results > 0 && <p className="mx-mut" data-part="count">{plural(results, 'result')}{results === 30 ? ', the first 30' : ''}.</p>}</>}
          {!gallery && asked && savedViews}
        </section>
      </div>}
    </div>
  </AppWindow>;
}
