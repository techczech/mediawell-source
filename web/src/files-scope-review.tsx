// Choose files — keep them in place (contract `scope`, states selected, changed and confirmed; C1, C3, C6). A view of
// the Files place: the captured names, each checkable, with a live count; what confirming does, before the button;
// and the technical identifiers in a collapsed Details. Confirming hands the ticked originals on and starts nothing:
// a vault task opens its task view with a selection scope, and the catalogue route opens its existing panels, whose
// gates are their own. A captured original that changed (its revision or availability in the current browse state)
// asks for Refresh before it can be confirmed. Renderer only: no new call, no write.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { AppWindow } from './app-window';
import type { BrowseController } from './mediawell-browse-controller';
import type { CollectionItem } from './mediawell-browse-state';
import type { FolderShell } from './folder-screen';
import type { VaultSession } from './vault-session';
import { PlaceSwitch, Switcher } from './vault-frame';
import { plural, vaultPath } from './vault-api';
import './vault-screens.css';
import './models-screens.css';
import './process-triage.css';
import './files-scope-review.css';

type Folders = { folders: { folderId: string; location?: { locationId: string } | null }[] };

/** What a scope review was asked for. `task`: a vault task, whose results go to the record as proposals. `catalogue`:
 * the existing catalogue route (transcription and image indexing), whose results stay in MultiWell's library.
 * `paths` are the vault paths of a saved selection scope, for Change scope; `items` are captured originals. */
export type ScopeAsk = { purpose: 'task' | 'catalogue'; items: CollectionItem[]; paths?: string[]; from: 'files' | 'process';
  /** A retry of failed items of one run (ticket 05): confirming runs the task again on the ticked paths only. */
  retry?: { taskId: string; runId: string | null } };

/** One row of the review: a captured original, or a named path that is not listed now, with its reason. */
export type ScopeEntry = { key: string; name: string; path: string | null; item: CollectionItem | null; reason: string | null };

const nameOf = (path: string) => path.split('/').pop() || path;
const AVAILABILITY_WORDS: Record<CollectionItem['availability'], string | null> = {
  available: null, changed: 'Changed since it was listed.', missing: 'Not found in its folder.', unreadable: 'Cannot be read.', offline: 'Its folder is disconnected.',
};

/** The rows of a review. A path of a saved scope that no folder lists now stays, with its reason: the engine includes
 * it and it fails on its own, so a person can untick it here. An item outside the vault's folders has no path. */
export function scopeEntries(ask: ScopeAsk, view: Folders, find: (path: string) => CollectionItem | null): ScopeEntry[] {
  if (ask.paths) return ask.paths.map(path => {
    const item = find(path);
    return { key: path, name: item?.name ?? nameOf(path), path, item, reason: item ? AVAILABILITY_WORDS[item.availability] : 'Not listed in a connected folder of this vault now. If kept, it fails on its own with its reason.' };
  });
  return ask.items.map(item => {
    const path = vaultPath(view, item);
    return { key: item.id, name: item.name, path, item: { ...item }, reason: ask.purpose === 'task' && !path ? 'Not in a folder of this vault, so a task cannot use it.' : AVAILABILITY_WORDS[item.availability] };
  });
}

/** The current state of a captured original, from the browse state: null when its folder no longer lists it. A folder
 * that stopped answering makes its items offline, as the Files inspector says. */
export function currentOf(browse: Pick<BrowseController, 'state'>, item: CollectionItem): CollectionItem | null {
  const held = item.locationId ? browse.state.collections[item.locationId] : undefined;
  const found = held?.items.find(entry => entry.id === item.id);
  if (!held || !found) return null;
  return held.root === 'unavailable' && found.availability === 'available' ? { ...found, availability: 'offline' } : found;
}

/** The keys of the captured originals whose revision or availability differs from the current browse state. */
export function changedEntries(entries: ScopeEntry[], current: (item: CollectionItem) => CollectionItem | null): string[] {
  return entries.filter(entry => {
    if (!entry.item) return false;
    const now = current(entry.item);
    return !now || now.revision !== entry.item.revision || now.availability !== entry.item.availability;
  }).map(entry => entry.key);
}

/** The review taken again from the current browse state. */
export function refreshed(entries: ScopeEntry[], current: (item: CollectionItem) => CollectionItem | null): ScopeEntry[] {
  return entries.map(entry => {
    if (!entry.item) return entry;
    const now = current(entry.item);
    return now ? { ...entry, item: { ...now }, name: now.name, reason: AVAILABILITY_WORDS[now.availability] ?? (entry.path ? null : entry.reason) }
      : { ...entry, item: null, reason: 'No longer listed in its folder. If kept, it fails on its own with its reason.' };
  });
}

/** What confirming does, said before the button (C3). */
export function consequenceWords(purpose: ScopeAsk['purpose'], n: number, record: string): string {
  const where = purpose === 'task' ? `Results go to ${record} as proposals for review.`
    : `Results stay in MultiWell's own library, not in ${record}; originals not yet in it are added by reference only after you confirm that separately.`;
  return `Uses ${n === 1 ? 'this original' : `these ${n} originals`} where ${n === 1 ? 'it is' : 'they are'}. Nothing is copied, renamed or changed. ${where} Confirming starts no model.`;
}

/** What confirming a retry does: only the ticked items run again. */
export function retryWords(n: number): string {
  return `Retries only ${n === 1 ? 'this one' : `these ${n}`}; other results are kept. ${n === 1 ? 'The original stays' : 'The originals stay'} where ${n === 1 ? 'it is' : 'they are'}; nothing is copied, renamed or changed. Confirming starts the retry. If the task's model is outside this Mac, you are asked before anything is sent.`;
}

/** The Choose files view. `onConfirm` receives the ticked rows: their vault paths for a task, their items for the catalogue. */
export function ScopeReview({ session, browse, shell, ask, status, onConfirm, onCancel, onFiles, onProcess, onExplore, onVaults, onNew, onSwitch }: {
  session: VaultSession; browse: BrowseController; shell: FolderShell; ask: ScopeAsk; status?: ReactNode;
  onVaults: () => void; onNew: () => void; onSwitch: (id: string) => void;
  onConfirm: (chosen: { paths: string[]; items: CollectionItem[] }) => void; onCancel: () => void;
  onFiles: () => void; onProcess: () => void; onExplore?: () => void;
}) {
  const vault = session.current!.view;
  const find = (path: string) => {
    for (const folder of vault.folders) {
      const held = folder.location ? browse.state.collections[folder.location.locationId] : undefined;
      const found = held?.items.find(item => vaultPath(vault, item) === path);
      if (found) return found;
    }
    return null;
  };
  // Captured as the browse state says it now, so a folder that had already stopped answering is not a change.
  const [entries, setEntries] = useState<ScopeEntry[]>(() => scopeEntries({ ...ask, items: ask.items.map(item => currentOf(browse, item) ?? item) }, vault, find));
  const [ticked, setTicked] = useState<Set<string>>(() => new Set(entries.map(entry => entry.key)));
  const [note, setNote] = useState('');
  // A fresh answer about the folders' access when the review opens: a change since the selection was made shows here.
  useEffect(() => { browse.recheck(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const current = (item: CollectionItem) => currentOf(browse, item);
  const changed = useMemo(() => changedEntries(entries, current), [entries, browse.state.collections]); // eslint-disable-line react-hooks/exhaustive-deps
  const usable = (entry: ScopeEntry) => ask.purpose === 'task' ? !!entry.path : !!entry.item;
  const chosen = entries.filter(entry => ticked.has(entry.key) && usable(entry));
  const n = chosen.length;
  const toggle = (key: string) => { setNote(''); setTicked(was => { const next = new Set(was); if (next.has(key)) next.delete(key); else next.add(key); return next; }); };
  const refresh = () => { browse.recheck(); setEntries(was => refreshed(was, current)); setNote('Selection refreshed from the folders. Check the names before confirming.'); };
  const confirm = () => onConfirm({ paths: chosen.map(entry => entry.path!).filter(Boolean), items: chosen.map(entry => entry.item!).filter(Boolean) });
  const changedNames = entries.filter(entry => changed.includes(entry.key)).map(entry => entry.name);

  return <AppWindow back={{ label: 'Back', onBack: onCancel }}
    location={<><h1 ref={shell.heading} tabIndex={-1} className="fo-name vf-h1"><Switcher name={vault.name} session={session} onVaults={onVaults} onNew={onNew} onSwitch={onSwitch} /></h1></>}
    find={null} bindings={shell.bindings} onPalette={shell.onPalette} onCheat={shell.onCheat} onSettings={shell.onSettings} status={status}>
    <div className="pt-stage sr" data-scope>
      <div className="mx-fbar"><PlaceSwitch place="files" onFiles={onFiles} onModels={onProcess} onExplore={onExplore} /><span className="mx-sp" />{vault.localOnly && <span className="sr-local">Local only</span>}</div>
      <div className="pt-body">
        <div className="sr-head"><small>{vault.name} / Choose files</small><h2>Choose files — keep them in place</h2></div>
        <div className="pt-work">
          <section className="pt-list sr-list" aria-label="Originals to use" data-part="3">
            <h3>{ask.retry ? 'Retry' : 'Use'} these {plural(entries.length, 'original')}</h3>
            <ul>{entries.map(entry => <li key={entry.key} data-scope-item={entry.key} className={changed.includes(entry.key) ? 'changed' : undefined}>
              <label><input type="checkbox" checked={ticked.has(entry.key) && usable(entry)} disabled={!usable(entry)} onChange={() => toggle(entry.key)} /> <span className="mw-name" title={entry.name}>{entry.name}</span></label>
              {(changed.includes(entry.key) || entry.reason) && <small>{changed.includes(entry.key) ? 'Changed since it was chosen. Refresh to use it as it is now.' : entry.reason}</small>}
            </li>)}</ul>
            <p className="sr-count" data-scope-count role="status">{plural(n, 'original')} selected</p>
          </section>
          <section className="pt-next sr-what" aria-label="What happens" data-part="4">
            <h3>Keep files where they are</h3>
            <p data-consequence>{n ? ask.retry ? retryWords(n) : consequenceWords(ask.purpose, n, vault.record.name) : entries.length ? 'Tick at least one original to continue. Nothing has run.' : 'There are no originals to choose here. Nothing has run.'}</p>
            {changed.length > 0 && <div className="pt-notice warn" role="status" data-state="changed">
              <p>{changed.length === 1 ? `One original changed: ${changedNames[0]}.` : `${changed.length} originals changed: ${changedNames.join(', ')}.`} Refresh the selection and check it again before confirming.</p>
              <button type="button" className="vs-btn" onClick={refresh}>Refresh selection</button>
            </div>}
            {note && !changed.length && <div className="pt-notice" role="status">{note}</div>}
            <div className="pt-actions">
              <button type="button" className="vs-btn pri" data-scope-confirm disabled={!n || changed.length > 0} onClick={confirm}>{ask.retry ? 'Retry selected originals' : 'Use selected originals'}</button>
              <button type="button" className="vs-btn" onClick={onCancel}>Cancel</button>
            </div>
            <details className="sr-details"><summary>Details</summary>
              <p>Confirmation binds to these originals as they are now. If one changes, refresh this selection. These identifiers are not needed to choose what happens.</p>
              <ul>{entries.map(entry => <li key={entry.key}><code>{entry.path ?? 'no vault path'}</code>{entry.item?.revision ? <> · revision <code>{entry.item.revision}</code></> : null}</li>)}</ul>
            </details>
          </section>
        </div>
      </div>
    </div>
  </AppWindow>;
}
