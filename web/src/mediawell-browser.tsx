import { SelectedTaskPanel } from './mediawell-task-panel';
import { RegistrationPanel } from './mediawell-registration';
import { useEffect, useMemo } from 'react';
import { Folder, FolderOpen, Grid2x2, Library, ListChecks, LoaderCircle, PanelBottom, PanelRight, Search, Square, Unplug, X } from 'lucide-react';
import type { BrowseController } from './mediawell-browse-controller';
import { CATALOGUE_KEY, bytesLabel, countLabel, type BrowseSort, type Collection, type ViewState } from './mediawell-browse-state';
import { PreviewQueue } from './mediawell-browse-previews';
import { SourceGrid, type CardClick } from './mediawell-source-grid';
import { SourceInspector } from './mediawell-source-inspector';
import { PictureStrip } from './mediawell-picture-strip';
import { LinkTextDialog } from './mediawell-link-text';
import './mediawell-browser.css';

const COPY = {
  'no-folder': ['Open a folder to begin', 'See images, documents and recordings where they are.'],
  searching: ['Looking for files…', 'Nothing found yet. Items appear here as they are found.'],
  empty: ['This folder is empty', 'Open another location to browse media.'],
  'no-matches': ['No matching filenames', 'Try a shorter filename or clear the filter.'],
  stopped: ['Discovery stopped', 'Nothing was found before it stopped. Resume looking, or open another folder.'],
  failed: ['This folder could not be listed', 'MultiWell could not finish reading it. Try again, or open it again.'],
  disconnected: ['This folder is disconnected', 'MultiWell no longer has access to it. Open the folder again to reconnect.'],
  unavailable: ['This folder is unavailable', 'MultiWell cannot find the folder it was given. It may have been moved, renamed or replaced, or its drive may not be connected. Put it back, or open the folder again.'],
} as const;

/** `compact` leaves out the running and stopping lines: the Folder screen says those in its header. */
export function Banner({ collection, browse, compact = false }: { collection: Collection; browse: BrowseController; compact?: boolean }) {
  if (collection.source !== 'folder') return null;
  const found = `${collection.items.length.toLocaleString('en-GB')} items found`;
  if (collection.disconnected) return <div className="mw-banner warning" role="status"><Unplug size={15} /><span>Folder disconnected. {found} so far stay listed; previews not already loaded are unavailable.</span><button type="button" onClick={() => void browse.openFolder()}>Open folder again…</button></div>;
  if (collection.root === 'unavailable') return <div className="mw-banner warning" role="status"><Unplug size={15} /><span>Folder unavailable. It was moved, renamed or replaced, or its drive is not connected. {found} stay listed; originals cannot be previewed until it is back. Put it back, or open the folder again.</span><button type="button" onClick={() => void browse.openFolder()}>Open folder again…</button></div>;
  if (collection.failure || collection.discovery === 'failed') return <div className="mw-banner warning" role="alert"><Unplug size={15} /><span>{collection.failure ?? 'Discovery failed.'} {found} before this stopped. The list is incomplete.</span><button type="button" onClick={browse.retry}>Try again</button></div>;
  if (compact && (collection.discovery === 'running' || collection.discovery === 'stopping')) return null;
  if (collection.discovery === 'running') return <div className="mw-banner" role="status"><LoaderCircle size={15} className="mw-spin" /><span>{found} so far. More previews are appearing.</span><button type="button" onClick={() => void browse.stop()}>Stop looking</button></div>;
  if (collection.discovery === 'stopping') return <div className="mw-banner" role="status"><LoaderCircle size={15} className="mw-spin" /><span>Stopping. {found} so far; waiting for the folder to answer.</span><button type="button" disabled>Stopping…</button></div>;
  if (collection.discovery === 'stopped' && !collection.inventoryComplete)
    return <div className="mw-banner" role="status"><span>{found} · Discovery {collection.limitReached ? 'paused after a large batch' : 'stopped'}. The list is incomplete.</span><button type="button" onClick={() => void browse.resume()}>Resume looking</button></div>;
  if (collection.inventoryComplete && !collection.retrieved) return <div className="mw-banner" role="status"><LoaderCircle size={15} className="mw-spin" /><span>Discovery finished: {collection.foundCount.toLocaleString('en-GB')} items found. {collection.items.length.toLocaleString('en-GB')} loaded so far; the rest are loading. A filter covers only the loaded items.</span></div>;
  return null;
}

/** `view` lets a screen name the state it is in when it filters rows itself. */
export function Empty({ browse, view = browse.view }: { browse: BrowseController; view?: ViewState }) {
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
      : <p>Opening a folder needs the MultiWell desktop app.</p>}
  </div>;
}

export function MediaBrowser({ browse, onOpenSource, onManageLibrary }: { browse: BrowseController; onOpenSource: (id: string) => void; onManageLibrary: () => void }) {
  const queue = useMemo(() => new PreviewQueue(), []);
  useEffect(() => () => queue.dispose(), [queue]);
  // A refused preview (source moved, changed or replaced) asks for a fresh checked answer about the folder.
  useEffect(() => { queue.onRefused = () => { browse.recheck(); void browse.workspaces.recheck(); }; return () => { queue.onRefused = null; }; }, [queue, browse.recheck]);
  const { state, active, visible, selected, selection } = browse;
  const workspaces = browse.workspaces;
  const items = active?.items.length ? visible : [];
  const showGrid = !!active && active.items.length > 0 && visible.length > 0;
  const picture = browse.mode === 'picture-strip' && !!selected;
  const rootUnavailable = active?.source === 'folder' && active.root === 'unavailable';
  // One click vocabulary for the gallery and the strip: Command toggles, Shift extends, a plain click selects and shows the inspector.
  const click = ({ id, toggle, extend }: CardClick) => toggle ? browse.toggle(id) : extend ? browse.extend(id) : browse.select(id, true);
  const hiddenLabel = browse.hidden ? ` · ${selection.length === 1 ? 'outside filter' : `${browse.hidden.toLocaleString('en-GB')} outside filter`}` : '';
  return <div className="mw-browser">
    <aside className="mw-locations" aria-label="Locations">
      <button type="button" className="mw-open-folder" onClick={() => void browse.openFolder()} disabled={!browse.canOpen || browse.opening} title={browse.canOpen ? undefined : 'Opening a folder needs the MultiWell desktop app.'}>
        <FolderOpen size={15} />Open folder…
      </button>
      <button type="button" disabled={workspaces.busy || !active?.locationId} onClick={() => void workspaces.remember()}>Remember workspace</button>
      <button type="button" disabled={workspaces.busy || !active?.locationId || !selection.length} onClick={() => void workspaces.preparePreviews()}>Save selected previews</button>
      <button type="button" disabled={workspaces.busy || !active} onClick={() => void workspaces.saveView()}>Save view</button>
      <p className="mw-rail-label">Saved locations</p>
      {workspaces.saved.map(saved => <div key={saved.workspaceId} className="mw-location mw-saved-location">
        <button type="button" disabled={workspaces.busy} onClick={() => void workspaces.load(saved.workspaceId)}><span className="mw-name" title={saved.root.name}>{saved.root.name}</span><small>Saved references</small></button>
        <button type="button" disabled={workspaces.busy} onClick={() => void workspaces.reconnect(saved.workspaceId)}>Reconnect…</button>
      </div>)}
      {workspaces.nextSavedOffset !== null && <button type="button" disabled={workspaces.busy} onClick={() => void workspaces.moreSaved()}>More saved locations</button>}
      <p className="mw-rail-label">Locations</p>
      {state.order.map(key => {
        const collection = state.collections[key];
        return <div key={key} className={`mw-location${key === state.activeKey ? ' active' : ''}`}>
          <button type="button" aria-pressed={key === state.activeKey} onClick={() => browse.activate(key)}>
            {key === CATALOGUE_KEY ? <Library size={15} /> : <Folder size={15} />}
            <span><b className="mw-name" title={collection.title}>{collection.title}</b><small>{key === CATALOGUE_KEY ? `${collection.items.length} sources` : collection.key.startsWith('saved:') ? 'Saved references' : collection.disconnected ? 'Disconnected' : 'Originals in place'}</small></span>
          </button>
          {key !== CATALOGUE_KEY && <button type="button" className="mw-location-close" aria-label={`Close ${collection.title}`} onClick={() => void browse.closeFolder(key)}><X size={13} /></button>}
        </div>;
      })}
      <button type="button" className="mw-manage-library mw-add" onClick={onManageLibrary}><ListChecks size={15} />Add media and queue…</button>
      {active && active.source === 'folder' && <p className="mw-rail-status">{active.key.startsWith('saved:') ? `${active.items.filter(item => item.availability === 'available').length} originals verified · remaining offline` : active.disconnected ? 'Folder disconnected' : active.root === 'unavailable' ? 'Folder unavailable' : active.root === 'available' ? 'Folder connected' : 'Checking folder…'}</p>}
    </aside>
    <main className="mw-collection">
      <button disabled={!selection.length || browse.task.busy} onClick={() => { browse.registration.close(); void browse.task.open(selection); }}>Process selected sources…</button>
      {!browse.task.shown && browse.task.items.length > 0 && <button onClick={browse.task.reopen}>Show captured task</button>}
      {browse.registration.outcome?.state === 'committed' && browse.task.items.length > 0 && <button onClick={() => { browse.registration.close(); browse.task.reopen(); void browse.task.registered(browse.registration.outcome); }}>Review processing for captured sources</button>}
      <button type="button" disabled={browse.registration.busy || !selection.length} onClick={() => void browse.registration.start(selection)}>Add selected to library…</button>
      {browse.registration.review && !browse.registration.shown && <button onClick={browse.registration.reopen}>Show registration outcome</button>}
      <div className="mw-collection-header">
        <div><p className="mw-breadcrumb mw-name" title={active?.title}>Locations{active ? ` / ${active.title}` : ''}</p><h1 title={active?.title}>{active?.title ?? 'MultiWell'}</h1></div>
        {active && active.items.length > 0 && <div className="mw-view-switch" role="group" aria-label="Collection view">
          <button type="button" aria-pressed={!picture} onClick={() => browse.setMode('gallery')}><Grid2x2 size={15} />Gallery</button>
          <button type="button" aria-pressed={picture} disabled={!selected} title={selected ? undefined : 'Select a source to see it as a picture.'} onClick={() => browse.setMode('picture-strip')}><PanelBottom size={15} />Picture and strip</button>
        </div>}
      </div>
      {active && active.items.length > 0 && <div className="mw-collection-tools">
        <label className="mw-search"><Search size={15} aria-hidden="true" />
          <input aria-label="Find filenames in this collection" placeholder="Find a filename…" value={state.query} onChange={event => browse.setQuery(event.target.value)} />
          {state.query && <button type="button" aria-label="Clear filename filter" onClick={() => browse.setQuery('')}><X size={13} /></button>}
        </label>
        <select aria-label="Sort items" value={state.sort} onChange={event => browse.setSort(event.target.value as BrowseSort)}>
          <option value="folder">Folder order</option><option value="name">Name</option><option value="kind">Kind</option>
        </select>
        <button type="button" className="mw-clear-selection" aria-label="Clear selection" title="Clear selection" disabled={!selection.length} onClick={browse.clearSelection}><Square size={15} /></button>
        <button type="button" aria-pressed={browse.inspectorShown} disabled={!selection.length} title={selection.length ? undefined : 'Select an item to see its details.'} onClick={browse.toggleInspector}><PanelRight size={15} />Inspector</button>
      </div>}
      {workspaces.message && <div className={`mw-banner${workspaces.message.startsWith('Workspace operation failed.') ? ' warning' : ''}`} role={workspaces.message.startsWith('Workspace operation failed.') ? 'alert' : 'status'}><span>{workspaces.message}</span></div>}
      {workspaces.busy && <div className="mw-banner"><span>Workspace operation in progress…</span><button type="button" onClick={workspaces.cancel}>Cancel</button></div>}
      {active && <Banner collection={active} browse={browse} />}
      {browse.openError && <div className="mw-banner warning" role="alert"><Unplug size={15} /><span>{browse.openError}</span><button type="button" onClick={browse.dismissOpenError}>Dismiss</button></div>}
      {browse.linkError && <div className="mw-banner warning" role="alert"><span>{browse.linkError}</span></div>}
      {state.notice && <div className="mw-banner" role="status"><span>{state.notice}</span><button type="button" onClick={() => browse.dispatch({ type: 'dismiss-notice' })}>Dismiss</button></div>}
      <div className="mw-collection-stage">
        <div className="mw-collection-main">
          {picture ? <PictureStrip items={items} active={selected!} selectedIds={state.selectedIds} queue={queue} outside={browse.outside} rootUnavailable={rootUnavailable}
              onClick={click} onStep={browse.move} onGallery={() => browse.setMode('gallery')} onReopen={active?.source === 'folder' && browse.canOpen ? () => void browse.openFolder() : undefined} />
            : showGrid ? <SourceGrid items={items} selectedIds={state.selectedIds} activeId={state.activeId} queue={queue} onClick={click}
              onMove={(id, extend) => extend ? browse.extend(id) : browse.select(id)} onOpen={browse.openPicture} onClear={browse.clearSelection}
              label={`${active!.title} items`} rootUnavailable={rootUnavailable}
              position={{ restore: browse.galleryPosition, queryRevision: browse.queryRevision, report: (anchorId, offset) => { browse.galleryAt.current = { anchorId, offset }; } }} />
            : <Empty browse={browse} />}
        </div>
        <RegistrationPanel registration={browse.registration} />
        {!browse.registration.shown && <SelectedTaskPanel controller={browse.task} onRegister={items => { browse.task.close(); void browse.registration.start(items.filter(item => !item.catalogueId)); }} onResult={onOpenSource} />}
        {active && !browse.registration.shown && !browse.task.shown && browse.inspectorShown && <SourceInspector items={selection} active={selected} view={state.inspector === 'text' ? 'text' : 'details'} queue={queue}
          outside={browse.outside} hidden={browse.hidden} rootUnavailable={rootUnavailable} picture={picture} text={browse.text}
          actions={{ onView: view => browse.setInspector(view), onClose: () => browse.setInspector('closed'), onOpenSource, onOpenPicture: browse.openPicture,
            onLinkText: browse.openLink, onUnlinkText: () => void browse.unlinkText(), onClearSelection: browse.clearSelection }} />}
      </div>
      <footer className="mw-collection-footer">
        <span>{active ? countLabel(active, visible.length, state.query) : 'No folder open'}</span>
        <span>{selection.length ? `${selection.length.toLocaleString('en-GB')} selected` : 'Nothing selected'}{hiddenLabel}</span>
        {active?.source === 'folder' && <span>{bytesLabel(active)}</span>}
        <span className="mw-footer-right">{active?.key.startsWith('saved:') ? 'Saved references · cached previews' : 'Browsing originals · No copy'}</span>
      </footer>
    </main>
    {browse.linking && selected && <LinkTextDialog target={selected} collections={state.order.map(key => state.collections[key])} onClose={browse.closeLink} onLinked={browse.text.refresh} />}
  </div>;
}
