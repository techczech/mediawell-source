// The Folder screen (contracts: folder): what is in the folder, as a large grid of real thumbnails, with
// pictures, recordings and documents as filters and one line on what can be searched so far. The folder
// browsing controller (mediawell-browse-controller) drives it unchanged; this file is its view. The
// single-picture view is the controller's Picture and strip, shown here until Photo has its own screen.
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ChevronDown, FileText, Film, Image as ImageIcon, Info, LoaderCircle, Settings2, Check, FolderOpen } from 'lucide-react';
import type { BrowseController } from './mediawell-browse-controller';
import { folderSummary, type KindFilter, type ViewState } from './mediawell-browse-state';
import { PreviewQueue } from './mediawell-browse-previews';
import { SourceGrid, type CardClick } from './mediawell-source-grid';
import { SourceInspector } from './mediawell-source-inspector';
import { PictureStrip } from './mediawell-picture-strip';
import { LinkTextDialog } from './mediawell-link-text';
import { RegistrationPanel } from './mediawell-registration';
import { SelectedTaskPanel } from './mediawell-task-panel';
import { Banner, Empty } from './mediawell-browser';
import { AppWindow } from './app-window';
import './folder-screen.css';

export type FolderShell = {
  bindings: { palette?: string; cheat?: string };
  onPalette: () => void;
  onCheat: () => void;
  onSettings: () => void;
  heading: RefObject<HTMLHeadingElement | null>;
  findInput: RefObject<HTMLInputElement | null>;
};

const count = (value: number) => value.toLocaleString('en-GB');
const items = (value: number) => `${count(value)} ${value === 1 ? 'item' : 'items'}`;

/** The folder menu. "Keep a copy" joins it with its screen; today it holds Settings. */
function FolderMenu({ onSettings }: { onSettings: () => void }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (!wrap.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', escape); };
  }, [open]);
  return <span className="fo-menuwrap" ref={wrap}>
    <button type="button" className="fo-menubtn" aria-label="Folder menu" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}><ChevronDown size={15} aria-hidden="true" /></button>
    {open && <div className="fo-pop" role="menu">
      <button type="button" role="menuitem" onClick={() => { setOpen(false); onSettings(); }}><Settings2 size={15} aria-hidden="true" /><span>Settings</span></button>
    </div>}
  </span>;
}

const FILTERS: { id: Exclude<KindFilter, 'every'>; label: string; Icon?: typeof ImageIcon }[] = [
  { id: 'media', label: 'All' },
  { id: 'picture', label: 'Pictures', Icon: ImageIcon },
  { id: 'recording', label: 'Recordings', Icon: Film },
  { id: 'document', label: 'Documents', Icon: FileText },
];

export function FolderScreen({ browse, shell, banners, aside, status, onOpenSource, onStart }: {
  browse: BrowseController;
  shell: FolderShell;
  /** Messages about the engine or library that sit above the grid. */
  banners?: ReactNode;
  /** Panels the commands open beside the grid, such as processing setup. */
  aside?: ReactNode;
  /** An extra note at the left of the bottom line. */
  status?: ReactNode;
  onOpenSource: (id: string) => void;
  /** Back on the Folder root goes to Start. */
  onStart?: () => void;
}) {
  const queue = useMemo(() => new PreviewQueue(), []);
  useEffect(() => () => queue.dispose(), [queue]);
  // A refused preview (source moved, changed or replaced) asks for a fresh checked answer about the folder.
  useEffect(() => { queue.onRefused = () => { browse.recheck(); void browse.workspaces.recheck(); }; return () => { queue.onRefused = null; }; }, [queue, browse.recheck]);
  // This screen opens with every filter on All and the details panel closed, and hands the controller back as it found it.
  useEffect(() => {
    browse.setKind('media');
    browse.setInspector('closed');
    return () => { browse.setKind('every'); browse.setInspector('details'); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const { state, active, visible, selected, selection, workspaces } = browse;
  // With no folder opened, the media already added to the app (the imported library, and the teaching example) show as one more collection.
  const folder = active;
  const opened = active?.source === 'folder';
  const summary = folder ? folderSummary(folder) : null;
  const shown = folder ? visible : [];
  const picture = !!folder && browse.mode === 'picture-strip' && !!selected;
  const rootUnavailable = folder?.root === 'unavailable';
  const title = !folder ? 'MultiWell' : opened ? folder.title : 'Kept in MultiWell';
  const filtered = state.kind !== 'media' || !!state.query.trim();

  const phrase = !summary ? '' : summary.phase === 'looking' ? `${items(summary.counts.media)} so far, still looking`
    : summary.phase === 'stopped' ? `${items(summary.counts.media)} so far, stopped looking` : items(summary.counts.media);
  // With no openable item to show, the controller's own states (failed, disconnected, unavailable) keep their copy and recovery.
  const emptyView: ViewState = !opened ? 'no-folder' : browse.view === 'failed' || browse.view === 'disconnected' || browse.view === 'unavailable' ? browse.view : summary?.phase === 'looking' ? 'searching' : 'stopped';
  const nothingHere = folder && summary && !shown.length ? (summary.counts.media > 0 ? 'filtered' : summary.phase === 'empty' && opened ? 'empty' : 'other') : null;

  // A plain click opens what has a screen (pictures) and otherwise selects with its details; Command and Shift select.
  const click = ({ id, toggle, extend }: CardClick) => {
    if (toggle) return browse.toggle(id);
    if (extend) return browse.extend(id);
    if (shown.find(item => item.id === id)?.kind === 'image') return open(id);
    browse.select(id, true);
  };
  const open = (id: string) => { browse.openPicture(id); browse.setInspector('closed'); };
  const stripClick = ({ id, toggle, extend }: CardClick) => toggle ? browse.toggle(id) : extend ? browse.extend(id) : browse.select(id, false);

  const looking = folder?.discovery === 'running';
  const tools = opened && !picture ? <>
    <FolderMenu onSettings={shell.onSettings} />
    {looking && <button type="button" className="fo-btn" onClick={() => void browse.stop()}>Stop looking</button>}
    {folder?.discovery === 'stopping' && <button type="button" className="fo-btn" disabled>Stopping…</button>}
    {summary?.phase === 'done' && <span className="fo-found"><Check size={15} aria-hidden="true" /><span>Everything found.</span></span>}
  </> : null;

  const hiddenLabel = browse.hidden ? ` · ${selection.length === 1 ? 'outside filter' : `${count(browse.hidden)} outside filter`}` : '';

  return <AppWindow
    back={picture ? { label: `Back to ${title}`, onBack: () => browse.setMode('gallery') } : onStart ? { label: 'Your folders', onBack: onStart } : null}
    location={<><h1 ref={shell.heading} tabIndex={-1} className="fo-name">{title}</h1>{folder && summary && (opened || summary.counts.media > 0) && <span className="fo-count">, {phrase}</span>}</>}
    tools={tools}
    find={{ value: state.query, onChange: browse.setQuery, label: 'Find in this folder', placeholder: 'Find in this folder', inputRef: shell.findInput, disabled: !folder || !folder.items.length }}
    bindings={shell.bindings}
    onPalette={shell.onPalette}
    onCheat={shell.onCheat}
    onSettings={shell.onSettings}
    status={<>
      {opened && summary?.phase !== "empty" && <span className="fo-stat"><Info size={14} aria-hidden="true" /><span>Only file names can be searched so far.</span></span>}
      {folder?.key.startsWith('saved:') && <span className="fo-note">Saved references · cached previews</span>}
      {selection.length > 1 && <span className="fo-note">{count(selection.length)} selected{hiddenLabel}</span>}
      {status}
    </>}>
    <div className={`fo${picture ? ' fo-picture' : ''}`}>
      {folder && summary && !picture && (opened || summary.counts.media > 0) && <div className={`fo-bar${summary.phase === 'empty' ? ' fo-dim' : ''}`} role="group" aria-label="Show" data-part="filters">
        <div className="fo-seg">
          {FILTERS.map(({ id, label, Icon }) => {
            const group = id === 'media' ? null : summary.counts[id];
            return <button key={id} type="button" aria-pressed={state.kind === id} disabled={summary.phase === 'empty'} onClick={() => browse.setKind(id)}>
              {Icon && <Icon size={14} aria-hidden="true" />}<span>{label}</span>{group !== null && <small>{count(group)}</small>}
            </button>;
          })}
        </div>
      </div>}
      {workspaces.message && <div className={`mw-banner${workspaces.message.startsWith('Workspace operation failed.') ? ' warning' : ''}`} role={workspaces.message.startsWith('Workspace operation failed.') ? 'alert' : 'status'}><span>{workspaces.message}</span></div>}
      {workspaces.busy && <div className="mw-banner"><span>Workspace operation in progress…</span><button type="button" onClick={workspaces.cancel}>Cancel</button></div>}
      {banners}
      {folder && <Banner collection={folder} browse={browse} compact />}
      {browse.openError && <div className="mw-banner warning" role="alert"><span>{browse.openError}</span><button type="button" onClick={browse.dismissOpenError}>Dismiss</button></div>}
      {browse.linkError && <div className="mw-banner warning" role="alert"><span>{browse.linkError}</span></div>}
      {state.notice && <div className="mw-banner" role="status"><span>{state.notice}</span><button type="button" onClick={() => browse.dispatch({ type: 'dismiss-notice' })}>Dismiss</button></div>}
      <div className="mw-collection-stage">
        <div className="mw-collection-main">
          {picture ? <PictureStrip items={shown} active={selected!} selectedIds={state.selectedIds} queue={queue} outside={browse.outside} rootUnavailable={rootUnavailable}
              onClick={stripClick} onStep={browse.move} onGallery={() => browse.setMode('gallery')} onReopen={browse.canOpen ? () => void browse.openFolder() : undefined} />
            : shown.length ? <SourceGrid items={shown} selectedIds={state.selectedIds} activeId={state.activeId} queue={queue} onClick={click}
              onMove={(id, extend) => extend ? browse.extend(id) : browse.select(id)} onOpen={open} onClear={browse.clearSelection} lengthBadge
              label={`${title} items`} rootUnavailable={rootUnavailable}
              position={{ restore: browse.galleryPosition, queryRevision: browse.queryRevision, report: (anchorId, offset) => { browse.galleryAt.current = { anchorId, offset }; } }} />
            : nothingHere === 'empty' ? <div className="fo-empty" role="status">
                <span className="fo-big"><FolderOpen size={34} aria-hidden="true" /></span>
                <b>No pictures, recordings or documents here.</b>
                {summary!.skipped > 0 && <span className="fo-mut">{count(summary!.skipped)} other {summary!.skipped === 1 ? 'file was' : 'files were'} skipped.</span>}
                {browse.canOpen && <button type="button" className="fo-primary" onClick={() => void browse.openFolder()} disabled={browse.opening}><FolderOpen size={15} aria-hidden="true" />Choose another folder</button>}
              </div>
            : nothingHere === 'filtered' ? <div className="fo-empty" role="status">
                <b>Nothing here matches.</b>
                <span className="fo-mut">{state.query.trim() ? 'No file name matches what you typed in this group.' : 'This folder has none of these.'}</span>
                {filtered && <button type="button" className="fo-btn" onClick={() => { browse.setQuery(''); browse.setKind('media'); }}>Show everything</button>}
              </div>
            : <Empty browse={browse} view={emptyView} />}
          {summary?.phase === 'looking' && !shown.length && <LoaderCircle className="mw-spin fo-loading" size={18} aria-label="Still looking" />}
        </div>
        <RegistrationPanel registration={browse.registration} />
        {!browse.registration.shown && <SelectedTaskPanel controller={browse.task} onRegister={entries => { browse.task.close(); void browse.registration.start(entries.filter(item => !item.catalogueId)); }} onResult={onOpenSource} />}
        {folder && !browse.registration.shown && !browse.task.shown && browse.inspectorShown && <SourceInspector items={selection} active={selected} view={state.inspector === 'text' ? 'text' : 'details'} queue={queue}
          outside={browse.outside} hidden={browse.hidden} rootUnavailable={rootUnavailable} picture={picture} text={browse.text}
          actions={{ onView: view => browse.setInspector(view), onClose: () => browse.setInspector('closed'), onOpenSource, onOpenPicture: open,
            onLinkText: browse.openLink, onUnlinkText: () => void browse.unlinkText(), onClearSelection: browse.clearSelection }} />}
        {aside}
      </div>
    </div>
    {browse.linking && selected && <LinkTextDialog target={selected} collections={state.order.map(key => state.collections[key])} onClose={browse.closeLink} onLinked={browse.text.refresh} />}
  </AppWindow>;
}
