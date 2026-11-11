// Explore (contract `explore`, states semantic, text, names and none; C1, C3, C5, C6): one query, an explicit method
// (By meaning, Exact words, File names), a vault scope and a media filter, with a coverage line beside the results
// that says which method, which vaults, which media and how much was covered. It never claims that something is not
// there: no results keep the scope and coverage and offer Broaden and search again and Process missing coverage.
// The search is `tasks.find`: main names the vaults that are reachable now and looks again before anything is
// returned, so a vault that is not open comes back "not searched" with its reason, never silently left out.
// File names are matched here against the folders of this vault already listed, and need no index. Exact words are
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
import { taskBridge, type EmbedCover, type FindAnswer, type FindHit } from './tasks-api';
import { FILTERS, METHODS, anchorLabel, coverLine, fieldWords, filterOf, inFilter, placeWords, type Filter, type SearchMethod } from './search-coverage';
import { OrganiseView, SavedGallery, SavedViews, filterFor, useOrganisations } from './organise-view';
import type { Organisation } from './tasks-api';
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
  const bridge=taskBridge();
  const [page,setPage]=useState<{items:{path:string;kind:string;tags:string[];tagsLimited?:boolean;description:string}[];categories:string[];categoriesLimited?:boolean;nextOffset:number|null;unreadable:number}|null>(null);
  const [tag,setTag]=useState(''),[offset,setOffset]=useState(0),[layout,setLayout]=useState('gallery'),[error,setError]=useState('');
  const [previous,setPrevious]=useState<number[]>([]);
  useEffect(()=>{let alive=true;setPage(null);setError('');if(bridge?.archiveItems) void bridge.archiveItems(vault,offset,tag || undefined).then(value=>{if(alive)setPage(value);}).catch(e=>{if(alive)setError(String(e));});return()=>{alive=false;};},[vault,tag,offset]);
  return <section className="pt-archive" aria-label="Explore accepted records"><div className="pt-actions"><h2>Explore processed data</h2><label>Category <select value={tag} onChange={e=>{setTag(e.target.value);setOffset(0);setPrevious([]);}}><option value="">All categories</option>{[...new Set([...(tag?[tag]:[]),...(page?.categories ?? [])])].map(t=><option key={t}>{t}</option>)}</select></label><label>View <select value={layout} onChange={e=>setLayout(e.target.value)}><option value="gallery">Gallery</option><option value="list">Archive list</option></select></label></div>
    <p>Accepted descriptions and category tags from this vault's records. Open an item to see its original. To keep a category, media and layout as a named gallery, use Organise.</p>
    {!bridge?.archiveItems && <p>Archive records cannot be read by this version of the engine.</p>}{error && <p role="alert">{error}</p>}{page?.unreadable ? <p role="alert">{page.unreadable} unreadable records were left out.</p>:null}
    {page && <p>Categories shown come from this page of records.{page.categoriesLimited ? ' Some category names are omitted from this page.' : ''}</p>}
    {page && !page.items.length && <p>{page.nextOffset != null ? 'No matching accepted records in this batch. Continue to the next records.' : 'No matching accepted records in this batch.'}</p>}
    <div className={layout==='gallery'?'pt-archive-grid':'pt-archive-list'}>{page?.items.map(row=>{const item=locate(browse,view as never,row.path);return <article key={row.path}>{item?.previewUrl && <img src={item.previewUrl} alt=""/>}<b>{item?.name ?? row.path}</b><small>{row.kind} · {row.tags.join(', ') || (row.tagsLimited ? 'Categories omitted' : 'No categories')}{row.tagsLimited ? ' · additional categories omitted' : ''}</small><p>{row.description || 'No accepted description.'}</p>{item ? <button className="vs-btn" onClick={()=>onOpen(item,null)}>Open original</button> : <span>Original not listed or unavailable</span>}</article>;})}</div>
    <div className="pt-actions">{previous.length>0 && <button onClick={()=>{setOffset(previous[previous.length-1]);setPrevious(previous.slice(0,-1));}}>Previous records</button>}{page?.nextOffset != null && <button onClick={()=>{setPrevious([...previous,offset]);setOffset(page.nextOffset!);}}>Next records</button>}</div>
  </section>;
}

export function FindScreen({ session, browse, shell, initial, initialMethod = 'meaning', start = null, itemsLine = null, onVaults, onNew, onSwitch, onFiles, onModels, onOpenHere, onOpenElsewhere, onMakeSearchable, onReviewCategories, status }: {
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
  const [answer, setAnswer] = useState<FindAnswer | null>(null);
  /** What each searched vault has made searchable, read after the search, and the method and filter the answer ran under. */
  const [covers, setCovers] = useState<Record<string, EmbedCover | null>>({});
  const [ran, setRan] = useState<{ method: SearchMethod; filter: Filter }>({ method: initialMethod, filter: 'all' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const turn = useRef(0);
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
    if (which && which !== filter) { media(which); if (!asked) setRan(held => ({ ...held, filter: which })); }
  };
  const savedViews = organised.available ? <SavedViews organised={organised} onOpen={reopen} onOrganise={() => setOrganising({ start: null })} /> : null;
  const nameOf = (id: string) => all.find(vault => vault.vaultId === id)?.name ?? 'Another vault';
  const several = scope.length > 1;
  const mode = scope.length === 1 && scope[0] === current.vaultId ? 'this' : scope.length === all.length ? 'all' : 'chosen';
  const where = mode === 'this' ? current.name : mode === 'all' ? `all ${plural(all.length, 'vault')}` : scope.length <= 3 ? scope.map(nameOf).join(' + ') : `${plural(scope.length, 'chosen vault')}`;

  const search = async (text: string, vaults: string[], which: Filter, how: SearchMethod = method) => {
    const words = text.trim();
    if (!words) return;
    const mine = ++turn.current;
    if (how === 'names') { setBusy(false); setAsked(words); setAnswer(null); setCovers({}); setError(''); setRan({ method: how, filter: which }); return; }
    if (!bridge) return;
    setBusy(true); setError(''); setAsked(words);
    try {
      const kinds = filterOf(which).kinds;
      const found = await bridge.find(vaults, { query: words, ...(kinds ? { kinds } : {}), limit: 30, ...(how === 'words' ? { method: 'words' as const } : {}) });
      // Exact words bring their own coverage, counted under the filter; meaning reads what each vault has made searchable.
      const held = how === 'words' ? [] : await Promise.all(found.vaults.filter(line => line.searched).map(async line => [line.vault_id, await bridge.searchCoverage(line.vault_id).catch(() => null)] as const));
      if (mine === turn.current) { setCovers(Object.fromEntries(held)); setRan({ method: how, filter: which }); setAnswer(found); }
    } catch (failure) { if (mine === turn.current) { setAnswer(null); setError(vaultRefusal(failure, 'MultiWell could not search. Nothing was changed.')); } }
    finally { if (mine === turn.current) setBusy(false); }
  };
  const first = useRef(true);
  useEffect(() => { if (first.current && initial.trim()) void search(initial, scope, filter); first.current = false; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const rerun = (vaults: string[], which: Filter, how: SearchMethod = method) => { if (asked) void search(query || asked, vaults, which, how); };
  const toggle = (id: string) => { const next = scope.includes(id) ? scope.filter(other => other !== id) : [...scope, id]; if (!next.length) return; setScope(next); rerun(next, filter); };
  const choose = (vaults: string[]) => { setScope(vaults); rerun(vaults, filter); };
  /** A method keeps the query: the same words are searched again its way. File names are this vault's only. */
  const pick = (how: SearchMethod) => {
    if (how === method) return;
    ++turn.current; setBusy(false); setMethod(how); setAnswer(null); setCovers({});
    const vaults = how === 'names' ? [current.vaultId] : scope;
    if (how === 'names') setScope(vaults);
    rerun(vaults, filter, how);
  };
  const media = (which: Filter) => { setFilter(which); rerun(scope, which); };

  const terms = useMemo(() => [...new Set(asked.toLowerCase().split(/\s+/).filter(term => term.length > 1))], [asked]);
  /** File names: every item of this vault's listed folders, the folders not listed yet, and those whose name has the words. */
  const listedHere = useMemo(() => {
    const keys = current.folders.map(folder => (folder as { location?: { locationId: string } | null }).location?.locationId);
    return { items: keys.flatMap(key => key ? browse.state.collections[key]?.items ?? [] : []), unlisted: keys.filter(key => !key || !browse.state.collections[key]).length };
  }, [current, browse.state.collections]);
  const names = useMemo(() => {
    if (method !== 'names' || ran.method !== 'names' || !asked) return [] as CollectionItem[];
    const lower = asked.toLowerCase();
    return listedHere.items.filter(item => item.name.toLowerCase().includes(lower) && inFilter(filter, item.kind));
  }, [method, ran.method, asked, listedHere, filter]);

  const showing = method === 'names' ? ran.method === 'names' && !!asked : !!answer && ran.method === method;
  const line = coverLine({ method, filter: method === 'names' ? filter : ran.filter, answer: showing && method !== 'names' ? answer : null, covers, nameOf, where,
    names: method === 'names' && showing ? { vault: current.name, checked: listedHere.items.filter(item => inFilter(filter, item.kind)).length, found: names.length, unlisted: listedHere.unlisted } : undefined });
  const hits = showing && method !== 'names' ? answer?.hits ?? [] : [];
  const results = method === 'names' ? names.length : hits.length;
  const nothing = showing && !busy && results === 0;
  const broader = method === 'names' ? filter !== 'all' : filter !== 'all' || scope.length < all.length;
  const broaden = () => {
    const vaults = method === 'names' ? [current.vaultId] : all.map(vault => vault.vaultId);
    setFilter('all'); setScope(vaults); void search(query || asked, vaults, 'all');
  };
  const here = scope.includes(current.vaultId);
  const select = (item: CollectionItem) => browse.toggle(item.id);
  const searched = { query: asked, method: ran.method };
  const open = (hit: FindHit, item: CollectionItem | null) => item ? onOpenHere(item, hit, searched) : onOpenElsewhere(hit.vault_id, hit);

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
            <label>Find <input ref={shell.findInput} type="search" aria-label="Find" maxLength={200} value={query} placeholder={method === 'names' || mode === 'this' ? 'Find in this vault' : mode === 'all' ? 'Find across all vaults' : 'Find in the chosen vaults'} onChange={event => setQuery(event.target.value)} /></label>
            <button type="submit" className="vs-btn">Search</button>
          </form>
          <div className="fo-seg" role="group" aria-label="Search method" data-part="method">
            {METHODS.map(entry => <button key={entry.id} type="button" aria-pressed={method === entry.id} onClick={() => pick(entry.id)}>{entry.label}</button>)}
          </div>
          <div className="mx-chips" role="group" aria-label="Where to search" data-part="scope">
            <div className="fo-seg">
              <button type="button" aria-pressed={mode === 'this'} onClick={() => choose([current.vaultId])}>This vault</button>
              <button type="button" aria-pressed={mode === 'all'} disabled={method === 'names'} onClick={() => choose(all.map(vault => vault.vaultId))}>All vaults</button>
            </div>
            <details><summary>Choose vaults ▾</summary><div className="pt-vaults">{all.map(vault => <label key={vault.vaultId}><input type="checkbox" disabled={method === 'names'} checked={scope.includes(vault.vaultId)} onChange={() => toggle(vault.vaultId)} />{vault.name}</label>)}</div></details>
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
            {!showing && !busy && <p className="mx-sum">{asked ? error ? 'Nothing was searched.' : 'Searching…' : 'Coverage is shown here once you search.'}</p>}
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
            {!broader && <small className="mx-mut">{method === 'names' ? 'File names are searched in this vault only, in all media already.' : 'This already searches every vault and all media.'}</small>}
          </div>}
          <div className="mx-res" role="list" aria-label="Results" aria-busy={busy}>
            {hits.map(hit => {
              const item = hit.vault_id === current.vaultId ? locate(browse, current as never, hit.path) : null;
              const source = hit.match?.source;
              const at = placeWords(hit) || (source && !['place', 'passage'].includes(source) ? `in ${fieldWords(source, true)}` : '');
              return <div className="mx-hit" role="listitem" key={`${hit.vault_id}:${hit.id}`} data-kind={hit.kind}>
                <KindIcon kind={hit.kind} />
                <div className="mx-hit-body">
                  <b>{hit.name}{at && <span className="mx-mut"> {at}</span>}</b>
                  {hit.text && <span>{hit.match ? <Offsets text={hit.text} offsets={hit.match.offsets} /> : <Marked text={hit.text.length > 240 ? `${hit.text.slice(0, 240)}…` : hit.text} terms={terms} />}</span>}
                  {(several || hit.vault_id !== current.vaultId) && <span className="mx-tag" data-part="vaulttag">{nameOf(hit.vault_id)}</span>}
                </div>
                <div className="mx-hit-acts">
                  <button type="button" className="vs-btn sm" data-anchor onClick={() => open(hit, item)}>{anchorLabel(hit.kind, hit.place)}</button>
                  {item && <button type="button" className="vs-btn sm" aria-pressed={browse.state.selectedIds.includes(item.id)} onClick={() => select(item)}>
                    {browse.state.selectedIds.includes(item.id) ? <><Check size={13} aria-hidden="true" />Added</> : <><Plus size={13} aria-hidden="true" />Add to selection</>}</button>}
                  {/* The result's own start–end, page or slide goes into a playlist; the engine takes the fingerprint from its record. */}
                  {item && hit.path && organised.available && <AddToPlaylist organised={organised} anchor={{ path: hit.path, ...(placeOfHit(hit.place) ? { place: placeOfHit(hit.place) } : {}) }} find={path => locate(browse, current as never, path)} look={{ className: 'vs-btn sm' }} />}
                </div>
              </div>;
            })}
            {names.slice(0, 12).map(item => <div className="mx-hit" role="listitem" key={item.id} data-kind={item.kind}>
              <KindIcon kind={item.kind} />
              <div className="mx-hit-body"><b>{item.name}</b><span className="mx-mut">{item.folder || 'Top of the folder'}</span></div>
              <div className="mx-hit-acts"><button type="button" className="vs-btn sm" data-anchor onClick={() => onOpenHere(item, null, searched)}>{anchorLabel(item.kind)}</button></div>
            </div>)}
          </div>
          {names.length > 12 && <p className="mx-mut">And {(names.length - 12).toLocaleString('en-GB')} more. Type more of the name to narrow it.</p>}
          {showing && results > 0 && <p className="mx-mut" data-part="count">{method === 'names'
            ? `${plural(names.length, 'file')} in ${current.name} ${names.length === 1 ? 'has' : 'have'} “${asked}” in the name.`
            : `${plural(results, 'result')}${answer?.hits.length === 30 ? ', the first 30' : ''}.`}</p>}</>}
          {!gallery && asked && savedViews}
        </section>
      </div>}
    </div>
  </AppWindow>;
}
