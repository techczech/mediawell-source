// Find (contracts: find, in the vault set): words searched across This vault, chosen vaults or all of them, as
// places in the media with the matching words, and a summary that says what was searched and what was not.
// The search is `tasks.find`: main names the vaults that are reachable now and looks again before anything is
// returned, so a vault that is not open comes back "not searched" with its reason, never silently left out.
// File names are matched here against the folders already listed, and need no index.
import { useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Film, Image as ImageIcon, Plus, Check } from 'lucide-react';
import { AppWindow } from './app-window';
import type { FolderShell } from './folder-screen';
import type { BrowseController } from './mediawell-browse-controller';
import type { CollectionItem } from './mediawell-browse-state';
import type { VaultSession } from './vault-session';
import { plural, vaultRefusal, type VaultView } from './vault-api';
import { taskBridge, type EmbedCover, type FindAnswer, type FindHit, type FindVault, type Kind } from './tasks-api';
import './folder-screen.css';
import './vault-screens.css';
import './models-screens.css';

export type Filter = 'all' | 'picture' | 'recording' | 'document';
const FILTERS: [Filter, string, Kind[] | undefined][] = [['all', 'All', undefined], ['picture', 'Pictures', ['image']], ['recording', 'Recordings', ['audio', 'video']], ['document', 'Documents', ['document', 'pdf', 'text']]];
const clock = (seconds: number) => `${Math.floor(seconds / 60).toString().padStart(2, '0')}:${Math.floor(seconds % 60).toString().padStart(2, '0')}`;

/** Where a hit is, in the words a person says it: a moment, a page, a slide. */
export const placeWords = (hit: FindHit) => hit.place.start !== undefined ? `at ${clock(hit.place.start)}` : hit.place.page !== undefined ? `page ${hit.place.page}` : hit.place.slide !== undefined ? `slide ${hit.place.slide}` : '';

/** The item a hit is, among the folders of the open vault, or null. An indexed path starts with the folder's id, not its name. */
export function locate(browse: BrowseController, view: VaultView & { folders: (VaultView['folders'][number] & { location?: { locationId: string } | null })[] }, path: string | null): CollectionItem | null {
  if (!path) return null;
  for (const folder of view.folders) {
    const key = folder.location?.locationId;
    const held = key ? browse.state.collections[key] : null;
    const found = held?.items.find(item => `${folder.folderId}/${item.folder ? `${item.folder}/` : ''}${item.name}` === path);
    if (found) return found;
  }
  return null;
}

function Marked({ text, terms }: { text: string; terms: string[] }) {
  if (!terms.length) return <>{text}</>;
  const pattern = new RegExp(`(${terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'ig');
  return <>{text.split(pattern).map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part)}</>;
}

const KindIcon = ({ kind }: { kind: string }) => kind === 'image' ? <ImageIcon size={16} aria-hidden="true" /> : kind === 'audio' || kind === 'video' ? <Film size={16} aria-hidden="true" /> : <FileText size={16} aria-hidden="true" />;

export function FindScreen({ session, browse, shell, initial, onBack, onOpenHere, onOpenElsewhere, onMakeSearchable }: {
  session: VaultSession; browse: BrowseController; shell: FolderShell; initial: string;
  onBack: () => void;
  /** Opens a result of the open vault: the folder screen shows it, a moment or page given. */
  onOpenHere: (item: CollectionItem, hit: FindHit | null) => void;
  /** Opens a result of another vault: that vault is opened first. */
  onOpenElsewhere: (vaultId: string, hit: FindHit) => void;
  onMakeSearchable: () => void;
}) {
  const current = session.current!.view;
  const bridge = taskBridge();
  const all = useMemo(() => (session.vaults ?? []).some(vault => vault.vaultId === current.vaultId) ? session.vaults! : [current as VaultView, ...(session.vaults ?? [])], [session.vaults, current]);
  const [query, setQuery] = useState(initial);
  const [asked, setAsked] = useState('');
  const [scope, setScope] = useState<string[]>([current.vaultId]);
  const [filter, setFilter] = useState<Filter>('all');
  const [answer, setAnswer] = useState<FindAnswer | null>(null);
  /** What each searched vault holds and has made searchable, read after the search, and the filter the search ran under. */
  const [covers, setCovers] = useState<Record<string, EmbedCover | null>>({});
  const [ran, setRan] = useState<Filter>('all');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const turn = useRef(0);
  const nameOf = (id: string) => all.find(vault => vault.vaultId === id)?.name ?? 'Another vault';
  const several = scope.length > 1;
  const mode = scope.length === 1 && scope[0] === current.vaultId ? 'this' : scope.length === all.length ? 'all' : 'chosen';

  const search = async (text: string, vaults: string[], which: Filter) => {
    const words = text.trim();
    if (!bridge || !words) return;
    const mine = ++turn.current;
    setBusy(true); setError(''); setAsked(words);
    try {
      const found = await bridge.find(vaults, { query: words, ...(FILTERS.find(entry => entry[0] === which)![2] ? { kinds: FILTERS.find(entry => entry[0] === which)![2] } : {}), limit: 30 });
      const held = await Promise.all(found.vaults.filter(line => line.searched).map(async line => [line.vault_id, await bridge.searchCoverage(line.vault_id).catch(() => null)] as const));
      if (mine === turn.current) { setCovers(Object.fromEntries(held)); setRan(which); setAnswer(found); }
    } catch (failure) { if (mine === turn.current) { setAnswer(null); setError(vaultRefusal(failure, 'MultiWell could not search. Nothing was changed.')); } }
    finally { if (mine === turn.current) setBusy(false); }
  };
  const first = useRef(true);
  useEffect(() => { if (first.current && initial.trim()) void search(initial, scope, filter); first.current = false; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const rerun = (vaults: string[], which: Filter) => { if (asked) void search(query || asked, vaults, which); };
  const toggle = (id: string) => { const next = scope.includes(id) ? scope.filter(other => other !== id) : [...scope, id]; if (!next.length) return; setScope(next); rerun(next, filter); };
  const choose = (vaults: string[]) => { setScope(vaults); rerun(vaults, filter); };

  const terms = useMemo(() => [...new Set(asked.toLowerCase().split(/\s+/).filter(term => term.length > 1))], [asked]);
  const names = useMemo(() => {
    if (!asked || !scope.includes(current.vaultId)) return [] as CollectionItem[];
    const lower = asked.toLowerCase();
    return current.folders.flatMap(folder => { const key = (folder as { location?: { locationId: string } | null }).location?.locationId; return key ? browse.state.collections[key]?.items ?? [] : []; }).filter(item => item.name.toLowerCase().includes(lower));
  }, [asked, scope, current, browse.state.collections]);

  const lines = answer?.vaults ?? [];
  // What was searched is counted under the filter the search ran with: a kind the filter left out is not counted.
  const wanted = FILTERS.find(entry => entry[0] === ran)![2];
  const inFilter = (kind: string) => !wanted || wanted.includes(kind as Kind);
  const searchedOf = (line: FindVault) => { const cover = covers[line.vault_id]; return cover ? Object.entries(cover.kinds).reduce((sum, [kind, value]) => sum + (inFilter(kind) ? value!.embedded : 0), 0)
    : Object.entries(line.kinds ?? {}).reduce((sum, [kind, value]) => sum + (inFilter(kind) ? value!.items : 0), 0); };
  const notYetOf = (line: FindVault) => { const cover = covers[line.vault_id]; return cover ? Object.entries(cover.kinds).reduce((sum, [kind, value]) => sum + (inFilter(kind) ? value!.changed + value!.waiting : 0), 0) : null; };
  const searched = lines.filter(line => line.searched && !line.rebuild && searchedOf(line) > 0);
  const notSearched = lines.filter(line => !searched.includes(line));
  const total = searched.reduce((sum, line) => sum + searchedOf(line), 0);
  const things = ran === 'picture' ? 'pictures' : ran === 'recording' ? 'recordings' : ran === 'document' ? 'documents' : 'items';
  const count = (value: number) => `${value.toLocaleString('en-GB')} ${value === 1 ? things.replace(/s$/, '') : things}`;
  const dropped = lines.reduce((sum, line) => sum + (line.dropped ?? 0), 0);
  const why = (line: FindVault) => line.message ?? (line.rebuild ? 'Its search index has to be rebuilt first.' : ran === 'all' ? 'Only its file names can be found until it is made searchable.' : `Nothing of this kind in it is searchable yet. Only file names can be found until it is made searchable.`);
  const partial = searched.map(line => ({ line, left: notYetOf(line) })).filter((entry): entry is { line: FindVault; left: number } => !!entry.left);

  let summary = '';
  if (answer) {
    summary = searched.length === 1 && partial.length <= 1 && covers[searched[0].vault_id]
      ? `Searched ${count(searchedOf(searched[0]))} of ${(searchedOf(searched[0]) + (notYetOf(searched[0]) ?? 0)).toLocaleString('en-GB')} in ${nameOf(searched[0].vault_id)}.`
      : searched.length ? `Searched ${count(total)} in ${plural(searched.length, 'vault')}.` : 'Nothing was searched inside the files.';
  }
  const select = (item: CollectionItem) => browse.toggle(item.id);

  return <AppWindow
    back={{ label: `Back to ${current.name}`, onBack }}
    location={<h1 ref={shell.heading} tabIndex={-1} className="fo-name vf-h1">Find</h1>}
    find={{ value: query, onChange: value => setQuery(value), label: 'Find', placeholder: mode === 'this' ? 'Find in this vault' : mode === 'all' ? 'Find across all vaults' : 'Find in the chosen vaults', inputRef: shell.findInput, onSubmit: () => void search(query, scope, filter) }}
    bindings={shell.bindings} onPalette={shell.onPalette} onCheat={shell.onCheat} onSettings={shell.onSettings}
    status={busy ? <span role="status">Searching…</span> : null}>
    <div className="mx-stage">
      <div className="mx-find">
        <div className="mx-chips" role="group" aria-label="Where to search" data-part="scope">
          <div className="fo-seg">
            <button type="button" aria-pressed={mode === 'this'} onClick={() => choose([current.vaultId])}>This vault</button>
            <button type="button" aria-pressed={mode === 'all'} onClick={() => choose(all.map(vault => vault.vaultId))}>All vaults</button>
          </div>
          {all.map(vault => {
            const line = lines.find(entry => entry.vault_id === vault.vaultId);
            const items = line ? searchedOf(line) : null;
            return <button key={vault.vaultId} type="button" className="chip" aria-pressed={scope.includes(vault.vaultId)} onClick={() => toggle(vault.vaultId)}>
              <span>{vault.name}</span>{line && (line.searched && items ? <small>{items.toLocaleString('en-GB')}</small> : <small>not searched</small>)}
            </button>;
          })}
        </div>
        <div className="fo-seg" role="group" aria-label="Show" data-part="filters">
          {FILTERS.map(([id, label]) => <button key={id} type="button" aria-pressed={filter === id} onClick={() => { setFilter(id); rerun(scope, id); }}>{label}</button>)}
        </div>
        {error && <div className="mw-banner warning" role="alert"><span>{error}</span><button type="button" onClick={() => setError('')}>Dismiss</button></div>}
        {!asked && !busy && <p className="mx-sum" role="status">Type what you are looking for and press Enter. Words are matched by meaning inside what has been made searchable, and by name in every file.</p>}
        {answer && <div data-part="summary" role="status">
          <p className="mx-sum">{summary}{dropped > 0 && ` ${plural(dropped, 'result')} left out because the file changed or moved since it was searched.`}</p>
          {partial.map(({ line, left }) => <p className="mx-sum warn" key={line.vault_id} data-part="partial">{nameOf(line.vault_id)}: {count(left)} {left === 1 ? 'is' : 'are'} not searchable yet.</p>)}
          {notSearched.map(line => <p className="mx-sum warn" key={line.vault_id} data-part="notsearched">
            {nameOf(line.vault_id)} is not searched: {why(line)}{' '}
            {line.vault_id === current.vaultId && <button type="button" className="vf-link" onClick={onMakeSearchable}>Make {nameOf(line.vault_id)} searchable…</button>}
          </p>)}
          {!answer.hits.length && searched.length > 0 && <p className="mx-sum">Nothing found in the {plural(total, 'item')} searched. That does not show it is not there.</p>}
        </div>}
        <div className="mx-res" role="list" aria-label="Results" aria-busy={busy}>
          {answer?.hits.map(hit => {
            const item = hit.vault_id === current.vaultId ? locate(browse, current as never, hit.path) : null;
            const where = placeWords(hit);
            return <div className="mx-hit" role="listitem" key={`${hit.vault_id}:${hit.id}`}>
              <KindIcon kind={hit.kind} />
              <button type="button" className="open" onClick={() => item ? onOpenHere(item, hit) : onOpenElsewhere(hit.vault_id, hit)}>
                <b>{hit.name}{where && <span className="mx-mut"> {where}</span>}</b>
                {hit.text && <span><Marked text={hit.text.length > 240 ? `${hit.text.slice(0, 240)}…` : hit.text} terms={terms} /></span>}
                {(several || hit.vault_id !== current.vaultId) && <span className="mx-tag" data-part="vaulttag">{nameOf(hit.vault_id)}</span>}
              </button>
              {item && <button type="button" className="vs-btn sm" aria-pressed={browse.state.selectedIds.includes(item.id)} onClick={() => select(item)}>
                {browse.state.selectedIds.includes(item.id) ? <><Check size={13} aria-hidden="true" />Added</> : <><Plus size={13} aria-hidden="true" />Add to selection</>}</button>}
            </div>;
          })}
        </div>
        {names.length > 0 && <section aria-label="File names">
          <p className="mx-sum">{plural(names.length, 'file')} in {nameOf(current.vaultId)} {names.length === 1 ? 'has' : 'have'} “{asked}” in the name.</p>
          <div className="mx-res" role="list">
            {names.slice(0, 12).map(item => <div className="mx-hit" role="listitem" key={item.id}><KindIcon kind={item.kind} /><button type="button" className="open" onClick={() => onOpenHere(item, null)}><b>{item.name}</b><span className="mx-mut">{item.folder || 'Top of the folder'}</span></button></div>)}
          </div>
          {names.length > 12 && <p className="mx-mut">And {(names.length - 12).toLocaleString('en-GB')} more. Type more of the name to narrow it.</p>}
        </section>}
      </div>
    </div>
  </AppWindow>;
}
