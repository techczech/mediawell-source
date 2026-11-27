import { useEffect, useState } from 'react';
import { bytesWords } from './task-preparation';

type Model = { id: string; repo: string; name: string; revision: string; licence: string; licence_url: string; size_bytes: number };
type Saved = Model & { status: 'ready' | 'downloading' | 'absent' | 'error'; packages_ready: boolean; downloaded_bytes: number };
type Inventory = { suggestions: Pick<Model, 'repo' | 'revision' | 'name'>[]; models: Saved[] };
export type RecognitionModelsBridge = {
  (action: 'list'): Promise<Inventory>;
  (action: 'inspect', input: { repo: string; revision?: string }): Promise<Model>;
  (action: 'download', input: { repo: string; revision: string }): Promise<Inventory>;
  (action: 'cancel' | 'remove', input: { id: string }): Promise<Inventory>;
};

function ModelIdentity({ row }: { row: Model }) {
  return <><b>{row.repo}</b><small>{bytesWords(row.size_bytes)} · Licence {row.licence}</small>
    <small>Revision {row.revision}</small></>;
}

export function RecognitionModelSettings({ api }: { api: RecognitionModelsBridge }) {
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [adding, setAdding] = useState(false), [choice, setChoice] = useState(''), [custom, setCustom] = useState('');
  const [review, setReview] = useState<Model | null>(null), [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    const load = () => void api('list').then(value => { if (alive) setInventory(value); },
      error => { if (alive) setError(error instanceof Error ? error.message : 'Could not read the Read text models.'); });
    load();
    const timer = window.setInterval(load, 3000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [api]);
  const act = async (fn: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await fn(); } catch (error) { setError(error instanceof Error ? error.message : 'Could not change the Read text models.'); }
    finally { setBusy(false); }
  };
  const selected = inventory?.suggestions.find(row => row.repo === choice);
  const repo = selected?.repo ?? custom.trim();
  const download = (row: Model) => void act(async () => {
    setInventory(await api('download', { repo: row.repo, revision: row.revision }));
    setReview(null); setAdding(false);
  });

  return <section className="mw-model-purpose" data-purpose="read-text">
    <h3>Read text</h3>
    <p>Choose a Hugging Face MLX model to run on this Mac.</p>
    {error && <p role="alert">{error}</p>}
    {inventory?.models.map(row => <article className="mw-model-setting" key={row.id}>
      <div><ModelIdentity row={row} />
        <small>{row.status === 'ready' ? row.packages_ready ? 'Available on this Mac' : 'Downloaded · prepare MLX packages from the task'
          : row.status === 'downloading' ? `Downloading · ${bytesWords(row.downloaded_bytes)} transferred`
          : row.status === 'error' ? 'Download failed. Check the connection and free space, then try again.' : 'Not on this Mac yet'}</small></div>
      {row.status === 'downloading' ? <button disabled={busy} onClick={() => void act(async () => setInventory(await api('cancel', { id: row.id })))}>Cancel download</button>
        : removing === row.id ? <div><p>Remove these downloaded files from MultiWell?</p>
          <button disabled={busy} onClick={() => void act(async () => { setInventory(await api('remove', { id: row.id })); setRemoving(null); })}>Remove model</button>
          <button disabled={busy} onClick={() => setRemoving(null)}>Keep model</button></div>
        : <div>{row.status !== 'ready' && <button disabled={busy} onClick={() => download(row)}>Download again</button>}
          <button disabled={busy} onClick={() => setRemoving(row.id)}>Remove…</button></div>}
    </article>)}
    {inventory && !adding && <button type="button" disabled={busy} onClick={() => { setChoice(inventory.suggestions[0]?.repo ?? ''); setAdding(true); }}>Add local Read text model…</button>}
    {adding && <div className="mw-recognition-add">
      <h4>Add a local Read text model</h4>
      <div className="mw-recognition-add-body"><label>Model<select value={choice} disabled={busy} onChange={event => { setChoice(event.target.value); setReview(null); }}>
        {inventory?.suggestions.map(row => <option value={row.repo} key={row.repo}>{row.name}</option>)}
        <option value="">Other Hugging Face model</option>
      </select></label>
      {!selected && <label>Hugging Face model ID<input value={custom} disabled={busy} onChange={event => { setCustom(event.target.value); setReview(null); }} placeholder="organisation/model" maxLength={193} /></label>}
      {review && <div aria-label="Check model download"><ModelIdentity row={review} /></div>}
      <div className="mw-recognition-actions">{review
        ? <button disabled={busy} onClick={() => download(review)}>Download model</button>
        : <button disabled={busy || !repo} onClick={() => void act(async () => setReview(await api('inspect', { repo, ...(selected ? { revision: selected.revision } : {}) })))}>Check size and licence</button>}
      <button className="mw-model-button-plain" disabled={busy} onClick={() => { setAdding(false); setReview(null); }}>Close</button></div>
      </div>
    </div>}
  </section>;
}
