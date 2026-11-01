// New vault (contracts: newvault, with the record-folder step of the record screens). A name, the folders,
// and where the record is kept. Nothing is copied or read here: folders are chosen through the native dialog,
// the record folder is suggested by main beside the first folder's disk and outside it, and Create vault
// makes the vault and the empty record folder. The starter-tasks step (ticket 34) joins below the record folder.
import { useEffect, useRef, useState } from 'react';
import { Folder, HardDrive, Plus, X } from 'lucide-react';
import { AppWindow } from './app-window';
import type { HomeShell } from './vaults-screen';
import { vaultBridge, vaultRefusal, type Pick, type VaultView } from './vault-api';
import './vault-screens.css';

type RecordChoice = { kind: 'suggested' | 'chosen'; pick: Pick };

/** A path in display form ("~/…") lies inside another when it is that path or continues it past a slash. */
const inside = (child: string, parent: string) => child === parent || child.startsWith(`${parent}/`);

export type NewVaultProblem = 'name' | 'folder' | 'taken' | 'record' | 'inside' | null;

/** What stops Create vault, and the line that says so: the name, the folders, the record, in that order of need. */
export function newVaultHint(input: { name: string; folders: number; taken: boolean; record: boolean; inside: boolean }): { problem: NewVaultProblem; hint: string } {
  const named = !!input.name.trim();
  if (input.taken) return { problem: 'taken', hint: 'Choose another name to continue.' };
  if (input.inside) return { problem: 'inside', hint: 'Choose another record folder to continue.' };
  if (!named && !input.folders) return { problem: 'name', hint: 'Give it a name and add a folder.' };
  if (!named) return { problem: 'name', hint: 'Give it a name.' };
  if (!input.folders) return { problem: 'folder', hint: 'Add a folder.' };
  if (!input.record) return { problem: 'record', hint: 'Choose a record folder.' };
  return { problem: null, hint: '' };
}

export function NewVaultScreen({ shell, existing, onBack, onCreated }: {
  shell: HomeShell;
  /** The names already used, so a repeated name is refused before it is sent. */
  existing: VaultView[];
  onBack: () => void;
  onCreated: (vault: VaultView) => void;
}) {
  const bridge = vaultBridge();
  const [name, setName] = useState('');
  const [folders, setFolders] = useState<Pick[]>([]);
  const [record, setRecord] = useState<RecordChoice | null>(null);
  const [exists, setExists] = useState<Pick | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const chosen = useRef(false);
  chosen.current = record?.kind === 'chosen';

  const taken = existing.find(vault => vault.name.toLowerCase() === name.trim().toLowerCase())?.name ?? null;
  const first = folders[0];
  const strictlyInside = !!record && folders.some(folder => inside(record.pick.displayPath, folder.displayPath));
  const elsewhere = !!record && !!first && record.pick.disk !== first.disk;
  const { problem, hint } = newVaultHint({ name, folders: folders.length, taken: !!taken, record: !!record, inside: strictlyInside });

  // The suggestion follows the name and the folders until the person chooses a record folder themselves.
  // Asking again invalidates the last suggestion, so only the newest answer is kept.
  const ask = useRef(0);
  useEffect(() => {
    if (!bridge || chosen.current) return;
    if (!folders.length) { setRecord(null); setExists(null); return; }
    const turn = ++ask.current;
    const timer = setTimeout(async () => {
      try {
        const answer = await bridge.suggestRecordFolder(name, folders.map(folder => folder.pick));
        if (turn !== ask.current || chosen.current) return;
        setRecord(answer.suggestion ? { kind: 'suggested', pick: answer.suggestion } : null);
        setExists(answer.existing ? { ...answer.existing, pick: '' } : null);
        setError('');
      } catch (failure) {
        if (turn !== ask.current) return;
        setRecord(null); setExists(null);
        setError(vaultRefusal(failure, 'MultiWell could not suggest a record folder. Choose one with Change….'));
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [bridge, name, folders]);

  const add = async () => {
    if (!bridge || busy) return;
    setBusy(true); setError('');
    try {
      const result = await bridge.chooseFolders();
      if (result.chosen) setFolders(held => [...held, ...result.picks.filter(pick => !held.some(other => other.pick === pick.pick))]);
    } catch (failure) { setError(vaultRefusal(failure, 'MultiWell could not add that folder.')); }
    finally { setBusy(false); }
  };
  const change = async () => {
    if (!bridge || busy) return;
    setBusy(true); setError('');
    try {
      const result = await bridge.chooseRecordFolder();
      if (result.chosen) { ask.current++; setRecord({ kind: 'chosen', pick: result }); setExists(null); }
    } catch (failure) { setError(vaultRefusal(failure, 'MultiWell could not use that folder.')); }
    finally { setBusy(false); }
  };
  const create = async () => {
    if (!bridge || busy || problem || !record) return;
    setBusy(true); setError('');
    try { onCreated(await bridge.create(name.trim(), folders.map(folder => folder.pick), record.pick.pick)); }
    catch (failure) { setError(vaultRefusal(failure, 'MultiWell could not make the vault.')); setBusy(false); }
  };

  return <AppWindow
    back={{ label: 'Your vaults', onBack }}
    location={<h1 ref={shell.heading} tabIndex={-1} className="vs-name">New vault</h1>}
    bindings={shell.bindings}
    onPalette={shell.onPalette}
    onCheat={shell.onCheat}
    onSettings={shell.onSettings}
    status={busy ? <span role="status">Working…</span> : null}>
    <div className="vs-stage nv-stage">
      <form className="nv-card" onSubmit={event => { event.preventDefault(); void create(); }}>
        <h2 className="nv-h">New vault</h2>
        <div className="nv-body">
          <label className="nv-f"><span className="nv-l">Name</span>
            <input className={`nv-in${taken ? ' bad' : ''}`} type="text" aria-label="Name" placeholder="For example, Carer study" value={name} maxLength={120} autoFocus onChange={event => setName(event.target.value)} />
            {taken && <span className="nv-err" role="alert">You already have a vault called {taken}. Choose another name.</span>}
          </label>
          <div className="nv-f"><span className="nv-l" id="nv-folders">Folders</span>
            <div className="nv-folders" role="group" aria-labelledby="nv-folders">
              {!folders.length && <div className="nv-empty">No folders yet. Add one or more.</div>}
              {folders.map(folder => <div key={folder.pick} className="nv-row">
                <span className="vs-ico"><Folder size={18} aria-hidden="true" /></span>
                <span className="vs-t"><b>{folder.name}</b><span className="m path">{folder.displayPath}</span></span>
                <button type="button" className="vs-icobtn" aria-label={`Remove ${folder.name} from the list`} onClick={() => setFolders(held => held.filter(other => other.pick !== folder.pick))}><X size={14} aria-hidden="true" /></button>
              </div>)}
              <button type="button" className="vs-btn" onClick={() => void add()} disabled={!bridge || busy}><Plus size={14} aria-hidden="true" /><span>Add a folder…</span></button>
            </div>
          </div>
          <div className="nv-f"><span className="nv-l" id="nv-record">Record folder</span>
            <div role="group" aria-labelledby="nv-record">
              {!folders.length ? <div className="nv-empty">Add a folder first. The record folder is suggested from it.</div> : <>
                <div className={`nv-rec${strictlyInside ? ' bad' : ''}`}>
                  <span className="path">{record ? record.pick.displayPath : exists ? 'No place chosen' : 'Looking for a place…'}</span>
                  <button type="button" className="vs-btn sm" onClick={() => void change()} disabled={busy}><span>Change…</span></button>
                </div>
                {record && <span className="nv-sub">{record.kind === 'suggested' ? 'Suggested: on the same disk as your first folder, outside it.' : 'Chosen by you.'}</span>}
                {!record && exists && <span className="nv-sub">Something called {exists.name} is already at {exists.displayPath}. Use Change… to choose it, or another place.</span>}
              </>}
              {strictlyInside && <div className="vs-note bad" role="alert"><span>The record folder cannot be inside one of your folders. Choose another place.</span></div>}
              {!strictlyInside && elsewhere && <div className="vs-note warn" role="status"><HardDrive size={15} aria-hidden="true" /><span>This is not the disk your folders are on. If it is not connected, the record is not available.</span></div>}
              {folders.length > 0 && <p className="vs-line nv-line"><span>The record is where MultiWell keeps what it and you know about each item: tags, transcripts and notes, as plain files you can read without MultiWell. It sits outside your folders, so they stay as they are. Choose another place if you prefer.</span></p>}
            </div>
          </div>
        </div>
        {error && <div className="vs-note bad" role="alert"><span>{error}</span></div>}
        <p className="vs-line nv-line"><span>Your files stay where they are. Nothing is copied, changed or uploaded. You can add more folders later.</span></p>
        <div className="nv-acts">
          <button type="button" className="vs-btn" onClick={onBack}>Cancel</button>
          <span className="vs-sp" />
          {problem && <span className="nv-hint" role="status">{hint}</span>}
          <button type="submit" className="vs-btn pri" disabled={!!problem || busy || !bridge}><span>Create vault</span></button>
        </div>
      </form>
    </div>
  </AppWindow>;
}
