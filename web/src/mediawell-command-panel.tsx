import { useEffect, useRef, useState } from 'react';
import { dispatchKey, chordFromEvent } from '@app-patterns/commands';
import { registry, makeCommandContext } from '../../shared/mediawell-shell.mjs';
import type { Command } from './session-types';
import { Modal, type usePreferences } from './session-commands';

export function MediaWellCommandPanel({ panel, setPanel, commands, preferences, selected, disabled, query = '', busy = false, desktopState }: { panel: string | null; setPanel(v: string | null): void; commands: Command[]; preferences: ReturnType<typeof usePreferences>; selected: boolean; disabled?: Record<string, string>; query?: string; busy?: boolean; desktopState?: unknown }) {
  const bridge = window.archiveDesktop!;
  const [filter, setFilter] = useState('');
  const [highlight, setHighlight] = useState(0);
  const [rebind, setRebind] = useState<string | null>(null);
  const [error, setError] = useState('');
  const queued = useRef<(() => void) | null>(null);
  const active = useRef<() => void>(() => {});
  const bindings = registry.bindingsOf(preferences.prefs.bindings);
  const handlers = new Map(commands.map(c => [c.id === 'help' ? 'cheat' : c.id, c.run]));
  handlers.set('settings', () => { void bridge.openSettings!(); });
  handlers.set('export-settings', () => { void bridge.frameCommand!('export-settings'); });
  handlers.set('import-settings', () => { void bridge.frameCommand!('import-settings'); });
  handlers.set('find', () => setPanel('find'));
  handlers.set('rebind-command', () => { if (rows[highlight]) setRebind(rows[highlight].def.id); });
  const context = makeCommandContext({ selected, available: [...handlers.keys()].filter(id => registry.isCommandId(id)), query, busy, desktop: desktopState, extraDisabled: disabled });
  const owns = ['commands', 'help', 'context', 'find'].includes(panel || '');
  const rows = registry.paletteList(context, filter).filter(row => panel !== 'context' || commands.some(command => command.id === row.def.id && command.context));
  function run(id: string) {
    if (registry.paletteList(context).find(row => row.def.id === id)?.reason) return;
    const handler = handlers.get(id);
    if (!handler) return;
    if (id === 'rebind-command') { handler(); return; }
    if (owns) { queued.current = handler; setPanel(null); } else handler();
  }
  const runRef = useRef(run); runRef.current = run;
  const stateRef = useRef({ bindings, panel, rebind }); stateRef.current = { bindings, panel, rebind };
  useEffect(() => {
    const off = bridge.onCommand!(id => runRef.current(id));
    function keydown(event: KeyboardEvent) {
      const current = stateRef.current;
      if (current.rebind || event.defaultPrevented || event.isComposing) return;
      const target = event.target as HTMLElement;
      const id = dispatchKey(registry, event, current.bindings, { inField: !!target.closest('input,textarea,select,[contenteditable=true]'), onControl: !!target.closest('button,a'), overlay: ['commands', 'help', 'context', 'find'].includes(current.panel || '') });
      if (!id) return;
      event.preventDefault(); runRef.current(id);
    }
    window.addEventListener('keydown', keydown);
    return () => { off(); window.removeEventListener('keydown', keydown); };
  }, []);
  const contextKey = JSON.stringify(context);
  useEffect(() => { void bridge.commandContext!(context).catch(() => setError('The application menu could not be updated.')); }, [contextKey]);
  useEffect(() => { setFilter(''); setHighlight(0); setError(''); setRebind(null); }, [panel]);
  useEffect(() => { if (panel === 'settings') { setPanel(null); void bridge.openSettings!(); } }, [panel]);
  async function capture(event: React.KeyboardEvent) {
    event.preventDefault(); event.stopPropagation();
    if (event.key === 'Escape') { setRebind(null); return; }
    const chord = event.key === 'Backspace' ? '' : chordFromEvent(event);
    if (chord === null || !rebind) return;
    const check = registry.checkRebind(bindings, rebind, chord);
    if (!['ok', 'same'].includes(check.kind)) { setError(registry.rebindMessage(check, chord)); return; }
    const result = await bridge.rebindCommand!(rebind, chord);
    if (!result.ok) { setError(result.error || 'The shortcut could not be saved.'); return; }
    setRebind(null); setError('');
  }
  function closeComplete() { const run = queued.current; queued.current = null; if (run) { requestAnimationFrame(run); return true; } return false; }
  active.current = () => rows[highlight] && run(rows[highlight].def.id);
  return <Modal open={owns} onClose={() => setPanel(null)} afterClose={closeComplete} title={panel === 'help' ? 'Keyboard shortcuts' : panel === 'context' ? 'Source actions' : panel === 'find' ? 'Find in displayed text' : 'Commands'}>
    <label className="filter-input"><input autoFocus aria-label={panel === 'find' ? 'Find in displayed text' : 'Find a command'} value={filter} placeholder={panel === 'find' ? 'Text to find…' : 'Find a command…'} onChange={event => { setFilter(event.target.value); setHighlight(0); }} onKeyDown={event => {
      if (panel === 'find' && event.key === 'Enter') { event.preventDefault(); setPanel(null); requestAnimationFrame(() => (window as unknown as { find(text: string): boolean }).find(filter)); }
      else if (event.key === 'ArrowDown') { event.preventDefault(); setHighlight(value => Math.min(rows.length - 1, value + 1)); }
      else if (event.key === 'ArrowUp') { event.preventDefault(); setHighlight(value => Math.max(0, value - 1)); }
      else if (event.key === 'Enter') { event.preventDefault(); active.current(); }
    }}/></label>
    {panel !== 'find' && <div className="modal-body">{rows.map((row, index) => <div className="command-row" key={row.def.id} data-highlighted={highlight === index} onFocus={() => setHighlight(index)}>
      <button disabled={!!row.reason} title={row.reason || undefined} onClick={() => run(row.def.id)}>{row.def.label}</button>
      <button className="key-button" aria-label={'Rebind ' + row.def.label} onClick={() => { setRebind(row.def.id); setError(''); }}>{bindings[row.def.id] || 'Unassigned'}</button>
      {rebind === row.def.id && <input autoFocus readOnly aria-label={'New shortcut for ' + row.def.label} placeholder="Press shortcut; Backspace clears" onKeyDown={capture}/>}
    </div>)}</div>}
    {error && <p role="alert">{error}</p>}
  </Modal>;
}
