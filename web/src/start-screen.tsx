// The Start screen (contracts: start): one button to open a folder, one line that nothing is copied,
// the folders opened before with how many items each holds, and a quiet link to the example folder.
// Remembering is not done here: a folder is remembered through the workspace verbs as soon as its
// listing has settled (useRememberOpenedFolders), and this screen only reads that list.
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ChevronRight, FolderOpen, FolderSearch, HardDrive, ShieldCheck } from 'lucide-react';
import type { BrowseController } from './mediawell-browse-controller';
import type { SavedWorkspace } from './mediawell-browse-types';
import { AppWindow } from './app-window';
import type { EarlierLink } from './folder-screen';
import './start-screen.css';

export type StartShell = {
  bindings: { palette?: string; cheat?: string };
  onPalette: () => void;
  onCheat: () => void;
  onSettings: () => void;
  heading: RefObject<HTMLHeadingElement | null>;
};

const count = (value: number) => value.toLocaleString('en-GB');

/** What this screen can say about a remembered folder. The share that is searchable is not stored with a
 *  remembered folder, so only the count is shown: a figure here would be invented. */
export const folderLine = (root: SavedWorkspace['root']) =>
  `${count(root.foundCount)} ${root.foundCount === 1 ? 'item' : 'items'}${root.inventoryComplete ? '' : ' so far'}`;

/** Remembers each folder the person opens, once its listing has settled, by the existing "remember" verb.
 *  A folder already remembered under the same name and size is not remembered again. It is silent on success: no
 *  progress or "remembered" message appears over the folder; a failure still shows its message. */
export function useRememberOpenedFolders(browse: BrowseController) {
  const done = useRef(new Set<string>());
  const { active, workspaces } = browse;
  const key = active?.key, discovery = active?.discovery;
  useEffect(() => {
    if (!active || active.source !== 'folder' || !active.locationId || key!.startsWith('saved:') || active.disconnected) return;
    if (discovery !== 'complete' && discovery !== 'stopped') return;
    if (done.current.has(key!) || workspaces.busy) return;
    done.current.add(key!);
    const same = workspaces.saved.some(row => row.root.name === active.title && row.root.inventoryComplete === active.inventoryComplete && row.root.foundCount === active.foundCount);
    if (!same) void workspaces.remember({ silent: true });
  }, [key, discovery, workspaces.busy, workspaces.saved.length]); // eslint-disable-line react-hooks/exhaustive-deps
}

export function StartScreen({ browse, shell, banners, example, earlier, beforeOpen }: {
  browse: BrowseController;
  shell: StartShell;
  banners?: ReactNode;
  /** The example folder: null when the build has none to offer. */
  example: { onOpen: () => void; disabled: boolean; isOpen: boolean; onRemove: () => void } | null;
  /** The earlier pages, one line under the content while the new screens are built. */
  earlier?: EarlierLink[];
  /** Runs before a folder is opened or reconnected and resolves false to stop (the open example is removed here). */
  beforeOpen?: () => Promise<boolean> | true;
}) {
  const { workspaces } = browse;
  const [trying, setTrying] = useState<string | null>(null);
  const [moved, setMoved] = useState<Set<string>>(new Set());
  const failed = workspaces.message.startsWith('Workspace operation failed.');
  // A reconnect that failed marks that folder unavailable; a new attempt clears the mark.
  useEffect(() => {
    if (workspaces.busy || !trying) return;
    if (failed) setMoved(set => new Set(set).add(trying));
    setTrying(null);
  }, [workspaces.busy]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Runs the open at once when nothing has to be left first; otherwise waits for that and stops if it failed. */
  const gated = (open: () => Promise<unknown>, stopped?: () => void) => {
    const gate = beforeOpen?.();
    if (gate === undefined || gate === true) { void open(); return; }
    void gate.then(ok => { if (ok) return open(); stopped?.(); });
  };
  const choose = (id: string) => {
    setMoved(set => { const next = new Set(set); next.delete(id); return next; });
    setTrying(id);
    gated(() => workspaces.reconnect(id), () => setTrying(null));
  };
  const openChosen = () => gated(() => browse.openFolder());
  const saved = workspaces.saved;
  const note = workspaces.busy ? 'Working…' : workspaces.message;

  return <AppWindow
    location={<h1 ref={shell.heading} tabIndex={-1} className="st-name">MultiWell</h1>}
    bindings={shell.bindings}
    onPalette={shell.onPalette}
    onCheat={shell.onCheat}
    onSettings={shell.onSettings}
    status={note ? <span role={failed ? 'alert' : 'status'}>{note}</span> : null}>
    <div className="st-stage">
      <div className="st-col">
        {banners}
        {browse.openError && <div className="mw-banner warning" role="alert"><span>{browse.openError}</span><button type="button" onClick={browse.dismissOpenError}>Dismiss</button></div>}
        <div className="st-card">
          <div className="st-top">
            {browse.canOpen
              ? <button type="button" className="st-open" onClick={openChosen} disabled={browse.opening}><FolderOpen size={30} aria-hidden="true" /><span>Open a folder…</span></button>
              : <p className="st-line" role="status"><span>Opening a folder needs the MultiWell desktop app.</span></p>}
            <p className="st-line"><ShieldCheck size={16} aria-hidden="true" /><span>Your files stay where they are. Nothing is copied, changed or uploaded.</span></p>
          </div>
          {(saved.length > 0 || example?.isOpen) && <section className="st-recent" aria-label="Your folders">
            <h2 className="st-sec">Your folders</h2>
            {example?.isOpen && <button type="button" className="st-row" onClick={example.onOpen} disabled={example.disabled}>
              <span className="st-ico"><FolderSearch size={20} aria-hidden="true" /></span>
              <span className="st-t"><b>Example folder</b><span className="m">Synthetic teaching example</span></span>
              <ChevronRight className="st-go" size={18} aria-hidden="true" />
            </button>}
            {saved.map(row => {
              const gone = moved.has(row.workspaceId);
              return <button key={row.workspaceId} type="button" className="st-row" disabled={workspaces.busy} onClick={() => choose(row.workspaceId)}>
                <span className={`st-ico${gone ? ' warn' : ''}`}>{gone ? <HardDrive size={20} aria-hidden="true" /> : <FolderOpen size={20} aria-hidden="true" />}</span>
                <span className="st-t">
                  <b>{row.root.name}</b>
                  {gone ? <span className="m warn">Disk not connected. Connect it or choose where it moved.</span> : <span className="m">{folderLine(row.root)}</span>}
                </span>
                <ChevronRight className="st-go" size={18} aria-hidden="true" />
              </button>;
            })}
          </section>}
        </div>
        {example && (example.isOpen
          ? <button type="button" className="st-ex" onClick={example.onRemove} disabled={example.disabled}><span>Remove example</span></button>
          : <button type="button" className="st-ex" onClick={example.onOpen} disabled={example.disabled}><FolderSearch size={16} aria-hidden="true" /><span>Try it with an example folder</span></button>)}
        {earlier && earlier.length > 0 && <p className="st-earlier" role="group" aria-label="Earlier pages (temporary)"><span>Earlier pages (temporary):</span>{earlier.map(link => <button key={link.id} type="button" onClick={link.run}>{link.label}</button>)}</p>}
      </div>
    </div>
  </AppWindow>;
}
