import { useEffect, useMemo } from 'react';
import { Folder, FolderOpen, Library, ListChecks, LoaderCircle, PanelRight, Search, Unplug, X } from 'lucide-react';
import type { BrowseController } from './mediawell-browse-controller';
import { CATALOGUE_KEY, bytesLabel, countLabel, type BrowseSort, type Collection } from './mediawell-browse-state';
import { PreviewQueue } from './mediawell-browse-previews';
import { SourceGrid } from './mediawell-source-grid';
import { SourceInspector } from './mediawell-source-inspector';
import './mediawell-browser.css';

const COPY = {
  'no-folder': ['Open a folder to begin', 'See images, documents and recordings where they are.'],
  searching: ['Looking for files…', 'Nothing found yet. Items appear here as they are found.'],
  empty: ['This folder is empty', 'Open another location to browse media.'],
  'no-matches': ['No matching filenames', 'Try a shorter filename or clear the filter.'],
  stopped: ['Discovery stopped', 'Nothing was found before it stopped. Resume looking, or open another folder.'],
  failed: ['This folder could not be listed', 'MediaWell could not finish reading it. Try again, or open it again.'],
  disconnected: ['This folder is disconnected', 'MediaWell no longer has access to it. Open the folder again to reconnect.'],
  unavailable: ['This folder is unavailable', 'MediaWell cannot find the folder it was given. It may have been moved, renamed or replaced, or its drive may not be connected. Put it back, or open the folder again.'],
} as const;

function Banner({ collection, browse }: { collection: Collection; browse: BrowseController }) {
  if (collection.source !== 'folder') return null;
  const found = `${collection.items.length.toLocaleString('en-GB')} items found`;
  if (collection.disconnected) return <div className="mw-banner warning" role="status"><Unplug size={15} /><span>Folder disconnected. {found} so far stay listed; previews not already loaded are unavailable.</span><button type="button" onClick={() => void browse.openFolder()}>Open folder again…</button></div>;
  if (collection.root === 'unavailable') return <div className="mw-banner warning" role="status"><Unplug size={15} /><span>Folder unavailable. It was moved, renamed or replaced, or its drive is not connected. {found} stay listed; originals cannot be previewed until it is back. Put it back, or open the folder again.</span><button type="button" onClick={() => void browse.openFolder()}>Open folder again…</button></div>;
  if (collection.failure || collection.discovery === 'failed') return <div className="mw-banner warning" role="alert"><Unplug size={15} /><span>{collection.failure ?? 'Discovery failed.'} {found} before this stopped. The list is incomplete.</span><button type="button" onClick={browse.retry}>Try again</button></div>;
  if (collection.discovery === 'running') return <div className="mw-banner" role="status"><LoaderCircle size={15} className="mw-spin" /><span>{found} so far. More previews are appearing.</span><button type="button" onClick={() => void browse.stop()}>Stop looking</button></div>;
  if (collection.discovery === 'stopping') return <div className="mw-banner" role="status"><LoaderCircle size={15} className="mw-spin" /><span>Stopping. {found} so far; waiting for the folder to answer.</span><button type="button" disabled>Stopping…</button></div>;
  if (collection.discovery === 'stopped' && !collection.inventoryComplete)
    return <div className="mw-banner" role="status"><span>{found} · Discovery {collection.limitReached ? 'paused after a large batch' : 'stopped'}. The list is incomplete.</span><button type="button" onClick={() => void browse.resume()}>Resume looking</button></div>;
  if (collection.inventoryComplete && !collection.retrieved) return <div className="mw-banner" role="status"><LoaderCircle size={15} className="mw-spin" /><span>Discovery finished: {collection.foundCount.toLocaleString('en-GB')} items found. {collection.items.length.toLocaleString('en-GB')} loaded so far; the rest are loading. A filter covers only the loaded items.</span></div>;
  return null;
}

function Empty({ browse }: { browse: BrowseController }) {
  const view = browse.view;
  const [title, copy] = browse.active?.source === 'catalogue' && view === 'empty'
    ? COPY['no-folder']
    : COPY[view === 'populated' ? 'no-folder' : view];
  return <div className="mw-browse-empty" role="status">
    <FolderOpen size={30} aria-hidden="true" />
    <h2>{title}</h2>
    <p>{copy}</p>
    {view === 'no-matches' ? <button type="button" onClick={() => browse.setQuery('')}>Clear filter</button>
      : view === 'stopped' ? <button type="button" onClick={() => void browse.resume()}>Resume looking</button>
      : view === 'failed' ? <button type="button" onClick={browse.retry}>Try again</button>
      : view === 'unavailable' || view === 'disconnected' ? <button type="button" onClick={() => void browse.openFolder()} disabled={browse.opening}>Open folder again…</button>
      : view === 'searching' ? <button type="button" onClick={() => void browse.stop()}>Stop looking</button>
      : browse.canOpen ? <button type="button" onClick={() => void browse.openFolder()} disabled={browse.opening}>Open folder…</button>
      : <p>Opening a folder needs the MediaWell desktop app.</p>}
  </div>;
}

export function MediaBrowser({ browse, onOpenSource, onManageLibrary }: { browse: BrowseController; onOpenSource: (id: string) => void; onManageLibrary: () => void }) {
  const queue = useMemo(() => new PreviewQueue(), []);
  useEffect(() => () => queue.dispose(), [queue]);
  // A refused preview (source moved, changed or replaced) asks for a fresh checked answer about the folder.
  useEffect(() => { queue.onRefused = browse.recheck; return () => { queue.onRefused = null; }; }, [queue, browse.recheck]);
  const { state, active, visible, selected } = browse;
  const items = active?.items.length ? visible : [];
  const showGrid = !!active && active.items.length > 0 && visible.length > 0;
  const rootUnavailable = active?.source === 'folder' && active.root === 'unavailable';
  const showInspector = !!selected && browse.inspector;
  return <div className="mw-browser">
    <aside className="mw-locations" aria-label="Locations">
      <button type="button" className="mw-open-folder" onClick={() => void browse.openFolder()} disabled={!browse.canOpen || browse.opening} title={browse.canOpen ? undefined : 'Opening a folder needs the MediaWell desktop app.'}>
        <FolderOpen size={15} />Open folder…
      </button>
      <p className="mw-rail-label">Locations</p>
      {state.order.map(key => {
        const collection = state.collections[key];
        return <div key={key} className={`mw-location${key === state.activeKey ? ' active' : ''}`}>
          <button type="button" aria-pressed={key === state.activeKey} onClick={() => browse.activate(key)}>
            {key === CATALOGUE_KEY ? <Library size={15} /> : <Folder size={15} />}
            <span>{collection.title}<small>{key === CATALOGUE_KEY ? `${collection.items.length} sources` : collection.disconnected ? 'Disconnected' : 'Originals in place'}</small></span>
          </button>
          {key !== CATALOGUE_KEY && <button type="button" className="mw-location-close" aria-label={`Close ${collection.title}`} onClick={() => void browse.closeFolder(key)}><X size={13} /></button>}
        </div>;
      })}
      <button type="button" className="mw-manage-library mw-add" onClick={onManageLibrary}><ListChecks size={15} />Add media and queue…</button>
      {active && active.source === 'folder' && <p className="mw-rail-status">{active.disconnected ? 'Folder disconnected' : active.root === 'unavailable' ? 'Folder unavailable' : active.root === 'available' ? 'Folder connected' : 'Checking folder…'}</p>}
    </aside>
    <main className="mw-collection">
      <div className="mw-collection-header">
        <div><p className="mw-breadcrumb">Locations{active ? ` / ${active.title}` : ''}</p><h1>{active?.title ?? 'MediaWell'}</h1></div>
      </div>
      {active && active.items.length > 0 && <div className="mw-collection-tools">
        <label className="mw-search"><Search size={15} aria-hidden="true" />
          <input aria-label="Find filenames in this collection" placeholder="Find a filename…" value={state.query} onChange={event => browse.setQuery(event.target.value)} />
          {state.query && <button type="button" aria-label="Clear filename filter" onClick={() => browse.setQuery('')}><X size={13} /></button>}
        </label>
        <select aria-label="Sort items" value={state.sort} onChange={event => browse.setSort(event.target.value as BrowseSort)}>
          <option value="folder">Folder order</option><option value="name">Name</option><option value="kind">Kind</option>
        </select>
        <button type="button" aria-pressed={showInspector} disabled={!selected} title={selected ? undefined : 'Select an item to see its details.'} onClick={() => browse.setInspector(!browse.inspector)}><PanelRight size={15} />Inspector</button>
      </div>}
      {active && <Banner collection={active} browse={browse} />}
      {browse.openError && <div className="mw-banner warning" role="alert"><Unplug size={15} /><span>{browse.openError}</span><button type="button" onClick={browse.dismissOpenError}>Dismiss</button></div>}
      {state.notice && <div className="mw-banner" role="status"><span>{state.notice}</span><button type="button" onClick={() => browse.dispatch({ type: 'dismiss-notice' })}>Dismiss</button></div>}
      <div className="mw-collection-stage">
        <div className="mw-collection-main">
          {showGrid ? <SourceGrid items={items} selectedId={state.selectedId} queue={queue} onSelect={browse.select} onClear={() => browse.select(null)} label={`${active!.title} items`} rootUnavailable={rootUnavailable} /> : <Empty browse={browse} />}
        </div>
        {active && selected && browse.inspector && <SourceInspector item={selected} queue={queue} outside={browse.outside} rootUnavailable={rootUnavailable} onClose={() => browse.setInspector(false)} onOpenSource={onOpenSource} />}
      </div>
      <footer className="mw-collection-footer">
        <span>{active ? countLabel(active, visible.length, state.query) : 'No folder open'}</span>
        <span>{selected ? '1 selected' : 'Nothing selected'}{browse.outside ? ' · outside filter' : ''}</span>
        {active?.source === 'folder' && <span>{bytesLabel(active)}</span>}
        <span className="mw-footer-right">Browsing originals · No copy</span>
      </footer>
    </main>
  </div>;
}
