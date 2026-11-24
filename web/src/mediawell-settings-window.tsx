import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SettingsWindow } from '@app-patterns/settings-react';
import '@app-patterns/settings-react/settings.css';
import { windowSchema, registry, menus } from '../../shared/mediawell-shell.mjs';
import type { SettingsBridge, SettingsView, SectionRequest } from '@app-patterns/settings-electron/preload';
import type { ImportPreview } from '@app-patterns/settings';
import './mediawell-settings-window.css';
import { formatBytes } from './mediawell-setup-model';
import { plural, vaultRefusal } from './vault-api';
import { ModelsSettingsPage } from './models-settings-page';
type StorageSummary = { bytes: number; folders: { id: string; name: string; vault: string | null; itemCount?: number | null; diskBytes?: number | null; sizeUnavailable?: true; cleanupBlocked?: 'shared-file'; canRemove?: true }[] };
declare global {
  interface Window {
    bridleSettings: SettingsBridge;
    mediawellConnection: { test(): Promise<{ ok: boolean; detail: string }> };
    mediawellStorage: { summary(): Promise<StorageSummary>; remove(id: string): Promise<{ removed: boolean }> };
  }
}
function StoragePage() {
  const [summary, setSummary] = useState<StorageSummary | null>(null);
  const [failed, setFailed] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let open = true;
    void window.mediawellStorage.summary().then(
      answer => { if (open) setSummary(answer); },
      () => { if (open) setFailed(true); },
    );
    return () => { open = false; };
  }, []);
  async function remove(id: string) {
    setRemoving(true);
    setNotice('');
    try {
      const reply = await window.mediawellStorage.remove(id);
      if (reply.removed) {
        setNotice('The kept copy was removed.');
        try { setSummary(await window.mediawellStorage.summary()); }
        catch { setFailed(true); }
      }
    } catch (error) {
      setNotice(vaultRefusal(error, 'MultiWell could not remove this copy. Try again.'));
    } finally {
      setRemoving(false);
    }
  }
  return <section className="mediawell-connection" data-part="kept-storage">
    <h2>Copies kept in MultiWell</h2>
    <p role="status">{failed ? 'MultiWell could not read how much space kept copies use.'
      : summary ? `${plural(summary.folders.length, 'folder')}, ${formatBytes(summary.bytes)}, in MultiWell storage on this Mac.`
        : 'Checking the space kept copies use…'}</p>
    {notice && <p role="status">{notice}</p>}
    {summary?.folders.some(folder => folder.sizeUnavailable) && <p>The total excludes folders MultiWell could not measure.</p>}
    {!!summary?.folders.length && <details><summary>Show them</summary>
      <ul>{summary.folders.map(folder => <li key={folder.id}>
        {folder.name}{folder.vault && ` · ${folder.vault}`}
        {folder.itemCount !== undefined && ` · ${folder.itemCount === null ? 'Item count unavailable' : plural(folder.itemCount, 'item')}`}
        {typeof folder.diskBytes === 'number' && ` · ${formatBytes(folder.diskBytes)}`}
        {(folder.diskBytes === null || folder.sizeUnavailable) && ' · Size unavailable'}
        {folder.itemCount !== undefined && ' · Unregistered'}
        {folder.cleanupBlocked && ' · Contains a shared file. MultiWell left it in place.'}
        {folder.canRemove && <button type="button" disabled={removing} onClick={() => void remove(folder.id)}>Remove this copy</button>}
      </li>)}</ul>
    </details>}
  </section>;
}
function App() {
  const bridge = window.bridleSettings;
  const [view, setView] = useState<SettingsView | null>(null);
  const [request, setRequest] = useState<SectionRequest | undefined>();
  const [visit, setVisit] = useState(0);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');
  const [testing, setTesting] = useState(false);
  const [seen, setSeen] = useState(0);
  useEffect(() => {
    const offChanged = bridge.onChanged(setView);
    const offSection = bridge.onSection(next => { setImportSheet(null); setRequest(next); setVisit(n => n + 1); });
    void bridge.view().then(next => { setView(next); setRequest(next.request); }).catch(() => setError('Settings could not be opened. Close and reopen this window.'));
    return () => { offChanged(); offSection(); };
  }, []);
  useEffect(() => { if (request?.action === 'import') void Promise.resolve(bridge.importPick()).then(picked => {
    if (!picked) return;
    // The shared window owns the preview sheet; remount it with that sheet open.
    setImportSheet({ kind: picked.preview.refused ? 'refused' : 'import', ...picked });
    setVisit(n => n + 1);
  }).catch(() => setError('The settings file could not be read.')); }, [request]);
  const [importSheet, setImportSheet] = useState<{kind: 'import' | 'refused'; fileName: string; preview: ImportPreview} | null>(null);
  if (!view) return <p role="status">{error || 'Opening MultiWell Settings…'}</p>;
  const addEngine = request?.section === 'engine-server';
  const addRecognitionApi = request?.section === 'recognition-api';
  return <>{(view.problem || error) && <p role="alert">{view.problem || error}</p>}<SettingsWindow key={visit} schema={windowSchema} registry={registry} menus={menus} state={view.state} appInfo={view.appInfo}
    actions={bridge} slots={view.slots} changesSeenAt={seen} onChangesSeen={setSeen} agentCommandsForShortcuts
    initial={{ section: addEngine || addRecognitionApi ? 'models' : request?.section || 'general', ...(importSheet ? { sheet: importSheet } : {}) }}
    customPages={[{id:'models',label:'Models',icon:'cpu',render:()=> <ModelsSettingsPage addEngine={addEngine} addRecognitionApi={addRecognitionApi} /> }, { id: 'storage', label: 'Storage', icon: 'folder', render: () => <StoragePage /> }, { id: 'connection', label: 'Test the connection', icon: 'server', render: () => <section className="mediawell-connection"><h2>Test the connection</h2><p>Choose each task destination in Another computer, enter the worker or Ollama address and installed model, and add any required credential in Accounts and keys. This test sends metadata and authentication only. It checks the selected roles and pins the Ollama model identity. Read each role disclosure and allow transfers before processing. Ollama speech and compatible search embeddings are unsupported in this preview.</p><p>Settings only chooses where each task runs. To prepare the local packages for speech, search and answers, use Models, then Processing setup, in the menu bar; it opens beside the Library.</p><button disabled={testing} onClick={async () => { setTesting(true); try { const reply = await window.mediawellConnection.test(); setResult(reply.detail); } catch { setResult('The connection could not be tested. Reopen MultiWell and retry.'); } finally { setTesting(false); } }}>{testing ? 'Testing…' : 'Test connection'}</button><p role="status">{result}</p></section> }]} /></>;
}
createRoot(document.getElementById('root')!).render(<App/>);
