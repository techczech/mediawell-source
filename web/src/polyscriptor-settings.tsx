import { useEffect, useState } from 'react';
import { vaultRefusal } from './vault-api';

type Model = {
  id: string; version: string; name: string; engine: string; ready: boolean;
  material: string[]; scripts: string[];
};
type Draft = { label: string; origin: string; local: false; key?: string };
type Probe = Omit<Draft, 'key'> & { has_key: boolean; models: Model[] };
type Connection = Probe & { id: string };
type Connections = { connections: Connection[]; issue?: string };
type Refusal = { where: string; text: string };

export type PolyscriptorBridge = {
  (action: 'list'): Promise<Connections>;
  (action: 'check', input: Draft): Promise<Probe>;
  (action: 'save', input: Draft): Promise<Connection>;
  (action: 'refresh', input: { id: string }): Promise<Connection>;
  (action: 'remove', input: { id: string }): Promise<Connections>;
};

const DEFAULT: Draft = { label: '', origin: 'http://127.0.0.1:8766', local: false };
const NO_READY_MODELS = 'Connected, but no model is ready. Prepare a model that reads full pages on the server, then check again.';

function Inventory({ models, inline = false }: { models: Model[]; inline?: boolean }) {
  if (!models.length) return null;
  return <ul className={`mw-engine-inventory${inline ? ' inline' : ''}`}>{models.map(model => <li key={JSON.stringify([model.engine, model.id, model.version])}>
    <b>{model.name}</b>
    <small>{inline && ' · '}{[model.engine, model.version, 'reads full pages', ...model.material, ...model.scripts,
      model.ready ? 'Ready' : 'Prepare this model on the server, then check again.'].join(' · ')}</small>
  </li>)}</ul>;
}

export function PolyscriptorSettings({ api, startAdding }: { api: PolyscriptorBridge; startAdding: boolean }) {
  const [rows, setRows] = useState<Connection[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(startAdding ? DEFAULT : null);
  const [probe, setProbe] = useState<Probe | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Refusal | null>(null);
  const [catalogueIssue, setCatalogueIssue] = useState('');
  useEffect(() => {
    let open = true;
    void api('list').then(value => {
      if (open) {
        setRows(value.connections);
        setCatalogueIssue(value.issue ?? '');
      }
    }, reason => {
      if (open) setError({ where: 'section', text: vaultRefusal(reason, 'Engine servers could not be listed. Reopen Settings and try again.') });
    });
    return () => { open = false; };
  }, [api]);

  const clearFormError = () => setError(current => current?.where === 'form' ? null : current);

  const edit = (field: Partial<Draft>) => {
    setDraft(current => current && { ...current, ...field });
    setProbe(null);
    clearFormError();
  };

  const act = async (where: string, operation: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await operation(); }
    catch (reason) {
      setError({ where, text: vaultRefusal(reason, 'The Polyscriptor connection could not be changed. Check the server and try again.') });
    } finally { setBusy(false); }
  };

  const refusal = (where: string) => error?.where === where && <p className="mw-model-note" role="alert">{error.text}</p>;
  const ready = probe?.models.filter(model => model.ready).length ?? 0;

  return <section className="mw-model-purpose" data-purpose="engine-servers">
    <h3>Engine servers</h3>
    <p>Use a text recognition server you run yourself. MultiWell supports Polyscriptor.</p>
    {catalogueIssue && <p className="mw-model-note" role="alert">{catalogueIssue}</p>}
    {refusal('section')}
    {draft && !catalogueIssue && <div className="mw-recognition-add">
      <h4>Add a Polyscriptor server</h4>
      <div className="mw-recognition-add-body">
        <p className="mw-model-note mw-model-note-green">MultiWell asks you before every page it sends to this server, wherever the server runs, including at an address on this Mac. A vault set to Local only cannot use it.</p>
        <label>Connection name<input value={draft.label} placeholder="For example: Polyscriptor on my desk" maxLength={80} disabled={busy} onChange={event => edit({ label: event.target.value })} /></label>
        <label>Server address<input value={draft.origin} maxLength={64} disabled={busy} onChange={event => edit({ origin: event.target.value })} aria-describedby="mw-engine-address-help" />
          <small id="mw-engine-address-help">Polyscriptor's address and port, starting with http:// or https://. MultiWell itself uses port 8765.</small>
        </label>
        <label>API key (optional)<input type="password" autoComplete="off" value={draft.key ?? ''} maxLength={1024} disabled={busy}
          onChange={event => edit({ key: event.target.value || undefined })} aria-describedby="mw-engine-key-help" />
          <small id="mw-engine-key-help">Kept in the macOS Keychain. A key needs an https:// address unless the server is on this Mac.</small>
        </label>
        <p className="mw-recognition-help">Prepare models on the server first. Checking the connection sends no pictures.</p>
        {probe && <>
          <p role="status" className={ready ? 'mw-model-note mw-model-note-green' : 'mw-model-note'}>{ready === 1
            ? 'Connected. 1 model is ready on this server.'
            : ready > 1 ? `Connected. ${ready} models are ready on this server.` : NO_READY_MODELS}</p>
          <Inventory models={probe.models} />
        </>}
        <div className="mw-recognition-actions">
          <button className={ready ? 'mw-model-button-plain' : ''} disabled={busy || rows === null || !draft.label.trim() || !draft.origin.trim()} onClick={() => void act('form', async () => {
            setProbe(null);
            setProbe(await api('check', draft));
          })}>{ready ? 'Check again' : 'Check connection'}</button>
          <button className={ready ? '' : 'mw-model-button-plain'} disabled={busy || !ready} onClick={() => void act('form', async () => {
            const saved = await api('save', draft);
            setRows(current => [...(current ?? []), saved]);
            setDraft(null);
            setProbe(null);
          })}>Save connection</button>
          <button className="mw-model-button-plain" disabled={busy} onClick={() => { setDraft(null); setProbe(null); clearFormError(); }}>Cancel</button>
        </div>
        {refusal('form')}
      </div>
    </div>}
    {rows?.map(row => <article key={row.id} className="mw-model-setting mw-engine-setting">
      <div>
        <b>{row.label}</b>
        <small>Polyscriptor · {row.origin} · asks before every page{row.has_key ? ' · key saved in the macOS Keychain' : ''}</small>
        {removing === row.id
          ? <small>Remove this connection? Tasks that use it will ask for another model.</small>
          : row.models.length ? <Inventory models={row.models} inline /> : <small>{NO_READY_MODELS}</small>}
      </div>
      <div className="mw-recognition-actions">
        {removing === row.id ? <>
          <button className="mw-model-button-plain mw-model-button-remove" disabled={busy} onClick={() => void act(row.id, async () => {
            setRows((await api('remove', { id: row.id })).connections);
            setRemoving(null);
          })}>Remove connection</button>
          <button className="mw-model-button-plain" disabled={busy} onClick={() => setRemoving(null)}>Keep connection</button>
        </> : <>
          <button className="mw-model-button-plain" disabled={busy} onClick={() => void act(row.id, async () => {
            const checked = await api('refresh', { id: row.id });
            setRows(current => current?.map(saved => saved.id === row.id ? checked : saved) ?? null);
          })}>Check connection</button>
          <button className="mw-model-button-plain" disabled={busy} onClick={() => setRemoving(row.id)}>Remove…</button>
        </>}
      </div>
      {refusal(row.id)}
    </article>)}
    {!draft && rows && !catalogueIssue && <div className="mw-recognition-actions mw-engine-add-action">
      <button className="mw-model-button-plain" disabled={busy} onClick={() => setDraft(DEFAULT)}>Add engine server…</button>
    </div>}
  </section>;
}
