// The Folder screen (contracts: folder): what is in the folder, as a large grid of real thumbnails, with
// pictures, recordings and documents as filters and one line on what can be searched so far. The folder
// browsing controller (mediawell-browse-controller) drives it unchanged; this file is its view. Opening a
// picture, recording or PDF hands the window to its screen; the controller keeps the gallery position for the way back.
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ChevronDown, FileText, Film, Image as ImageIcon, Info, LoaderCircle, Settings2, Check, FolderOpen } from 'lucide-react';
import type { BrowseController } from './mediawell-browse-controller';
import { folderSummary, type KindFilter, type ViewState } from './mediawell-browse-state';
import { PreviewQueue } from './mediawell-browse-previews';
import { SourceGrid, type CardClick } from './mediawell-source-grid';
import { SourceInspector } from './mediawell-source-inspector';
import { PhotoScreen } from './photo-screen';
import { RecordingScreen } from './recording-screen';
import { DocumentScreen, isReadableDocument } from './document-screen';
import { playback } from './recording-player';
import { LinkTextDialog } from './mediawell-link-text';
import { RegistrationPanel } from './mediawell-registration';
import { SelectedTaskPanel } from './mediawell-task-panel';
import { Banner, Empty } from './mediawell-browser';
import { AppWindow } from './app-window';
import type { VaultFrame } from './vault-frame';
import './folder-screen.css';

export type FolderShell = {
  bindings: { palette?: string; cheat?: string };
  onPalette: () => void;
  onCheat: () => void;
  onSettings: () => void;
  heading: RefObject<HTMLHeadingElement | null>;
  findInput: RefObject<HTMLInputElement | null>;
};

const isRecording = (kind?: string) => kind === 'audio' || kind === 'video';
const count = (value: number) => value.toLocaleString('en-GB');
const items = (value: number) => `${count(value)} ${value === 1 ? 'item' : 'items'}`;

/** The folder menu. "Keep a copy" joins it with its screen; today it holds Settings. */
export type EarlierLink = { id: string; label: string; run: () => void };

function FolderMenu({ onSettings, earlier }: { onSettings: () => void; earlier?: EarlierLink[] }) {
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
      {earlier && earlier.length > 0 && <div role="group" aria-label="Earlier pages (temporary)" className="fo-group">
        <span className="fo-grouplabel">Earlier pages (temporary)</span>
        {earlier.map(link => <button key={link.id} type="button" role="menuitem" onClick={() => { setOpen(false); link.run(); }}><span>{link.label}</span></button>)}
      </div>}
    </div>}
  </span>;
}

const FILTERS: { id: Exclude<KindFilter, 'every'>; label: string; Icon?: typeof ImageIcon }[] = [
  { id: 'media', label: 'All' },
  { id: 'picture', label: 'Pictures', Icon: ImageIcon },
  { id: 'recording', label: 'Recordings', Icon: Film },
  { id: 'document', label: 'Documents', Icon: FileText },
];

export function FolderScreen({ browse, shell, banners, aside, status, onOpenSource, onStart, earlier, vault }: {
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
  /** The earlier pages, reachable from the folder menu while the new screens are built. */
  earlier?: EarlierLink[];
  /** Inside a vault: what the vault replaces (its name and switcher, menu, Back) and adds (record bar, folder chips, notices). */
  vault?: VaultFrame;
}) {
  const queue = useMemo(() => new PreviewQueue(), []);
  // PDF workers use their own single slot so a slow document cannot hold up pictures.
  const covers = useMemo(() => new PreviewQueue(undefined, 1), []);
  useEffect(() => () => { queue.dispose(); covers.dispose(); }, [queue, covers]);
  // The player outlives the Recording screen (playback goes on behind the folder) but not the Folder screen.
  useEffect(() => () => playback.stop(), []);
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
  // A vault shows only its own folders, never the imported library that the controller falls back to.
  const folder = vault && active?.key !== browse.group?.key ? null : active;
  const opened = folder?.source === 'folder';
  const summary = folder ? folderSummary(folder) : null;
  const shown = folder ? visible : [];
  const picture = !!folder && browse.mode === 'picture-strip' && !!selected;
  const recording = !!folder && browse.mode === 'recording' && !!selected && isRecording(selected.kind);
  const reading = !!folder && browse.mode === 'document' && !!selected && isReadableDocument(selected);
  const rootUnavailable = folder?.root === 'unavailable';
  const title = !folder ? 'MultiWell' : opened ? folder.title : 'Kept in MultiWell';
  const filtered = state.kind !== 'media' || !!state.query.trim();
  const partialInventory = !vault && opened && (summary?.phase === 'looking' || summary?.phase === 'stopped');

  const phrase = !summary ? '' : summary.phase === 'looking' ? `${items(summary.counts.media)} so far, still looking`
    : summary.phase === 'stopped' ? `${items(summary.counts.media)} so far, stopped looking` : items(summary.counts.media);
  // With no openable item to show, the controller's own states (failed, disconnected, unavailable) keep their copy and recovery.
  const emptyView: ViewState = !opened ? 'no-folder' : browse.view === 'failed' || browse.view === 'disconnected' || browse.view === 'unavailable' ? browse.view : summary?.phase === 'looking' ? 'searching' : 'stopped';
  const nothingHere = folder && summary && !shown.length ? (summary.counts.media > 0 ? 'filtered' : summary.phase === 'empty' && opened ? 'empty' : 'other') : null;

  // A plain click opens what has a screen (pictures, recordings, PDFs) and otherwise selects with its details; Command and Shift select.
  const click = ({ id, toggle, extend }: CardClick) => {
    if (toggle) return browse.toggle(id);
    if (extend) return browse.extend(id);
    if (hasScreen(id)) return open(id);
    browse.select(id, true);
  };
  const hasScreen = (id: string) => { const item = shown.find(entry => entry.id === id); return item?.kind === 'image' || isRecording(item?.kind) || (!!item && isReadableDocument(item)); };
  const open = (id: string) => {
    const found = shown.find(item => item.id === id);
    if (isRecording(found?.kind)) browse.openRecording(id); else if (found && isReadableDocument(found)) browse.openDocument(id); else browse.openPicture(id);
    browse.setInspector('closed');
  };
  // Enter and double-click do what a plain click does: pictures, recordings and PDFs have their screens, the other kinds only select until theirs exist.
  const openItem = (id: string) => hasScreen(id) ? open(id) : browse.select(id, true);

  const looking = folder?.discovery === 'running';
  const tools = vault ? vault.tools : <>
    <FolderMenu onSettings={shell.onSettings} earlier={earlier} />
    {opened && <>
    {looking && <button type="button" className="fo-btn" onClick={() => void browse.stop()}>Stop looking</button>}
    {folder?.discovery === 'stopping' && <button type="button" className="fo-btn" disabled>Stopping…</button>}
    {summary?.phase === 'done' && <span className="fo-found"><Check size={15} aria-hidden="true" /><span>Everything found.</span></span>}
    </>}
  </>;

  const notices = <>
    {workspaces.message && <div className={`mw-banner${workspaces.message.startsWith('Workspace operation failed.') ? ' warning' : ''}`} role={workspaces.message.startsWith('Workspace operation failed.') ? 'alert' : 'status'}><span>{workspaces.message}</span></div>}
      {workspaces.busy && <div className="mw-banner"><span>Workspace operation in progress…</span><button type="button" onClick={workspaces.cancel}>Cancel</button></div>}
      {banners}
      {/* In a vault, a folder that stopped answering is said in the inspector and the bottom status, with Reconnect, not as a banner. */}
      {folder && !(vault && folder.root === 'unavailable' && !folder.disconnected) && <Banner collection={folder} browse={browse} compact />}
      {vault?.notices}
      {!vault && browse.openError && <div className="mw-banner warning" role="alert"><span>{browse.openError}</span><button type="button" onClick={browse.dismissOpenError}>Dismiss</button></div>}
      {browse.linkError && <div className="mw-banner warning" role="alert"><span>{browse.linkError}</span></div>}
      {state.notice && <div className="mw-banner" role="status"><span>{state.notice}</span><button type="button" onClick={() => browse.dispatch({ type: 'dismiss-notice' })}>Dismiss</button></div>}
  </>;

  // Inside a vault, each viewer shows the item's readable record beside its evidence.
  const evidence = vault?.source && selected ? vault.source(selected) : null;
  const hiddenLabel = browse.hidden ? ` · ${selection.length === 1 ? 'outside filter' : `${count(browse.hidden)} outside filter`}` : '';

  // The link dialog is the Recording screen's "Add one you already have…"; it sits above the screen it was asked from.
  if (recording) return <>
    <RecordingScreen browse={browse} shell={shell} player={playback} recordings={shown.filter(item => isRecording(item.kind))} active={selected!} title={title}
      rootUnavailable={rootUnavailable} notices={notices} status={status} evidence={evidence} />
    {browse.linking && selected && <LinkTextDialog target={selected} collections={state.order.map(key => state.collections[key])} onClose={browse.closeLink} onLinked={browse.text.refresh} />}
  </>;

  if (picture) return <PhotoScreen browse={browse} shell={shell} queue={queue} pictures={shown.filter(item => item.kind === 'image')} active={selected!} title={title} path={folder?.path ?? ''}
    rootUnavailable={rootUnavailable} notices={notices} status={status} evidence={evidence} />;

  if (reading) return <DocumentScreen browse={browse} shell={shell} documents={shown.filter(item => item.kind === 'document' || isReadableDocument(item))} active={selected!} title={title} notices={notices} status={status} evidence={evidence} />;

  return <AppWindow
    back={vault ? vault.back : onStart ? { label: 'Your vaults', onBack: onStart } : null}
    location={vault ? vault.location : <><h1 ref={shell.heading} tabIndex={-1} className="fo-name mw-name" title={title}>{title}</h1>{folder && summary && (opened || summary.counts.media > 0) && <span className="fo-count">, {phrase}</span>}</>}
    tools={tools}
    find={{ value: state.query, onChange: browse.setQuery, label: vault?.findLabel ?? 'Find in this folder', placeholder: vault?.findLabel ?? 'Find in this folder', inputRef: shell.findInput, disabled: !folder || !folder.items.length, onSubmit: vault?.onFind ? () => vault.onFind!(state.query) : undefined }}
    bindings={shell.bindings}
    onPalette={shell.onPalette}
    onCheat={shell.onCheat}
    onSettings={shell.onSettings}
    status={<>
      {vault?.status}
      {!vault && opened && summary?.phase !== "empty" && <span className="fo-stat"><Info size={14} aria-hidden="true" /><span>Only file names can be searched so far.</span></span>}
      {folder?.key.startsWith('saved:') && <span className="fo-note">Saved references · cached previews</span>}
      {selection.length > 1 && <span className="fo-note">{count(selection.length)} selected{hiddenLabel}</span>}
      {status}
    </>}>
    <div className="fo">
      {vault?.above}
      {(vault || folder && summary && (opened || summary.counts.media > 0)) && <div className={`fo-bar${summary?.phase === 'empty' ? ' fo-dim' : ''}`} role="group" aria-label="Show" data-part="filters">
        {vault?.toolbar}
        <div className="fo-seg">
          {FILTERS.map(({ id, label, Icon }) => {
            const group = id === 'media' ? null : summary?.counts[id] ?? null;
            return <button key={id} type="button" aria-pressed={state.kind === id} disabled={!summary || summary.phase === 'empty'} onClick={() => browse.setKind(id)}>
              {Icon && <Icon size={14} aria-hidden="true" />}<span>{label}</span>{group !== null && <small>{count(group)}</small>}
            </button>;
          })}
        </div>
      </div>}
      {notices}
      <div className="mw-collection-stage">
        <div className="mw-collection-main">
          {shown.length ? <SourceGrid items={shown} selectedIds={state.selectedIds} activeId={state.activeId} queue={queue} covers={opened && !rootUnavailable && !folder.disconnected ? covers : undefined} onClick={click}
              onMove={(id, extend) => extend ? browse.extend(id) : browse.select(id)} onOpen={openItem} onClear={browse.clearSelection} lengthBadge
              label={`${title} items`} rootUnavailable={rootUnavailable} caption={vault?.caption} onShown={vault?.onShown}
              position={{ restore: browse.galleryPosition, queryRevision: browse.queryRevision, report: (anchorId, offset) => { browse.galleryAt.current = { anchorId, offset }; } }} />
            : nothingHere === 'empty' && vault?.emptyGallery ? vault.emptyGallery
            : nothingHere === 'empty' ? <div className="fo-empty" role="status">
                <span className="fo-big"><FolderOpen size={34} aria-hidden="true" /></span>
                <b>{vault?.empty ?? 'No pictures, recordings or documents here.'}</b>
                {summary && summary.skipped > 0 && <span className="fo-mut">{count(summary!.skipped)} other {summary!.skipped === 1 ? 'file was' : 'files were'} skipped.</span>}
                {!vault && browse.canOpen && <button type="button" className="fo-primary" onClick={() => void browse.openFolder()} disabled={browse.opening}><FolderOpen size={15} aria-hidden="true" />Choose another folder</button>}
              </div>
            : nothingHere === 'filtered' ? <div className="fo-empty" role="status">
                {partialInventory ? <b>No matches so far.</b> : <>
                  <b>Nothing here matches.</b>
                  <span className="fo-mut">{state.query.trim() ? 'No file name matches what you typed in this group.' : 'This folder has none of these.'}</span>
                </>}
                {filtered && <button type="button" className="fo-btn" onClick={() => { browse.setQuery(''); browse.setKind('media'); }}>Show everything</button>}
              </div>
            : <Empty browse={browse} view={emptyView} />}
          {summary?.phase === 'looking' && !shown.length && <LoaderCircle className="mw-spin fo-loading" size={18} aria-label="Still looking" />}
        </div>
        <RegistrationPanel registration={browse.registration} />
        {!browse.registration.shown && <SelectedTaskPanel controller={browse.task} onRegister={entries => { browse.task.close(); void browse.registration.start(entries.filter(item => !item.catalogueId)); }} onResult={onOpenSource} />}
        {folder && !browse.registration.shown && !browse.task.shown && vault?.inspect && selection.length > 0 && vault.inspect({ queue, canOpen: hasScreen, open })}
        {folder && !browse.registration.shown && !browse.task.shown && !vault?.inspect && browse.inspectorShown && <SourceInspector items={selection} active={selected} view={state.inspector === 'text' ? 'text' : 'details'} queue={queue}
          outside={browse.outside} hidden={browse.hidden} rootUnavailable={rootUnavailable} picture={picture} text={browse.text}
          actions={{ onView: view => browse.setInspector(view), onClose: () => browse.setInspector('closed'), onOpenSource, onOpenPicture: open,
            onLinkText: browse.openLink, onUnlinkText: () => void browse.unlinkText(), onClearSelection: browse.clearSelection }} />}
        {aside}
      </div>
    </div>
    {browse.linking && selected && <LinkTextDialog target={selected} collections={state.order.map(key => state.collections[key])} onClose={browse.closeLink} onLinked={browse.text.refresh} />}
  </AppWindow>;
}
