// The window every screen shares (contracts `shell`): a back control, where you are, the Find box,
// the command palette hint, the Settings gear, and below them the keyboard shortcuts hint. A screen
// supplies only what is its own: the location text, any controls beside it, and its body.
import type { ReactNode, Ref } from 'react';
import { ChevronLeft, Search, Settings2, SquareTerminal, X } from 'lucide-react';
import './app-window.css';

export type WindowFind = { value: string; onChange: (value: string) => void; label: string; placeholder: string; inputRef?: Ref<HTMLInputElement>; disabled?: boolean;
  /** Enter in the box. Without it, the box only filters as it is typed. */
  onSubmit?: () => void };

export function AppWindow({ back, location, tools, find, bindings, onPalette, onCheat, onSettings, status, children }: {
  /** Where Back goes, named in words; null on a screen with nowhere to go back to. */
  back?: { label: string; onBack: () => void } | null;
  location: ReactNode;
  /** Controls that belong to the screen, placed beside the location. */
  tools?: ReactNode;
  find?: WindowFind | null;
  bindings: { palette?: string; cheat?: string };
  onPalette: () => void;
  onCheat: () => void;
  onSettings: () => void;
  /** The screen's own line at the bottom left. */
  status?: ReactNode;
  children: ReactNode;
}) {
  return <div className="aw">
    <header className="aw-bar">
      {back && <button type="button" className="aw-back" onClick={back.onBack}><ChevronLeft size={16} aria-hidden="true" /><span>{back.label}</span></button>}
      <div className="aw-loc">{location}</div>
      {tools}
      <span className="aw-sp" />
      {find && <label className={`aw-find${find.disabled ? ' disabled' : ''}`}>
        <Search size={15} aria-hidden="true" />
        <input ref={find.inputRef} type="text" aria-label={find.label} placeholder={find.placeholder} value={find.value} disabled={find.disabled} maxLength={200} onChange={event => find.onChange(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && find.onSubmit) { event.preventDefault(); find.onSubmit(); } }} />
        {find.value && <button type="button" className="aw-clear" aria-label="Clear Find" onClick={() => find.onChange('')}><X size={11} aria-hidden="true" /></button>}
      </label>}
      <button type="button" className="aw-pal" aria-label="Command palette" onClick={onPalette}><SquareTerminal size={16} aria-hidden="true" /><kbd>{bindings.palette || 'Unassigned'}</kbd></button>
      <button type="button" className="aw-gear" aria-label="Settings" onClick={onSettings}><Settings2 size={17} aria-hidden="true" /></button>
    </header>
    <div className="aw-main">{children}</div>
    <footer className="aw-status">
      <div className="aw-status-l">{status}</div>
      <button type="button" className="aw-cheat" onClick={onCheat}><kbd>{bindings.cheat || 'Unassigned'}</kbd> Keyboard shortcuts</button>
    </footer>
  </div>;
}
