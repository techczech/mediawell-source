// The Model shelf (contracts: models): MultiWell's own models, the models LM Studio reports, and external
// services, shared by every vault. Own models come from the engine's model state and its get, cancel and remove;
// LM Studio's and the services' from main's shelf. A key goes one way: this file passes it to main and drops it,
// and nothing that comes back holds one. Candidates are marked rows with no button.
import { useCallback, useEffect, useRef, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { AppWindow } from './app-window';
import type { FolderShell } from './folder-screen';
import { desktopApi } from './archive-desktop-api';
import { vaultRefusal } from './vault-api';
import { CANDIDATES, OWN_MODELS, gigabytes, shelfBridge, type Ability, type DesktopModelRow, type OwnModel, type Shelf, type Service } from './tasks-api';
import './folder-screen.css';
import './vault-screens.css';
import './models-screens.css';

const POLL_MS = 2000;
const DOWNLOAD_FAILED = 'Check the network and free space, then try again.';
const STOPS: Record<string, string> = {
  embedding: 'Removing this switches off Find and Ask in every vault until you get it again. Your records stay as they are.',
  transcription: 'Removing this stops speech transcription in every vault until you get it again. Your records stay as they are.',
  generation: 'Removing this stops Describe pictures, Read scanned text, List topics and answers from sources in every vault until you get it again. Your records stay as they are.',
};
const SHARED = ' The model is in the shared Hugging Face cache on this Mac: other tools that use it would have to download it again.';
const KIND_COLUMNS = [['audio', 'Audio'], ['video', 'Video'], ['image', 'Pictures'], ['pdf', 'PDFs'], ['text', 'Text']] as const;
const mark = (ability: Ability) => <span className={ability === 'yes' ? 'mx-ok' : ability === 'later' ? 'mx-pl' : 'mx-no'} aria-label={ability === 'yes' ? 'can do it now' : ability === 'later' ? 'can do it once MultiWell can open that kind of file' : 'cannot'} />;

function useShelf() {
  const bridge = shelfBridge();
  const [shelf, setShelf] = useState<Shelf | null>(null);
  const [models, setModels] = useState<DesktopModelRow[]>([]);
  const [shelfError, setShelfError] = useState('');
  const [readError, setReadError] = useState('');
  const [error, setError] = useState('');   // what an action refused: a refresh does not clear it
  const [busy, setBusy] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(async () => {
    const [own, listed] = await Promise.allSettled([desktopApi.state(), bridge ? bridge.list() : Promise.reject(new Error('no shelf'))]);
    if (!alive.current) return;
    if (own.status === 'fulfilled') { setModels(own.value.models as DesktopModelRow[]); setReadError(''); }
    else setReadError('MultiWell could not read which of its models are on this Mac.');
    if (listed.status === 'fulfilled') { setShelf(listed.value); setShelfError(''); }
    else setShelfError(vaultRefusal(listed.reason, 'MultiWell could not read the models in LM Studio or the external services.'));
  }, [bridge]);
  useEffect(() => { void load(); }, [load]);
  const downloading = models.some(model => model.status === 'downloading');
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(() => { void load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [downloading, load]);
  const act = useCallback(async (label: string, work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(label); setError('');
    try { await work(); } catch (failure) { if (alive.current) setError(vaultRefusal(failure, 'MultiWell could not do that. Nothing was changed.')); }
    finally { if (alive.current) setBusy(null); }
    await load();
  }, [busy, load]);
  return { bridge, shelf, models, shelfError, error, readError, busy, act, load,
    get: (id: string) => act(`get:${id}`, () => desktopApi.download(id)), cancel: (id: string) => act(`cancel:${id}`, () => desktopApi.cancel(id)), remove: (id: string) => act(`remove:${id}`, () => desktopApi.remove(id)) };
}

function OwnRow({ info, row, focus, shelf, onProcessing }: { info: OwnModel; row: DesktopModelRow | undefined; focus: boolean; shelf: ReturnType<typeof useShelf>; onProcessing: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (focus) ref.current?.scrollIntoView?.({ block: 'center' }); }, [focus]);
  const status = row?.status ?? 'absent';
  const ready = status === 'ready', runs = ready && row?.packages_ready !== false;
  const working = !!shelf.busy;
  const size = row ? gigabytes(row.size_bytes) : '';
  let sub = info.sub + (row?.licence ? ` ${row.licence}.` : '');
  let action;
  if (confirming) {
    sub = STOPS[info.id] + SHARED;
    action = <><button type="button" className="vs-btn sm danger" disabled={working} onClick={() => { setConfirming(false); void shelf.remove(info.id); }}>Remove it</button><button type="button" className="vs-btn sm" onClick={() => setConfirming(false)}>Keep it</button></>;
  } else if (status === 'downloading') {
    const done = row?.downloaded_bytes ?? 0, of = row?.size_bytes ?? 0;
    action = <><span>{gigabytes(done)} of {gigabytes(of)}</span><span className="mx-meter"><i style={{ width: `${of ? Math.min(100, done / of * 100) : 0}%` }} /></span><button type="button" className="vs-btn sm" disabled={working} onClick={() => void shelf.cancel(info.id)}>Cancel</button></>;
  } else if (status === 'error') {
    sub = `${info.sub} The download failed. ${DOWNLOAD_FAILED}`;
    action = <><span className="mx-pill warn">Download failed</span><button type="button" className="vs-btn sm pri" disabled={working} onClick={() => void shelf.get(info.id)}>Try again</button></>;
  } else if (ready && !runs) {
    sub = `${info.sub} The files are here but the parts that run it are missing${row?.package_detail ? `: ${row.package_detail}` : '.'}`;
    action = <><span className="mx-pill warn">Cannot run yet</span><button type="button" className="vs-btn sm" onClick={onProcessing}>Prepare this Mac</button></>;
  } else if (ready) {
    action = <><span className="mx-pill ok">Installed</span><button type="button" className="vs-btn sm danger" disabled={working} onClick={() => setConfirming(true)}>Remove</button></>;
  } else {
    action = <><span className="mx-pill">Not installed</span><button type="button" className="vs-btn sm pri" disabled={working} onClick={() => void shelf.get(info.id)}>Get</button></>;
  }
  return <div ref={ref} className={`mx-mr${focus ? ' ask' : ''}`} data-part="ownmodel" data-model={info.id} role="row">
    <div role="cell"><b>{info.label}</b><span className="mx-sub">{sub}</span></div>
    {KIND_COLUMNS.map(([key]) => <div className="c" role="cell" key={key}>{mark(info.kinds[key])}</div>)}
    <div role="cell">{size}</div><div role="cell">This Mac</div>
    <div className="ac" role="cell">{action}</div>
  </div>;
}

function Head() {
  return <div className="mx-mr hd" role="row"><div role="columnheader">Model</div>{KIND_COLUMNS.map(([key, label]) => <div className="c" role="columnheader" key={key}>{label}</div>)}<div role="columnheader">Size</div><div role="columnheader">Runs</div><div role="columnheader" /></div>;
}

function KeyDialog({ service, onClose, onSaved }: { service: Service; onClose: () => void; onSaved: () => void }) {
  const bridge = shelfBridge();
  const [key, setKey] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.querySelector<HTMLElement>('input')?.focus();
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [onClose]);
  const save = async () => {
    if (!bridge || busy || !key.trim()) return;
    setBusy(true); setProblem('');
    try {
      const answer = await bridge.addKey(service.id, key.trim());
      if (answer.ok) { setKey(''); onSaved(); return; }
      setProblem(answer.error);
    } catch (failure) { setProblem(vaultRefusal(failure, `${service.company} could not be reached, so the key could not be checked. Nothing was saved.`)); }
    finally { setBusy(false); }
  };
  return <div className="vf-modal" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="vf-dialog" role="dialog" aria-modal="true" aria-labelledby="mx-key-title" ref={box}>
      <h2 id="mx-key-title">Add {/^[aeiou]/i.test(service.company) ? 'an' : 'a'} {service.company} key</h2>
      <p>MultiWell uses this key only to send items to {service.company} when you run a task that uses its model, in a vault with Local only turned off. Adding the key does not turn that on.</p>
      <label className="vf-field"><span>{service.company} API key</span>
        <input type="password" autoComplete="off" spellCheck={false} className={problem ? 'bad' : ''} value={key} maxLength={1024} aria-invalid={!!problem}
          onChange={event => { setKey(event.target.value); setProblem(''); }} onKeyDown={event => { if (event.key === 'Enter') void save(); }} />
      </label>
      {problem ? <p className="vf-err" role="alert">{problem}</p> : <p className="mx-k">Paste the key from your {service.company} account. It is hidden as you type.</p>}
      <dl className="mx-dlg-fact">
        <dt>Held in</dt><dd>The macOS Keychain on this Mac, never in the record, the vault or a log.</dd>
        <dt>Used for</dt><dd>Running tasks that use {/^[aeiou]/i.test(service.company) ? 'an' : 'a'} {service.company} model, after each run asks you.</dd>
      </dl>
      <p className="mx-k">When you save, the key alone is sent to {service.company} to check it works; no items are sent.</p>
      <div className="vf-acts"><button type="button" onClick={onClose}>Cancel</button><button type="button" className="pri" disabled={busy || !key.trim()} onClick={() => void save()}>Save key</button></div>
    </div>
  </div>;
}

export function ShelfScreen({ shell, focusId, onBack, onProcessing }: { shell: FolderShell; focusId: string | null; onBack: () => void; onProcessing: () => void }) {
  const shelf = useShelf();
  const [adding, setAdding] = useState<Service | null>(null);
  const row = (id: string) => shelf.models.find(model => model.id === id);
  const mine = OWN_MODELS.map(info => ({ info, row: row(info.id) }));
  const none = shelf.models.length > 0 && mine.every(({ row: found }) => found?.status !== 'ready');
  const stuck = mine.filter(({ row: found }) => found?.status === 'ready' && found.packages_ready === false);
  const getting = mine.filter(({ row: found }) => found?.status === 'downloading');
  const onMac = mine.reduce((sum, { row: found }) => sum + (found?.status === 'ready' ? found.size_bytes : 0), 0);
  const lm = shelf.shelf?.models.filter(model => model.source === 'lmstudio') ?? [];
  const lmRunning = shelf.shelf?.states.lmstudio === 'running';
  const services = shelf.shelf?.services ?? [];
  return <AppWindow
    back={{ label: 'Models', onBack }}
    location={<h1 ref={shell.heading} tabIndex={-1} className="fo-name vf-h1">Model shelf<span className="fo-count">, shared by every vault</span></h1>}
    find={null} bindings={shell.bindings} onPalette={shell.onPalette} onCheat={shell.onCheat} onSettings={shell.onSettings}
    status={shelf.busy ? <span role="status">Working…</span> : null}>
    <div className="mx-stage">
      {none && <div className="mx-ban warn" data-part="freshnote" role="status"><span>No MultiWell models are on this Mac yet. Tasks cannot use them until you get the ones they need. Each is a one-off download and runs on this Mac afterwards.</span></div>}
      {stuck.map(({ info, row: found }) => <div className="mx-ban warn" data-part="packagesnote" role="status" key={info.id}><TriangleAlert size={15} aria-hidden="true" /><span>{info.label} is downloaded but cannot run: the local processing parts it needs are missing on this Mac{found?.package_detail ? ` (${found.package_detail})` : ''}.</span></div>)}
      {getting.map(({ info }) => <div className="mx-ban run" data-part="downloadnote" role="status" key={info.id}><span>Getting {info.label}. It carries on while you work, and resumes if you stop it.</span></div>)}
      <div className="mx-wrap tight">
        {[shelf.readError, shelf.error].filter(Boolean).map(text => <div className="mx-note warn" role="alert" key={text}><TriangleAlert size={16} aria-hidden="true" /><span>{text}</span></div>)}
        <div className="mx-legend" data-part="legend">
          <span><span className="mx-ok" /> can do it now</span><span><span className="mx-pl" /> can do it once MultiWell can open that kind of file</span><span><span className="mx-no" /> cannot</span>
          <span>The first two groups run on this Mac and send nothing. A model in External services sends what it works on to that company.</span>
        </div>
        <div className="mx-mt" role="table" aria-label="Models">
          <Head />
          <div className="mx-grp" data-part="grpmw"><span>In MultiWell</span><span>Models MultiWell has checked. MultiWell gets and removes these.</span></div>
          {mine.map(({ info, row: found }) => <OwnRow key={info.id} info={info} row={found} focus={focusId === info.id} shelf={shelf} onProcessing={onProcessing} />)}
          <div className="mx-grp" data-part="candidates"><span>Candidates, not in MultiWell yet.</span><span>Shown so you can see what may come.</span></div>
          {CANDIDATES.map(candidate => <div className="mx-mr cand" role="row" key={candidate.name}>
            <div role="cell"><b>{candidate.name}</b><span className="mx-sub">{candidate.sub}</span></div>
            {KIND_COLUMNS.map(([key]) => <div className="c" role="cell" key={key}>{mark(candidate.kinds[key])}</div>)}
            <div role="cell">to check</div><div role="cell">This Mac</div><div className="ac" role="cell"><span className="mx-pill cand">Candidate, not available yet</span></div>
          </div>)}
          <div className="mx-grp" data-part="space"><span>On this Mac: {gigabytes(onMac)} in MultiWell's own models.</span><span>LM Studio keeps its own.</span></div>
          <div className="mx-grp" data-part="grplm"><span>In LM Studio on this Mac</span><span>MultiWell lists what LM Studio reports. You get and remove these in LM Studio.</span></div>
          {shelf.shelfError && <div className="mx-note warn" role="alert"><TriangleAlert size={16} aria-hidden="true" /><span>{shelf.shelfError}</span></div>}
          {shelf.shelf && !lmRunning && <div className="mx-note warn" data-part="lmnote" role="status"><TriangleAlert size={16} aria-hidden="true" /><span><b>LM Studio is not running.</b> Open LM Studio and start its server, then check again. Its models appear here once it runs.</span><span className="mx-sp" /><button type="button" className="vs-btn sm" disabled={!!shelf.busy} onClick={() => void shelf.act('check', async () => undefined)}>Check again</button></div>}
          {lmRunning && !lm.length && <p className="mx-mut" role="status">LM Studio is running but reports no model.</p>}
          {lmRunning && lm.map(model => <div className="mx-mr" role="row" key={model.id} data-part="lmlist">
            <div role="cell"><b>{model.name}</b><span className="mx-sub">Loaded in LM Studio.</span></div>
            {KIND_COLUMNS.map(([key]) => <div className="c" role="cell" key={key}>{mark(!model.reads.includes(key as never) ? 'no' : key === 'pdf' ? 'later' : 'yes')}</div>)}
            <div role="cell">Size not reported</div><div role="cell">LM Studio</div><div className="ac" role="cell"><span className="mx-pill ok">Loaded in LM Studio</span></div>
          </div>)}
          <div className="mx-grp" data-part="grpext"><span>External services</span><span>Off by default. They send what a task works on to that company, and only in a vault with Local only turned off.</span></div>
          {services.map(service => <div className="mx-mr svc" role="row" key={service.id} data-part={service.key ? 'keyrow' : 'addkey'}>
            <div role="cell"><b>{service.company}</b></div>
            <div role="cell">{service.key ? <>Key added, held in the macOS Keychain. <b>Leaves this Mac.</b></> : 'No key added.'}</div>
            <div className="ac" role="cell">
              {service.key ? <><span className="mx-pill warn">Key added</span><button type="button" className="vs-btn sm" disabled={!!shelf.busy} onClick={() => void shelf.act(`removekey:${service.id}`, async () => { const done = await shelfBridge()!.removeKey(service.id); if (!done.ok) throw new Error(`BrowseRefused: ${done.error ?? 'The key could not be removed.'}`); })}>Remove key</button></>
                : <><span className="mx-pill">Off</span><button type="button" className="vs-btn sm" disabled={!!shelf.busy} onClick={() => setAdding(service)}>Add key…</button></>}
            </div>
          </div>)}
        </div>
      </div>
      {adding && <KeyDialog service={adding} onClose={() => setAdding(null)} onSaved={() => { setAdding(null); void shelf.load(); }} />}
    </div>
  </AppWindow>;
}
