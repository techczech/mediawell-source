// Your vaults (contracts: home): where the app opens. One card for each vault, the one used most recently
// first, and New vault…. Counts and searchable shares are not kept with a vault, so a card shows only what the
// store holds: its folders, when it was used and whether a disk is away. The example and the earlier pages are
// temporary and sit under the cards, so nothing that could be reached before is lost.
import type { ReactNode, RefObject } from 'react';
import { ChevronRight, FolderSearch, HardDrive, Layers, Plus, X } from 'lucide-react';
import { AppWindow } from './app-window';
import type { EarlierLink } from './folder-screen';
import type { VaultSession } from './vault-session';
import { foldersLine, usedWords, vaultAwayLine } from './vault-api';
import './vault-screens.css';

export type HomeShell = {
  bindings: { palette?: string; cheat?: string };
  onPalette: () => void;
  onCheat: () => void;
  onSettings: () => void;
  heading: RefObject<HTMLHeadingElement | null>;
};

/** An example the build offers: opened from a link, shown as a card while it is open, removed from its own link. */
export type ExampleOffer = { kind: string; name: string; short: string; onOpen: () => void; disabled: boolean; isOpen: boolean; onRemove: () => void };

export function VaultsScreen({ session, shell, banners, examples, earlier, onNew, onOpen }: {
  session: VaultSession;
  shell: HomeShell;
  banners?: ReactNode;
  /** The examples the build offers: none when it has none. */
  examples: ExampleOffer[];
  /** The earlier pages, temporary until ticket 16. */
  earlier?: EarlierLink[];
  onNew: () => void;
  onOpen: (id: string) => void;
}) {
  const { vaults, available, opening } = session;
  const first = !!vaults && vaults.length === 0 && !examples.some(example => example.isOpen);
  const listed = !!vaults && !first;
  const newButton = <button type="button" className="vs-btn pri" onClick={onNew} disabled={!available}><Plus size={15} aria-hidden="true" /><span>New vault…</span></button>;
  const many = examples.length > 1;
  const exampleLink = examples.map(example => example.isOpen
    ? <button key={example.kind} type="button" className="vs-link" onClick={example.onRemove} disabled={example.disabled}><span>{many ? `Remove example: ${example.short}` : 'Remove example'}</span></button>
    : <button key={example.kind} type="button" className="vs-link" onClick={example.onOpen} disabled={example.disabled}><FolderSearch size={16} aria-hidden="true" /><span>{many ? `Try the example vault: ${example.short}` : 'Try it with an example vault'}</span></button>);
  return <AppWindow
    location={<h1 ref={shell.heading} tabIndex={-1} className="vs-name">Your vaults</h1>}
    bindings={shell.bindings}
    onPalette={shell.onPalette}
    onCheat={shell.onCheat}
    onSettings={shell.onSettings}
    status={opening ? <span role="status">Opening the vault…</span> : null}>
    <div className="vs-stage">
      <div className="vs-col">
        {banners}
        {!available && <p className="vs-line" role="status"><span>Vaults need the MultiWell desktop app.</span></p>}
        {session.listError && <div className="mw-banner warning" role="alert"><span>{session.listError}</span><button type="button" onClick={() => void session.reload()}>Try again</button></div>}
        {session.error && <div className="mw-banner warning" role="alert"><span>{session.error}</span><button type="button" onClick={session.clearError}>Dismiss</button></div>}
        {session.notes.map(note => <div key={note.id} className="mw-banner" role="status"><span>{note.text}</span><button type="button" aria-label="Dismiss note" onClick={() => session.dismiss(note.id)}><X size={12} aria-hidden="true" /></button></div>)}
        {first && available && <section className="vs-first" aria-label="Make your first vault">
          <span className="vs-big"><Layers size={34} aria-hidden="true" /></span>
          <h2>Make your first vault</h2>
          <p className="vs-line"><span>A vault is a project: some folders, plus what MultiWell finds in them. Your files stay where they are.</span></p>
          <span className="vs-lg">{newButton}</span>
          {exampleLink}
        </section>}
        {listed && <>
          <div className="vs-top">{newButton}</div>
          <section className="vs-cards" aria-label="Your vaults">
            {examples.filter(example => example.isOpen).map(example => <button key={example.kind} type="button" className="vs-card" disabled={example.disabled} onClick={example.onOpen}>
              <span className="vs-ico"><FolderSearch size={20} aria-hidden="true" /></span>
              <span className="vs-t"><b>Example vault</b><span className="m">{example.name}</span></span>
              <ChevronRight className="vs-go" size={18} aria-hidden="true" />
            </button>)}
            {vaults.map(vault => {
              const away = vaultAwayLine(vault);
              return <button key={vault.vaultId} type="button" className="vs-card" disabled={!!opening} onClick={() => onOpen(vault.vaultId)}>
                <span className={`vs-ico${away ? ' warn' : ''}`}>{away ? <HardDrive size={20} aria-hidden="true" /> : <Layers size={20} aria-hidden="true" />}</span>
                <span className="vs-t">
                  <b className="mw-name" title={vault.name}>{vault.name}</b>
                  <span className="m">{foldersLine(vault)}</span>
                  {away && <span className="m warn">{away}</span>}
                </span>
                <span className="vs-used">{usedWords(vault.lastOpenedAt)}</span>
                <ChevronRight className="vs-go" size={18} aria-hidden="true" />
              </button>;
            })}
          </section>
        </>}
        {!(first && available) && exampleLink}
        {!vaults && !session.listError && available && <p className="vs-line" role="status"><span>Looking for your vaults…</span></p>}
        {earlier && earlier.length > 0 && <p className="vs-earlier" role="group" aria-label="Earlier pages (temporary)"><span>Earlier pages (temporary):</span>{earlier.map(link => <button key={link.id} type="button" onClick={link.run}>{link.label}</button>)}</p>}
      </div>
    </div>
  </AppWindow>;
}
