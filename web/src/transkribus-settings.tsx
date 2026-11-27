import { useEffect, useState } from 'react';
import { vaultRefusal } from './vault-api';

type Connection = { id: string; email: string; models: { id: string; name: string }[] };
type State = { enabled: boolean; connection: Connection | null };
type Account = { email: string; password: string; modelIds: string[]; planConfirmed: boolean };
export type TranskribusBridge = {
  (action: 'list' | 'disconnect'): Promise<State>;
  (action: 'check', input: Account): Promise<Connection>;
  (action: 'save', input: string): Promise<State>;
  (action: 'close', input: string): Promise<void>;
};

export function TranskribusSettings({ api, startAdding }: { api: TranskribusBridge; startAdding: boolean }) {
  const [state, setState] = useState<State | null>(null);
  const [adding, setAdding] = useState(startAdding), [busy, setBusy] = useState(false);
  const [email, setEmail] = useState(''), [modelIds, setModelIds] = useState('579509');
  const [checked, setChecked] = useState<Connection | null>(null);
  const [confirmed, setConfirmed] = useState(false), [error, setError] = useState('');
  const failed = (reason: unknown) => setError(vaultRefusal(reason, 'Could not check the Transkribus connection.'));
  useEffect(() => {
    let active = true;
    void api('list').then(value => { if (active) setState(value); }, reason => { if (active) failed(reason); });
    return () => { active = false; };
  }, [api]);

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (reason) {
      failed(reason);
    } finally {
      setBusy(false);
    }
  };

  const start = () => {
    setEmail(state?.connection?.email ?? '');
    setModelIds(state?.connection?.models.map(model => model.id).join(', ') ?? '579509');
    setChecked(null);
    setConfirmed(false);
    setAdding(true);
  };

  return <section className="mw-model-purpose" data-purpose="recognition-apis">
    <h3>Online services for reading text</h3>
    {error && <p role="alert">{error}</p>}
    {state && !state.enabled && <p role="status">Transkribus is not available in this version of MultiWell yet.</p>}
    {state?.connection && <article className="mw-model-setting">
      <div><b>Transkribus</b>
        <small>Transkribus · READ-COOP · leaves this Mac</small>
        <small>{state.connection.email} · Session saved in macOS Keychain</small>
        <ul aria-label="Recognition models">{state.connection.models.map(model =>
          <li key={model.id}>{model.name} · Model {model.id}</li>)}</ul>
      </div>
      <div><button disabled={busy || adding} onClick={start}>Sign in again…</button>
        <button disabled={busy || adding} onClick={() => void act(async () => setState(await api('disconnect')))}>Disconnect</button></div>
    </article>}
    {state?.enabled && !state.connection && !adding && <button onClick={start}>Add Transkribus…</button>}
    {state?.enabled && adding && <form className="mw-recognition-add" onSubmit={event => {
      event.preventDefault();
      if (checked) {
        void act(async () => {
          setState(await api('save', checked.id));
          setChecked(null);
          setAdding(false);
        });
        return;
      }
      const password = event.currentTarget.elements.namedItem('transkribus-password') as HTMLInputElement;
      const input = { email: email.trim(), password: password.value, modelIds: modelIds.split(',').map(id => id.trim()), planConfirmed: confirmed };
      password.value = '';
      void act(async () => setChecked(await api('check', input)));
    }}>
      <h4>Add Transkribus</h4>
      <div className="mw-recognition-add-body">
        {checked ? <div role="status">
          <p>Signed in as {checked.email}. READ-COOP found these models.</p>
          <ul>{checked.models.map(model => <li key={model.id}>{model.name} · Model {model.id}</li>)}</ul>
          <p>The first approved job confirms processing access and uses account credits.</p>
        </div> : <>
        <label>Service<select aria-label="Service"><option>Transkribus</option></select></label>
        <label>Account email<input type="email" autoComplete="username" required maxLength={254} value={email} onChange={event => setEmail(event.target.value)} disabled={busy} /></label>
        <label>Password<input name="transkribus-password" type="password" autoComplete="off" required maxLength={1024} disabled={busy} /></label>
        <label>Transkribus model numbers<input required maxLength={100} value={modelIds} onChange={event => setModelIds(event.target.value)} disabled={busy} /></label>
        <small>Text Titan II is 579509. For another model, copy its number from the model's page in Transkribus. Separate several numbers with commas.</small>
        <p>Transkribus runs at READ-COOP. Checking access sends your sign-in details and model IDs. Sending pages requires a separate confirmation.</p>
        <label><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} disabled={busy} />
          This account has Transkribus API access through the Scholar plan or above.</label>
        </>}
      <div className="mw-recognition-actions"><button type="submit" disabled={busy || !confirmed}>{checked ? 'Save connection' : busy ? 'Checking access…' : 'Sign in and check access'}</button>
        <button className="mw-model-button-plain" type="button" disabled={busy} onClick={() => {
          if (checked) void api('close', checked.id).catch(failed);
          setChecked(null);
          setAdding(false);
        }}>Close</button></div></div>
    </form>}
  </section>;
}
