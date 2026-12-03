// What a vault adds to the folder screen: its name with the switcher, the folder menu, the folder chips,
// the notices for a folder or record that is away, and the dialogs for Rename vault and Remove vault.
// The grid, filters and the item screens are the folder screen's own; this file draws no item.
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Check, ChevronDown, Layers, HardDrive, Plus, TriangleAlert, X } from 'lucide-react';
import type { BrowseController } from './mediawell-browse-controller';
import type { PreviewQueue } from './mediawell-browse-previews';
import { folderSummary, groupCollection, type CollectionItem } from './mediawell-browse-state';
import { FilesEmpty, FilesInspector, type FilesWork } from './files-record';
import { useItemRecord, useRecordCaptions } from './files-record-reads';
import type { SourceEvidence, SourceRoutes } from './source-record';
import { AddToSelection } from './selection-add';
import { useOrganisations } from './organise-state';
import { RecordOrganisation, SourceActions, locate } from './playlists';
import type { VaultSession } from './vault-session';
import { awayWords, foldersLine, plural, vaultAwayShort, vaultPath, vaultBridge, type VaultFolder } from './vault-api';
import './vault-screens.css';

/** The parts of the folder screen that a vault replaces or adds. */
export type VaultFrame = {
  back: { label: string; onBack: () => void };
  location: ReactNode;
  tools: ReactNode;
  findLabel: string;
  /** Enter in Find: opens the Find screen with what was typed. */
  onFind?: (query: string) => void;
  /** Between the window bar and the filters: the record bar and the folder chips. */
  above: ReactNode;
  toolbar?: ReactNode;
  notices: ReactNode;
  status: ReactNode;
  /** The grid's empty states in a vault: nothing to offer except what the vault itself can do. */
  empty: string;
  /** An empty vault whose folders are all here: the gallery offers Choose files inside it. */
  emptyGallery?: ReactNode;
  /** Files: the inspector of the selection, with what each record holds and the way into work. */
  inspect?: (here: { queue: PreviewQueue; canOpen: (id: string) => boolean; open: (id: string) => void }) => ReactNode;
  /** A tile's caption from its record, or null to keep the tile's own line; `onShown` names the tiles in view. */
  caption?: (item: CollectionItem) => string | null;
  onShown?: (items: CollectionItem[]) => void;
  /** The picture, document and recording screens: the record of the item in view, beside its evidence. Null for any other item. */
  source?: (item: CollectionItem) => SourceEvidence | null;
};

/** Closes a popover on a click outside it or Escape. */
export function useDismiss(open: boolean, close: () => void) {
  const wrap = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (!wrap.current?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', escape); };
  }, [open, close]);
  return wrap;
}

export function Switcher({ name, session, onVaults, onNew, onSwitch }: { name: string; session: VaultSession; onVaults: () => void; onNew: () => void; onSwitch: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const wrap = useDismiss(open, () => setOpen(false));
  const toggle = () => { if (!open) void session.reload(); setOpen(value => !value); };
  const others = (session.vaults ?? []).filter(vault => vault.vaultId !== session.current?.view.vaultId);
  const choose = (action: () => void) => () => { setOpen(false); action(); };
  return <span className="vf-switch" ref={wrap}>
    <button type="button" className="vf-namebtn" aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
      <span className="mw-name" title={name}>{name}</span><ChevronDown size={14} aria-hidden="true" />
    </button>
    {open && <>
      <div className="vf-dim" aria-hidden="true" onMouseDown={() => setOpen(false)} />
      <div className="vf-pop" role="menu" aria-label="Switch vault">
        <div className="vf-cap">Switch vault</div>
        <button type="button" role="menuitem" className="vf-row cur" onClick={() => setOpen(false)}>
          <Check size={16} aria-hidden="true" />
          <span className="vf-t"><b className="mw-name" title={name}>{name}</b><span>{`${foldersLine(session.current!.view)}, current vault`}</span></span>
        </button>
        {others.map(vault => {
          const away = vaultAwayShort(vault);
          return <button key={vault.vaultId} type="button" role="menuitem" className="vf-row" onClick={choose(() => onSwitch(vault.vaultId))}>
            <span className={`vf-ico${away ? ' warn' : ''}`}>{away ? <HardDrive size={15} aria-hidden="true" /> : <Layers size={15} aria-hidden="true" />}</span>
            <span className="vf-t"><b className="mw-name" title={vault.name}>{vault.name}</b>{away ? <span className="warn">{away}</span> : <span>{foldersLine(vault)}</span>}</span>
          </button>;
        })}
        {session.vaults && !others.length && <p className="vf-none">No other vaults yet.</p>}
        <div className="vf-hr" />
        <button type="button" role="menuitem" className="vf-row plain" onClick={choose(onVaults)}><span className="vf-t"><b>Your vaults</b></span></button>
        <button type="button" role="menuitem" className="vf-row plain" onClick={choose(onNew)}><Plus size={15} aria-hidden="true" /><span className="vf-t"><b>New vault…</b></span></button>
      </div>
    </>}
  </span>;
}

/** Files, Process and triage and Explore: the places of one vault, equal, one click apart. The vault's name stays in the window location in all. */
export function PlaceSwitch({ place, onFiles, onModels, onExplore }: { place: 'files' | 'models' | 'explore'; onFiles: () => void; onModels: () => void; onExplore?: () => void }) {
  return <div className="fo-seg vf-places" role="group" aria-label="Places in this vault" data-part="views">
    <button type="button" aria-pressed={place === 'files'} aria-label={place === 'files' ? 'Files' : 'Files, opens the vault'} onClick={place === 'files' ? undefined : onFiles}>Files</button>
    <button type="button" aria-pressed={place === 'models'} onClick={place === 'models' ? undefined : onModels}>Process and triage</button>
    {onExplore && <button type="button" aria-pressed={place === 'explore'} onClick={place === 'explore' ? undefined : onExplore}>Explore</button>}
  </div>;
}

/** The count in the window location, from every folder of the vault at once. */
export function vaultItemsLine(browse: BrowseController): string | null {
  const { group } = browse;
  const all = group ? folderSummary(groupCollection({ ...group, focus: null }, browse.state.collections)) : null;
  return all && (all.counts.media > 0 || all.phase === 'done') ? plural(all.counts.media, 'item') + (all.phase === 'looking' ? ' so far' : '') : null;
}

function VaultMenu({ session, onRename, onRemove, copies, onKeepCopy, selections }: { session: VaultSession; onRename: () => void; onRemove: () => void;
  copies: VaultFolder[]; onKeepCopy?: (folder: VaultFolder) => void; selections?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const wrap = useDismiss(open, () => setOpen(false));
  const run = (action: () => void) => () => { setOpen(false); action(); };
  return <span className="fo-menuwrap" ref={wrap}>
    <button type="button" className="fo-menubtn" aria-label="Folder menu" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}><ChevronDown size={15} aria-hidden="true" /></button>
    {open && <div className="fo-pop" role="menu">
      <button type="button" role="menuitem" disabled={!!session.opening} onClick={run(() => void session.addFolder())}><span>Add a folder…</span></button>
      {onKeepCopy && copies.map(folder => <button key={folder.folderId} type="button" role="menuitem" onClick={run(() => onKeepCopy(folder))}>
        <span>{folder.keptAt ? `Kept copy of ${folder.name}…` : copies.length === 1 ? 'Keep a copy…' : `Keep a copy of ${folder.name}…`}</span></button>)}
      {selections && <div className="fo-group" role="group" aria-label="Selections" onClick={() => setOpen(false)}><span className="fo-grouplabel">Selections</span>{selections}</div>}
      <button type="button" role="menuitem" onClick={run(onRename)}><span>Rename vault…</span></button>
      <button type="button" role="menuitem" onClick={run(onRemove)}><span>Remove vault…</span></button>
    </div>}
  </span>;
}

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.querySelector<HTMLElement>('input, button')?.focus();
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [onClose]);
  return <div className="vf-modal" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="vf-dialog" role="dialog" aria-modal="true" aria-labelledby="vf-dialog-title" ref={box}>
      <h2 id="vf-dialog-title">{title}</h2>
      {children}
    </div>
  </div>;
}

function RenameDialog({ session, onClose }: { session: VaultSession; onClose: () => void }) {
  const current = session.current!.view.name;
  const [name, setName] = useState(current);
  const taken = (session.vaults ?? []).some(vault => vault.vaultId !== session.current!.view.vaultId && vault.name.toLowerCase() === name.trim().toLowerCase());
  const ready = !!name.trim() && name.trim() !== current && !taken && !session.opening;
  const save = async () => { if (ready && await session.rename(name.trim())) onClose(); };
  return <Dialog title="Rename vault" onClose={onClose}>
    <label className="vf-field"><span>Name</span><input type="text" value={name} maxLength={120} className={taken ? 'bad' : ''} onChange={event => setName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') void save(); }} /></label>
    {taken && <p className="vf-err" role="alert">You already have a vault called {name.trim()}. Choose another name.</p>}
    {session.error && <p className="vf-err" role="alert">{session.error}</p>}
    <div className="vf-acts"><button type="button" onClick={onClose}>Cancel</button><button type="button" className="pri" disabled={!ready} onClick={() => void save()}>Rename</button></div>
  </Dialog>;
}

function RemoveDialog({ session, onClose, onRemoved }: { session: VaultSession; onClose: () => void; onRemoved: () => void }) {
  const go = async () => { if (await session.removeVault()) { onClose(); onRemoved(); } };
  return <Dialog title={`Remove ${session.current!.view.name}?`} onClose={onClose}>
    <p>Your files are not touched. Only this vault is forgotten: its folders and its record folder stay where they are.</p>
    {session.error && <p className="vf-err" role="alert">{session.error}</p>}
    <div className="vf-acts"><button type="button" onClick={onClose}>Cancel</button><button type="button" className="danger" disabled={!!session.opening} onClick={() => void go()}>Remove vault</button></div>
  </Dialog>;
}

/** The dialogs of a vault, opened from its folder menu. */
function Dialogs({ session, which, close, onRemoved }: { session: VaultSession; which: 'rename' | 'remove' | null; close: () => void; onRemoved: () => void }) {
  if (!which || !session.current) return null;
  return which === 'rename' ? <RenameDialog session={session} onClose={close} /> : <RemoveDialog session={session} onClose={close} onRemoved={onRemoved} />;
}

function FolderNote({ folder, session }: { folder: VaultFolder; session: VaultSession }) {
  if (folder.state !== 'away') return null;
  const busy = folder.reason === 'try-again';
  return <div className="vf-note warn" role="status">
    <TriangleAlert size={15} aria-hidden="true" />
    <span>{awayWords(folder.name, folder)} Its items are not shown.{' '}
      {busy ? <button type="button" className="vf-link" disabled={!!session.opening} onClick={() => void session.enter(session.current!.view.vaultId)}>Try again</button>
        : <>{folder.reason === 'not-connected' ? 'Connect the disk, or ' : ''}<button type="button" className="vf-link" disabled={!!session.opening} onClick={() => void session.relocate(folder.folderId)}>{folder.reason === 'not-connected' ? 'choose where it moved…' : 'Choose where it moved…'}</button></>}
    </span>
  </div>;
}

function RecordBar({ session }: { session: VaultSession }) {
  const { record, folders } = session.current!.view;
  const keptRecordsHere = folders.some(folder => folder.keptAt && folder.location);
  const away = record.state === 'away';
  const label = away ? `${record.name}${record.disk ? `, on ${record.disk}` : ''}` : `${record.name}, ${record.displayPath}`;
  return <>
    <div className="vf-record" data-part="record">
      <b className={away ? 'warn' : ''}>{away ? 'Record folder not connected' : 'Record folder'}</b>
      <span className="vf-path mw-name" title={label}>{label}</span>
      <span className="vf-sp" />
      {away && <button type="button" className="vf-link" disabled={!!session.opening} onClick={() => void session.chooseRecord()}>Choose where it moved…</button>}
    </div>
    {away && record.state === 'away' && <div className="vf-note warn banner" role="status">
      <TriangleAlert size={15} aria-hidden="true" />
      <span>{record.reason === 'not-connected' ? `The record is on ${record.disk ?? 'a disk'}, which is not connected.` : awayWords('The record folder', record)} {keptRecordsHere ? 'Records beside the kept copies can still be read.' : 'Items still open, but tags and transcripts cannot be read or saved until it is.'}</span>
    </div>}
  </>;
}

/** Everything the folder screen takes from a vault. A vault is the session's `current`; the group is its open folders. */
export function useVaultFrame({ session, browse, onVaults, onNew, onSwitch, onModels, onFind, heading, files, routes, onKeepCopy }: {
  session: VaultSession; browse: BrowseController; onVaults: () => void; onNew: () => void; onSwitch: (id: string) => void; onModels?: () => void; onFind?: (query: string) => void;
  heading: RefObject<HTMLHeadingElement | null>;
  /** Where Files hands over to work, and the job running now. */
  files?: FilesWork;
  /** Where the record panel of an open item leads: triage, and back to where it was opened from. */
  routes?: SourceRoutes;
  onKeepCopy?: (folder: VaultFolder) => void;
}): VaultFrame {
  const [which, setWhich] = useState<'rename' | 'remove' | null>(null);
  const dialogs = { which, set: setWhich };
  const open = session.current!;
  const { group } = browse;
  const away = open.view.folders.filter(folder => folder.state === 'away');
  const counts = (key: string) => { const held = browse.state.collections[key]; return held ? folderSummary(held) : null; };
  const whole = browse.active ? folderSummary(browse.active) : null;
  const everything = group ? folderSummary(groupCollection({ ...group, focus: null }, browse.state.collections)) : null;
  const focused = open.view.folders.find(folder => folder.state === 'available' && folder.location?.locationId === group?.focus);
  const shown = whole && (whole.counts.media > 0 || whole.phase === 'done') ? plural(whole.counts.media, 'item') + (whole.phase === 'looking' ? ' so far' : '') + (away.length > 0 && !group?.focus ? ' shown' : '') : null;
  // Files: records are read again when the job running here moves on.
  const [readingChange, setReadingChange] = useState(0);
  const refresh = `${readingChange}:${files?.running ? `${files.running.name}:${files.running.done}` : ''}`;
  const captions = useRecordCaptions(open.view.vaultId, open.view, refresh);
  const single = browse.selection.length === 1 ? browse.selected : null;
  const read = useItemRecord(open.view.vaultId, single ? vaultPath(open.view, single) : null, refresh);
  // The item's folder is away when the vault says so, or when its folder stopped answering while it was listed.
  const home = single ? open.view.folders.find(entry => entry.location?.locationId === single.locationId) : undefined;
  const disconnected = !!single && (home?.state === 'away' || (single.locationId ? browse.state.collections[single.locationId]?.root === 'unavailable' : false) || single.availability === 'offline');
  const silent = open.view.folders.filter(entry => entry.state === 'available' && entry.location && browse.state.collections[entry.location.locationId]?.root === 'unavailable');
  const inspect: VaultFrame['inspect'] = ({ queue, canOpen, open: openOriginal }) => <FilesInspector items={browse.selection} item={single} queue={queue} read={read}
    away={disconnected && home ? { folderId: home.folderId, folderName: home.name } : null} work={files ?? null} onReview={routes?.onReview}
    canOpen={!!single && canOpen(single.id)} onOpen={() => single && openOriginal(single.id)} onReconnect={id => void session.relocate(id)} reconnecting={!!session.opening}
    onClose={browse.clearSelection} />;
  // The viewers show the same read: in a viewer the one item in view is the selection. Inside a vault each also offers
  // Add to playlist… and Link to… for the place in view, and its record lists what includes it (playlists.tsx).
  const organised = useOrganisations(open.view.vaultId);
  const find = (path: string) => locate(browse, open.view as never, path);
  const itemPath = single ? vaultPath(open.view, single) : null;
  const source: VaultFrame['source'] = item => single && item.id === single.id ? {
    read, readingAnchor: routes?.readingAnchor, onReview: routes?.onReview, returnTo: routes?.returnTo ?? null,
    away: disconnected && home ? { folderName: home.name, onReconnect: () => void session.relocate(home.folderId), reconnecting: !!session.opening } : null,
    ...(itemPath ? { recordTarget: { vaultId: open.view.vaultId, path: itemPath, refresh } } : {}),
    ...(itemPath && organised.available ? {
      addSelection: (place, look, moment) => open.view.localOnlyLocked ? null
        : <AddToSelection key={`${open.view.vaultId}:${item.id}:${item.revision}`} organised={organised} item={item} path={itemPath}
            place={place} look={look} moment={moment} inactive={!!session.opening} onSaved={routes?.onOpenOrganisation} />,
      actions: (place, look) => <SourceActions vault={open.view.vaultId} organised={organised} anchor={{ path: itemPath, ...(place ? { place } : {}) }} find={find} look={look} />,
      organisation: <RecordOrganisation organised={organised} path={itemPath} record={read.state === 'ready' ? read.record : null} find={find} onOpenAnchor={routes?.onOpenAnchor} onOpenEntry={routes?.onOpenOrganisation} />,
    } : {}),
    onPageXmlCommands: routes?.onPageXmlCommands,
    ...(itemPath && item.kind === 'image' ? {
      pageXml: { vault: open.view.vaultId, path: itemPath, refresh: () => setReadingChange(count => count + 1) },
    } : {}),
  } : null;
  const selections = !open.view.localOnlyLocked && routes?.onOpenOrganisation ? organised.saved?.entries.filter(entry => entry.type === 'selection') ?? [] : [];
  return {
    inspect, source, caption: captions.caption, onShown: captions.want,
    emptyGallery: !away.length || away.length < open.view.folders.length ? <FilesEmpty busy={!!session.opening} onChoose={() => void session.addFolder()} /> : undefined,
    back: { label: 'Your vaults', onBack: onVaults },
    location: <>
      <h1 ref={heading} tabIndex={-1} className="fo-name vf-h1">
        <Switcher name={open.view.name} session={session} onVaults={onVaults} onNew={onNew} onSwitch={onSwitch} />
      </h1>
      {(focused || shown) && <span className="fo-count mw-name" title={focused?.name}>{[focused?.name, shown].filter(Boolean).join(' · ')}</span>}
    </>,
    tools: <VaultMenu session={session} onRename={() => dialogs.set('rename')} onRemove={() => dialogs.set('remove')}
      onKeepCopy={vaultBridge()?.keepCopyPlan ? onKeepCopy : undefined}
      selections={selections.length > 0 ? selections.map(entry => <button type="button" role="menuitem" key={entry.id}
        onClick={() => routes?.onOpenOrganisation?.(entry)}><span>{entry.name}</span></button>) : undefined}
      copies={(focused ? [focused] : open.view.folders).filter(folder => folder.state === 'available' || folder.keptAt)} />,
    findLabel: 'Find in this vault',
    onFind,
    above: null,
    toolbar: <>
      {onModels && <PlaceSwitch place="files" onFiles={() => {}} onModels={onModels} onExplore={onFind ? () => onFind('') : undefined} />}
      <details className="vf-folders"><summary className="mw-name" title={focused?.name}>{focused?.name ?? 'All folders'}{away.length ? `, ${away.length} away` : ''} ▾</summary><div className="vf-folderpop">
        <button type="button" onClick={() => browse.focusGroup(null)}>All folders {everything?.counts.media ?? ''}</button>
        {open.view.folders.map(folder => <div key={folder.folderId}>
          {folder.state === 'available' && folder.location ? <button type="button" className="mw-name" title={folder.name} onClick={() => browse.focusGroup(folder.location!.locationId)}>{folder.name} · {counts(folder.location.locationId)?.counts.media ?? 'Counting…'}</button> : <span className="mw-name" title={folder.name}>{folder.name} · away</span>}
        </div>)}
      </div></details>
    </>,
    notices: <>
      {session.error && <div className="mw-banner warning" role="alert"><span>{session.error}</span><button type="button" onClick={session.clearError}>Dismiss</button></div>}
      {session.notes.map(note => <div key={note.id} className="mw-banner" role="status"><span>{note.text}</span><button type="button" aria-label="Dismiss note" onClick={() => session.dismiss(note.id)}><X size={12} aria-hidden="true" /></button></div>)}
      {away.map(folder => <FolderNote key={folder.folderId} folder={folder} session={session} />)}
      <Dialogs session={session} which={dialogs.which} close={() => dialogs.set(null)} onRemoved={onVaults} />
    </>,
    status: <><RecordBar session={session} />{silent.map(entry => <span key={entry.folderId} className="fo-note">{entry.name} folder is disconnected. <button type="button" className="vf-link" disabled={!!session.opening} onClick={() => void session.relocate(entry.folderId)}>Reconnect source</button></span>)}{open.searchable ? null : <span className="fo-note">This vault's search could not be opened. File names can still be searched.</span>}</>,
    empty: away.length > 0 && away.length === open.view.folders.length ? 'Every folder in this vault is away, so there is nothing to show yet.' : 'No pictures, recordings or documents here.',
  };
}
