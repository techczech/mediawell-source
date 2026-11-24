import { useEffect, useState } from 'react';
import { vaultRefusal } from './vault-api';

type Model = {
  id: string; version: string; name: string; engine: string; ready: boolean;
  material: string[]; scripts: string[];
};
type Draft = { label: string; origin: string; local: boolean; key?: string };
type Probe = Omit<Draft, 'key'> & { has_key: boolean; models: Model[] };
type Connection = Probe & { id: string };
type Connections = { connections: Connection[]; issue?: string };

export type PolyscriptorBridge = {
  (action: 'list'): Promise<Connections>;
  (action: 'check', input: Draft): Promise<Probe>;
  (action: 'save', input: Draft): Promise<Connection>;
  (action: 'refresh', input: { id: string }): Promise<Connection>;
  (action: 'remove', input: { id: string }): Promise<Connections>;
};

type Form = Omit<Draft, 'local'> & { local: boolean | null };
const DEFAULT: Form = { label: 'Polyscriptor', origin: 'http://127.0.0.1:8766', local: null };

function Inventory({ models }: { models: Model[] }) {
  return models.length ? <ul>{models.map(model => <li key={JSON.stringify([model.engine, model.id, model.version])}>
    <b>{model.name}</b>
    <small>{[model.engine, model.version, 'Full pages', ...model.material, ...model.scripts].join(' · ')}</small>
    <small>{model.ready ? 'Ready when checked' : 'Prepare this model on the server, then check again.'}</small>
  </li>)}</ul> : <p>Prepare a supported local model that reads full pages, then check again.</p>;
}

export function PolyscriptorSettings({ api, startAdding }: { api: PolyscriptorBridge; startAdding: boolean }) {
  const [rows, setRows] = useState<Connection[] | null>(null);
  const [draft, setDraft] = useState<Form | null>(startAdding ? DEFAULT : null);
  const [probe, setProbe] = useState<Probe | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [catalogueIssue, setCatalogueIssue] = useState('');
  useEffect(() => {
    let open = true;
    void api('list').then(value => {
      if (open) {
        setRows(value.connections);
        setCatalogueIssue(value.issue ?? '');
      }
    },
      error => { if (open) setError(vaultRefusal(error, 'Engine servers could not be listed. Reopen Settings and try again.')); });
    return () => { open = false; };
  }, [api]);

  const edit = (field: Partial<Form>) => {
    if (draft) setDraft({ ...draft, ...field });
    setProbe(null);
    setError('');
  };

  const act = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await operation(); }
    catch (error) { setError(vaultRefusal(error, 'The Polyscriptor connection could not be changed. Check the server and try again.')); }
    finally { setBusy(false); }
  };

  return <section className="mw-model-purpose" data-purpose="engine-servers">
    <h3>Engine servers</h3>
    {catalogueIssue && <p role="alert">{catalogueIssue}</p>}
    {error && <p role="alert">{error}</p>}
    {rows?.map(row => <article key={row.id} className="mw-model-setting">
      <div>
        <b>{row.label}</b>
        <small>Polyscriptor · {row.origin} · {row.local ? 'This Mac' : 'Leaves this Mac'}{row.has_key ? ' · Key saved in macOS Keychain' : ''}</small>
        <Inventory models={row.models} />
      </div>
      <div>
        <button disabled={busy} onClick={() => void act(async () => {
          const checked = await api('refresh', { id: row.id });
          setRows(current => current?.map(saved => saved.id === row.id ? checked : saved) ?? null);
        })}>Check connection</button>
        {removing === row.id ? <>
          <button disabled={busy} onClick={() => void act(async () => {
            setRows((await api('remove', { id: row.id })).connections);
            setRemoving(null);
          })}>Remove connection</button>
          <button disabled={busy} onClick={() => setRemoving(null)}>Keep connection</button>
        </> : <button disabled={busy} onClick={() => setRemoving(row.id)}>Remove…</button>}
      </div>
    </article>)}
    {!draft && rows && !catalogueIssue && <button disabled={busy} onClick={() => { setDraft(DEFAULT); setError(''); }}>Add engine server…</button>}
    {draft && !catalogueIssue && <div className="mw-model-setting mw-recognition-add">
      <div>
        <b>Polyscriptor</b>
        <label>Connection name<input value={draft.label} maxLength={80} disabled={busy} onChange={event => edit({ label: event.target.value })} /></label>
        <label>Server address<input value={draft.origin} maxLength={64} disabled={busy} onChange={event => edit({ origin: event.target.value })} /></label>
        <label>API key (optional)<input type="password" autoComplete="off" value={draft.key ?? ''} maxLength={1024} disabled={busy}
          onChange={event => edit({ key: event.target.value || undefined })} /></label>
        <label>Where the engine runs<select value={draft.local === null ? '' : draft.local ? 'local' : 'remote'} disabled={busy}
          onChange={event => edit({ local: event.target.value === 'local' })}>
          <option value="" disabled>Choose where it runs</option>
          <option value="local">On this Mac</option>
          <option value="remote">On another machine</option>
        </select></label>
        <p>Choose another machine for a forwarded port or tunnel.</p>
        <p>Prepare models on the server first. Checking the connection sends no pictures.</p>
        {probe && <div role="status" aria-label="Polyscriptor models"><Inventory models={probe.models} /></div>}
      </div>
      <div>
        <button disabled={busy || rows === null || draft.local === null || !draft.label.trim() || !draft.origin.trim()} onClick={() => void act(async () => {
          setProbe(null);
          if (draft.local !== null) setProbe(await api('check', { ...draft, local: draft.local }));
        })}>Check connection</button>
        <button disabled={busy || !probe?.models.length} onClick={() => void act(async () => {
          if (draft.local === null) return;
          const saved = await api('save', { ...draft, local: draft.local });
          setRows(current => [...(current ?? []), saved]);
          setDraft(null);
          setProbe(null);
        })}>Save connection</button>
        <button disabled={busy} onClick={() => { setDraft(null); setProbe(null); setError(''); }}>Close</button>
      </div>
    </div>}
  </section>;
}
