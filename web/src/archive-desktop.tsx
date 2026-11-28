import { useEffect, useRef, useState } from 'react';
import { Archive, Check, Download, FolderPlus, LoaderCircle, RefreshCw, Settings2 } from 'lucide-react';
import { Modal } from './session-commands';
import type { Command, Recording } from './session-types';
import { bytes, desktopApi, inferenceInput, type DesktopState, type SourceKind, type ImportPreview, type ImportAnalysis } from './archive-desktop-api';

type DesktopPanel = 'archive' | 'models' | 'inference';
type TestResult = { ok: boolean; detail: string };
const panelNames: Record<DesktopPanel, string> = { archive: 'Manage recordings', models: 'Prepare this Mac · Models', inference: 'Inference settings' };

export function useArchiveDesktop(setPanel: (panel: string | null) => void, refreshArchive: () => Promise<void>, inferenceBusy = false) {
  const bridge = window.archiveDesktop;
  const [state, setState] = useState<DesktopState | null>(null);
  const [reindexReview, setReindexReview] = useState(false);
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const [analysis, setAnalysis] = useState<ImportAnalysis | null>(null);
  const selectedPaths = useRef<string[]>([]);
  const selection = useRef(0);
  const awaitingImport = useRef<string | null>(null);
  const [importAttempt, setImportAttempt] = useState(false);
  const [currentImportId, setCurrentImportId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [mode, setMode] = useState<'local' | 'remote'>('local');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [clearToken, setClearToken] = useState(false);
  const [consent, setConsent] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [filter, setFilter] = useState('');
  const [licences, setLicences] = useState<Record<string, string>>({});
  const working = useRef(false);
  const polling = useRef(false);
  const alive = useRef(true);
  const initialised = useRef(false);
  const connectionFailed = useRef(false);
  const revision = useRef(0);
  const retry = useRef<(() => void) | null>(null);
  const refreshRef = useRef(refreshArchive);
  refreshRef.current = refreshArchive;

  function syncSettings(next: DesktopState['settings']) {
    setMode(next.inference_mode); setUrl(next.remote_url || ''); setConsent(next.remote_consent);
    setToken(''); setClearToken(false); setTestResult(null);
  }
  async function refresh() {
    if (!bridge || polling.current || working.current) return;
    polling.current = true;
    const request = revision.current;
    try {
      const next = await desktopApi.state();
      if (!alive.current || request !== revision.current) return;
      setState(next);
      // Clear the recovered connection error before a new job-outcome warning.
      if (connectionFailed.current) { connectionFailed.current = false; setError(''); retry.current = null; }
      observeImport(next);
      if (!initialised.current) {
        initialised.current = true; syncSettings(next.settings);
      }
    } catch {
      if (alive.current && request === revision.current) {
        connectionFailed.current = true;
        setError('Cannot reach the archive engine. Retry the connection. If it remains unavailable, reopen MultiWell.');
        retry.current = () => { setError(''); void refresh(); };
      }
    } finally { polling.current = false; }
  }
  useEffect(() => {
    alive.current = true;
    if (!bridge) return;
    document.title = 'MultiWell';
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    return () => { alive.current = false; clearInterval(timer); };
  }, [bridge]);

  function observeImport(next: DesktopState) {
    if (!awaitingImport.current) return;
    if (next.job.import_id !== awaitingImport.current) {
      // The latest-job record can be superseded before a poll observes completion,
      // even when the original response was received. Retire the local wait without
      // inventing that earlier outcome or silently blocking future selections.
      awaitingImport.current = null; setNotice('');
      setError('No matching add outcome is available. Its exact outcome was not observed. Inspect the library before reviewing again; this does not prove that nothing changed.');
      void refreshRef.current();
      return;
    }
    setError('');
    if (['importing', 'pausing'].includes(next.job.state)) {
      setNotice('Adding reviewed sources to the library. Processing has not started.');
      return;
    }
    awaitingImport.current = null; setNotice('');
    const report = next.job.import_report;
    if (next.job.state === 'idle' && next.job.phase === 'import' && report) {
      setNotice(`${report.imported} added, ${report.duplicate} duplicate, ${report.repaired || 0} source locations repaired, ${report.rejected} rejected. ${report.imported ? 'Added to library, waiting for processing. Adding does not make media searchable.' : 'No new sources added. Choose other files or check existing library items.'}`);
    } else {
      setError('Adding stopped before a successful outcome was confirmed. Check the library and current report before reviewing again. ' + (next.job.error || ''));
    }
    void refreshRef.current();
  }
  async function perform(label: string, operation: () => Promise<void>) {
    if (working.current) return;
    working.current = true; connectionFailed.current = false; revision.current++; setPending(label); setError(''); setNotice('');
    retry.current = () => void perform(label, operation);
    try { await operation(); }
    catch (failure) {
      if (alive.current) {
        const message = failure instanceof Error ? failure.message : 'Check the engine connection and try again.';
        setError(`${label} could not complete. ${token ? message.split(token).join('[credential removed]') : message}`);
      }
    }
    finally { working.current = false; if (alive.current) setPending(''); }
  }
  const importSources = (kind: SourceKind) => {
    setPanel('archive');
    if (working.current || awaitingImport.current || state?.job.state === 'importing') return;
    void perform('Choose media sources', async () => {
      if (!bridge) return;
      const paths = await bridge.chooseSources(kind);
      if (!alive.current) return;
      if (!paths.length) {
        setNotice(importPreview ? 'Selection cancelled. Your previous review remains available; nothing new was added.' : analysis ? 'Selection cancelled. Your previous selection remains; nothing was added.' : 'Selection cancelled. No sources were added. Choose files, a folder or a ZIP to begin.');
        retry.current = null; return;
      }
      const current = ++selection.current;
      // The old token can no longer be confirmed from this selection.
      const previous = importPreview?.confirmation_id;
      setImportPreview(null); setAnalysis(null); setImportAttempt(true);
      selectedPaths.current = paths;
      if (previous) await desktopApi.cancelImport(previous);
      if (!alive.current || current !== selection.current) return;
      setPending('Checking selection metadata');
      try {
        const result = await desktopApi.analyseImport(paths);
        if (!alive.current || current !== selection.current) return;
        setAnalysis(result); retry.current = null;
      } catch (failure) {
        if (!alive.current || current !== selection.current) return;
        throw failure;
      }
    });
  };
  const reviewImport = () => {
    setPanel('archive');
    if (!analysis?.can_review || !selectedPaths.current.length) return;
    const current = selection.current;
    const paths = [...selectedPaths.current];
    void perform('Review files · verifying sources', async () => {
      const preview = await desktopApi.previewImport(paths);
      if (!alive.current || current !== selection.current) return;
      setImportPreview(preview); retry.current = null;
    });
  };
  const confirmImport = () => {
    setPanel('archive');
    if (!importPreview || working.current || awaitingImport.current) return;
    const confirmation = importPreview.confirmation_id;
    void perform('Add media to library', async () => {
      awaitingImport.current = confirmation; setCurrentImportId(confirmation);
      setImportPreview(null); setAnalysis(null); selectedPaths.current = [];
      try {
        const next = await desktopApi.import(confirmation);
        if (!alive.current) return;
        setState(next); observeImport(next);
      } catch {
        // A lost response can follow a committed request. Poll its identity, never
        // claim nothing changed or retry a consumed confirmation automatically.
        if (alive.current) setError('The add response was not received. The request may still be running. Refresh status and inspect the library before reviewing again.');
      }
      retry.current = null;
    });
  };
  const cancelImport = () => {
    setPanel('archive');
    if (working.current && !importPreview) {
      ++selection.current; setAnalysis(null); selectedPaths.current = [];
      retry.current = null;
      setNotice('Selection analysis discarded. No sources were added. Waiting for the read-only check to finish.');
      return;
    }
    const confirmation = importPreview?.confirmation_id;
    void perform('Cancel media import', async () => {
      if (confirmation) await desktopApi.cancelImport(confirmation);
      ++selection.current; setImportPreview(null); setAnalysis(null); selectedPaths.current = [];
      setNotice('Selection cancelled. No sources were added. Choose files to begin again.'); retry.current = null;
    });
  };
  const process = (action: 'start' | 'pause' | 'resume' | 'reindex') => { setPanel('archive'); void perform(action === 'pause' ? 'Pause processing' : action === 'resume' ? 'Resume processing' : action === 'reindex' ? 'Reindex library' : 'Start processing', async () => {
    setState(await desktopApi.process(action));
    await refreshRef.current();
  }); };
  const downloadAuthority = useRef({state,licences});
  downloadAuthority.current={state,licences};
  const download = (id: string) => {
    const model = state?.models.find(item => item.id === id);
    if (!model || model.status === 'ready' || model.status === 'downloading') return;
    if (!model.licence || licences[id]!==model.licence) { setPanel('models'); setError(`Read and accept the licence for ${model.name} before downloading.`); return; }
    void perform('Download model', async () => {
      const latest=downloadAuthority.current;
      const current=latest.state?.models.find(item=>item.id===id);
      if(!current?.licence || latest.licences[id]!==current.licence)throw new Error('Read and accept the current exact model licence before downloading.');
      setState(await desktopApi.download(id));
    });
  };
  const cancel = (id: string) => void perform('Cancel model download', async () => { setState(await desktopApi.cancel(id)); });
  const exportArchive = () => void perform('Export archive', async () => {
    const result = await bridge?.saveExport();
    setNotice(result?.saved ? 'Catalogue and transcripts exported. Machine paths and credentials are excluded.' : 'Export cancelled.');
  });
  function payload() {
    try { return inferenceInput(mode, url, token, clearToken, consent); }
    catch (failure) { setError((failure as Error).message); retry.current = null; return null; }
  }
  const testConnection = () => {
    const input = payload(); if (!input) return;
    // Credentials remain in component memory and the request body, never preference history.
    void perform('Test inference connection', async () => {
      const result = await desktopApi.test(input);
      const detail = token ? result.detail.split(token).join('[credential removed]') : result.detail;
      setTestResult({ ok: result.ok, detail });
    });
  };
  const saveSettings = () => {
    if (inferenceBusy) { setPanel('inference'); setError('Wait for the current search or answer to finish, then save inference settings again.'); retry.current = null; return; }
    const input = payload(); if (!input) return;
    void perform('Save inference settings', async () => {
      const settings = await desktopApi.settings(input);
      setState(previous => previous ? { ...previous, settings } : previous);
      syncSettings(settings);
      setNotice(settings.inference_mode === 'local' ? 'Saved. Inference runs on this Mac.' : 'Saved. Inference uses your configured worker. No automatic fallback is used.');
      setState(await desktopApi.state());
    });
  };
  function editDraft(change: () => void) { change(); setTestResult(null); setError(''); retry.current = null; }
  function open(panel: DesktopPanel) { if(panel==='inference'&&bridge?.openSettings){void bridge.openSettings('inference');return;} setPanel(panel); setError(''); setNotice(''); }
  function discardCredential() { setToken(''); setClearToken(false); retry.current = null; }
  const commands: Command[] = bridge ? [
    { id: 'desktop-archive', label: 'Manage archive and processing queue', shortcut: '', run: () => open('archive') },
    { id: 'desktop-models', label: 'Manage models on this Mac', shortcut: '', run: () => open('models') },
    ...(bridge.frameCommand ? [{ id: 'desktop-add-recognition-api', label: 'Add recognition API…', shortcut: '',
      run: () => void bridge.frameCommand?.('desktop-add-recognition-api') }] : []),
    ...(bridge.frameCommand ? [{ id: 'desktop-add-engine-server', label: 'Add engine server…', shortcut: '',
      run: () => void bridge.frameCommand?.('desktop-add-engine-server') }] : []),
    { id: 'desktop-inference', label: 'Configure local or remote inference', shortcut: '', run: () => open('inference') },
    { id: 'desktop-import-review', label: 'Review selected media files', shortcut: '', run: reviewImport },
    { id: 'desktop-import-confirm', label: 'Add reviewed media to library', shortcut: '', run: confirmImport },
    { id: 'desktop-import-cancel', label: 'Cancel reviewed media import', shortcut: '', run: cancelImport },
    { id: 'desktop-import-files', label: 'Import media files', shortcut: '', run: () => importSources('files') },
    { id: 'desktop-import-folder', label: 'Import a media folder', shortcut: '', run: () => importSources('folder') },
    { id: 'desktop-import-zip', label: 'Import a standard ZIP archive', shortcut: '', run: () => importSources('archive') },
    { id: 'desktop-reindex', label: 'Reindex the library with the selected embedding contract', shortcut: '', run: () => { setReindexReview(true); setPanel('archive'); } },
    { id: 'desktop-process-start', label: 'Start processing queued recordings', shortcut: '', run: () => process('start') },
    { id: 'desktop-process-pause', label: 'Pause processing after the current recording', shortcut: '', run: () => process('pause') },
    { id: 'desktop-process-resume', label: 'Resume processing recordings', shortcut: '', run: () => process('resume') },
    { id: 'desktop-process-retry', label: 'Retry failed recording processing', shortcut: '', run: () => process('start') },
    { id: 'desktop-export', label: 'Export catalogue and transcripts', shortcut: '', run: exportArchive },
    { id: 'desktop-refresh', label: 'Refresh model and processing status', shortcut: '', run: () => { setError(''); void refresh(); void refreshRef.current(); } },
    { id: 'desktop-retry', label: 'Retry the last failed archive action', shortcut: '', run: () => retry.current?.() },
    { id: 'desktop-test', label: 'Test inference worker connection', shortcut: '', run: () => bridge?.openSettings ? void bridge.openSettings('connection') : testConnection() },
    { id: 'desktop-save-inference', label: 'Save inference settings and consent', shortcut: '', run: saveSettings },
    { id: 'desktop-local', label: 'Choose inference on this Mac', shortcut: '', run: () => { if(bridge?.frameCommand){void bridge.frameCommand('desktop-local');return;} syncSettings({ inference_mode: 'local', remote_url: '', remote_token_set: !!state?.settings.remote_token_set, remote_consent: false }); setPanel('inference'); } },
    { id: 'desktop-clear-credential', label: 'Clear saved remote credential on next save', shortcut: '', run: () => { editDraft(() => { setToken(''); setClearToken(value => !value); }); setPanel('inference'); } },
    ...state?.models.flatMap(model => [
      { id: `desktop-download-${model.id}`, label: `${model.status === 'error' ? 'Retry download' : 'Download'} · ${model.purpose}`, shortcut: '', run: () => download(model.id) },
      { id: `desktop-cancel-${model.id}`, label: `Cancel download · ${model.purpose}`, shortcut: '', run: () => cancel(model.id) },
      ...(model.licence ? [{ id: `desktop-licence-${model.id}`, label: `Review licence · ${model.purpose}`, shortcut: '', run: () => {
        if (model.licence_url?.startsWith('https://huggingface.co/')) window.open(model.licence_url, '_blank', 'noopener,noreferrer');
        else open('models');
      } }] : []),
    ]) || [],
  ] : [];
  function execute(id: string) { commands.find(command => command.id === id)?.run(); }
  const remote = state?.settings.inference_mode === 'remote';
  const readiness = !!state && (state.processing_ready ?? (remote ? state.settings.remote_consent : (state.required_processing_models || ['embedding', 'transcription']).every(id => state.models.some(model => model.id === id && model.status === 'ready'))));
  return { bridge, state, pending, error, notice, importPreview, analysis, importAttempt, currentImportId, mode, url, token, clearToken, consent, testResult, filter, licences, inferenceBusy,
    reindexReview, setReindexReview, confirmReindex: () => { setReindexReview(false); process('reindex'); }, setFilter, setLicences, commands, execute, remote, readiness, discardCredential, editDraft, setMode, setUrl, setToken, setConsent, setClearToken,
    hasRetry: !!retry.current };
}

export type DesktopController = ReturnType<typeof useArchiveDesktop>;

export function DesktopHeader({ desktop }: { desktop: DesktopController }) {
  if (!desktop.bridge) return null;
  return <div className="desktop-header-actions">
    <button className="quiet-button" onClick={() => desktop.execute('desktop-archive')}><Archive size={16}/>Archive</button>
    <button className="quiet-button" onClick={() => desktop.execute('desktop-models')}><Download size={16}/>Models</button>
    <button className="quiet-button" onClick={() => desktop.execute('desktop-inference')}><Settings2 size={16}/>Inference</button>
  </div>;
}

export function DesktopSettings({ desktop, filter }: { desktop: DesktopController; filter: string }) {
  if (!desktop.bridge) return null;
  const matches = (text: string) => text.toLowerCase().includes(filter.toLowerCase());
  return <section className="desktop-settings">
    {matches('running version mediawell archive search desktop engine') && <p className="small muted">MultiWell {desktop.bridge.version}{desktop.state && ` · Engine ${desktop.state.version}`}</p>}
    {matches('models download local transcription speech visual embeddings answers generation') && <div><h3>Models on this Mac</h3><p className="small muted">{desktop.state ? `${desktop.state.models.filter(model => model.status === 'ready').length} of ${desktop.state.models.length} ready` : 'Checking model state…'}</p><button className="secondary-button" onClick={() => desktop.execute('desktop-models')}>Manage model downloads</button></div>}
    {matches('inference remote local connection url credential consent privacy') && <div><h3>Inference destination</h3><p className="small muted">{!desktop.state ? 'Checking inference settings…' : 'Each role uses its saved destination. Open Inference to review transfers.'}</p><button className="secondary-button" onClick={() => desktop.execute('desktop-inference')}>Configure inference</button></div>}
    {matches('archive import processing queue export recordings') && <button className="secondary-button" onClick={() => desktop.execute('desktop-archive')}>Manage recordings and processing</button>}
    {matches('history changes inference preferences consent') && !!desktop.state?.history.length && <div><h3>Inference setting history</h3>{desktop.state.history.slice(-20).reverse().map((entry, index) => <p className="setting-history" key={index}>{entry.inference_mode === 'remote' ? 'Remote inference' : entry.inference_mode === 'local' ? 'Local inference' : 'Inference settings changed'}{(entry.at || entry.time) && <small>{new Date(entry.at || entry.time! * 1000).toLocaleString()}</small>}</p>)}<p className="small muted">Credentials are excluded from history.</p></div>}
  </section>;
}

export function DesktopProgress({ desktop }: { desktop: DesktopController }) {
  if (!desktop.bridge) return null;
  const { state, pending, error, readiness, execute } = desktop;
  const active = state && ['importing', 'processing', 'pausing', 'paused', 'error'].includes(state.job.state);
  if (readiness && !active && !error) return null;
  return <div className="desktop-progress-strip" role="status">
    <span>{error || (!state ? 'Connecting to the archive engine…' : !readiness ? 'Added sources are waiting for processing. Manage recordings shows the required setup.' : `${state.job.state} · ${state.job.completed} completed · ${Math.max(0, state.job.queued - state.job.completed)} remaining`)}</span>
    <button disabled={!!pending} onClick={() => execute(error && !desktop.importAttempt ? desktop.hasRetry ? 'desktop-retry' : 'desktop-refresh' : 'desktop-archive')}>{error ? desktop.hasRetry ? 'Retry action' : 'Refresh status' : !readiness ? 'Review processing setup' : 'Manage queue'}</button>
  </div>;
}

export function DesktopPanel({ desktop, panel, setPanel, recordings, onProcessingSetup }: { desktop: DesktopController; panel: string | null; setPanel: (panel: string | null) => void; recordings: Recording[]; onProcessingSetup?: () => void }) {
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (panel !== 'archive') return;
    const frame = requestAnimationFrame(() => {
      if (!body.current) return;
      body.current.scrollTop = 0;
      body.current.focus({preventScroll:true});
    });
    return () => cancelAnimationFrame(frame);
  }, [panel, desktop.pending, desktop.error, desktop.notice, desktop.analysis, desktop.importPreview]);
  const previousPanel = useRef(panel);
  useEffect(() => {
    if (previousPanel.current === 'inference' && panel !== 'inference') desktop.discardCredential();
    previousPanel.current = panel;
  }, [panel]);
  if (!desktop.bridge) return null;
  const open = panel === 'archive' || panel === 'models' || panel === 'inference';
  const { state, pending, execute, error, notice } = desktop;
  const job = state?.job;
  const downloading = state?.models.some(model => model.status === 'downloading');
  const locked = !!pending || !!job && ['importing', 'processing', 'pausing'].includes(job.state);
  const candidateReport = state?.import_report || job?.import_report;
  const report = candidateReport && typeof candidateReport.imported === 'number' ? candidateReport : null;
  const reportCommitted = job?.state === 'idle' && job.phase === 'import';
  const neededModels = state?.required_local_models || state?.required_processing_models || ['embedding', 'transcription'];
  const packagesMissing = !!state?.models.some(model => neededModels.includes(model.id) && model.packages_ready === false);
  const remoteCredentialMissing = desktop.mode === 'remote' && (desktop.clearToken || !desktop.token && !state?.settings.remote_token_set);
  const visible = recordings.filter(recording => `${recording.title} ${recording.status}`.toLowerCase().includes(desktop.filter.toLowerCase()));
  return <Modal open={open} onClose={() => setPanel(null)} title={open ? panelNames[panel as DesktopPanel] : 'MultiWell'}>
    <div ref={body} tabIndex={-1} className={`modal-body desktop-body ${panel === 'archive' ? 'desktop-archive-body' : ''}`}>
      {error && <div className="error-message" role="alert">{error}<button disabled={!!pending} onClick={() => execute(desktop.hasRetry ? 'desktop-retry' : 'desktop-refresh')}>{desktop.hasRetry ? 'Retry action' : 'Refresh status'}</button></div>}
      {pending && <p className="desktop-notice" role="status"><LoaderCircle className="spin" size={16}/>{pending}…</p>}
      {notice && <p className="desktop-notice" role="status"><Check size={16}/>{notice}</p>}
      {state && panel === 'archive' && !desktop.analysis && !desktop.importPreview && !pending && !!state.pending_recordings && <section className="import-next-step" aria-label="Added sources awaiting processing">
        <p>{state.pending_recordings} sources are in the library and waiting for processing. They are not yet searchable.</p>
        {desktop.readiness ? <button className="primary-button" disabled={locked || downloading} onClick={() => execute(job?.state === 'paused' ? 'desktop-process-resume' : 'desktop-process-start')}>{job?.state === 'paused' ? 'Resume processing' : 'Start processing'}</button> : <>
          <p>{packagesMissing ? 'Local processing packages are missing. Open Processing setup first; model weights are a separate step in Models.' : 'Processing needs prepared models and a ready inference destination. Check Processing setup, Models and Inference settings below.'}</p>
          {onProcessingSetup && <button className="secondary-button" onClick={() => { setPanel(null); onProcessingSetup(); }}>Open Processing setup</button>}
        </>}
      </section>}
      {!state && <div className="empty-state"><h3>Connecting to the archive engine</h3><p>The runtime is managed by MultiWell. Retry if the engine is unavailable.</p><button onClick={() => execute('desktop-refresh')}>Retry connection</button></div>}
      {state && panel === 'models' && <>
        <RoleDestinations state={state}/>
        <div className="setup-intro"><span className="section-eyebrow">PREPARE THIS MAC</span><h3>Choose the models you need</h3><p>Downloads use your internet connection. Once ready, these models run on this Mac. Recording files remain untouched.</p></div>
        <div className="setup-progress"><progress value={state.models.filter(model => model.status === 'ready').length} max={state.models.length || 1}/><span>{state.models.filter(model => model.status === 'ready').length} of {state.models.length} models ready</span></div>
        {state.models.map(model => <section className="model-row" key={model.id}>
          <div className="model-heading"><h3>{model.purpose}</h3><span className={`model-state model-state-${model.status}`}>{model.status === 'absent' ? 'Not downloaded' : model.status === 'error' ? 'Download failed' : model.status === 'downloading' ? 'Downloading' : 'Ready on this Mac'}</span></div>
          <p className="small muted">{model.name} · {bytes(model.size_bytes)}</p>
          {model.status === 'downloading' && <div className="model-progress"><progress aria-label={`${model.purpose} download`} {...(model.total_files ? { value: model.completed_files || 0, max: model.total_files } : {})}/><span>{model.total_files ? `${model.completed_files || 0} of ${model.total_files} files complete` : 'Downloading model files…'}{model.downloaded_bytes ? ` · ${bytes(model.downloaded_bytes)} transferred this attempt` : ''}</span></div>}
          {model.status === 'error' && <p role="alert" className="error-message">{model.error || 'The download did not complete. Check your internet connection, then retry.'}</p>}
          {model.licence && <div className="model-licence"><p className="small">Licence: {model.licence} <button className="licence-link" onClick={() => execute(`desktop-licence-${model.id}`)}>Review licence terms</button></p><label><input type="checkbox" checked={desktop.licences[model.id]===model.licence} onChange={event => desktop.setLicences(previous => ({ ...previous, [model.id]: event.target.checked ? model.licence! : '' }))}/>I have read and accept this model licence.</label></div>}
          <div className="desktop-actions">{model.status === 'ready' ? <span className="small model-ready"><Check size={15}/>Ready to use</span> : model.status === 'downloading' ? <button className="secondary-button" disabled={!!pending} onClick={() => execute(`desktop-cancel-${model.id}`)}>Cancel download</button> : <button className="secondary-button" disabled={locked || downloading || (!model.licence || desktop.licences[model.id]!==model.licence)} onClick={() => execute(`desktop-download-${model.id}`)}><Download size={15}/>{model.status === 'error' ? 'Retry download' : 'Download model'}</button>}</div>
        </section>)}
        {!state.models.length && <p className="error-message">The engine has not supplied its model catalogue. Refresh the connection before continuing.</p>}
        <div className="desktop-actions desktop-section-actions"><button className="primary-button" disabled={!desktop.readiness || !!pending} onClick={() => execute('desktop-archive')}>Continue to recordings</button><button className="secondary-button" onClick={() => execute('desktop-inference')}>Use another machine</button><button className="icon-button" aria-label="Refresh model status" onClick={() => execute('desktop-refresh')}><RefreshCw size={16}/></button></div>
      </>}
      {state && panel === 'archive' && <>
        {state.embedding_index?.reindex_required && <p role="alert" className="error-message">This index uses an incompatible or unknown embedding space. Reindex explicitly before searching or processing.</p>}
        {desktop.reindexReview && <section aria-label="Review library reindex"><h3>Reindex this library?</h3><p>Every source becomes unavailable to search until it is rebuilt with the selected embedding contract. Source and evidence identifiers are preserved. This uses the selected transcription and embedding destinations and their transfer consent.</p><button disabled={locked || !!desktop.importPreview} onClick={desktop.confirmReindex}>Reindex library</button><button onClick={()=>desktop.setReindexReview(false)}>Cancel reindex</button></section>}
        <p className="small muted desktop-intro">Add audio, video or image files, a folder, or a standard ZIP. Originals stay in place; ZIP contents are copied into private app storage. Choosing selects sources; Review files verifies them; Add to library confirms them. Processing is a separate step that makes added media searchable.</p>
        <div className="desktop-actions"><button className="secondary-button" disabled={locked} data-import-choose="files" onClick={() => execute('desktop-import-files')}><FolderPlus size={15}/>Choose files…</button><button className="secondary-button" disabled={locked} onClick={() => execute('desktop-import-folder')}>Choose folder…</button><button className="secondary-button" disabled={locked} onClick={() => execute('desktop-import-zip')}>Choose ZIP…</button></div>
        {desktop.analysis && !desktop.importPreview && <section className="import-report" aria-label="Selection analysis">
          <h3>Selected, not yet added</h3>
          <p>{!desktop.analysis.complete && 'At least '}{desktop.analysis.counts.audio} audio, {desktop.analysis.counts.video} video, {desktop.analysis.counts.image} images by file extension. These are preliminary counts; Review files checks whether media can be read.</p>
          <p>{desktop.analysis.logical_bytes.toLocaleString()} logical bytes. {desktop.analysis.unsupported} unsupported entries skipped; {desktop.analysis.rejected} rejected.</p>
          <p>{desktop.analysis.staging_bytes.toLocaleString()} bytes minimum ZIP staging; reference files need 0 copy bytes. {desktop.analysis.available_bytes === null ? 'App-data free space is unknown.' : `${desktop.analysis.available_bytes.toLocaleString()} bytes available on the app-data filesystem.`} Preview, index and peak processing overhead are unknown.</p>
          <p>Current limits: 10,000 candidates; ZIP 100 GiB unpacked, 32 GiB per member. Select a subfolder if a limit is reached.</p>
          {!Object.values(desktop.analysis.counts).some(Boolean) && <p>No supported media found. Nothing was added. Choose audio, video or raster image files.</p>}
          <div className="desktop-actions"><button data-import-review className="primary-button" disabled={locked || !desktop.analysis.can_review} onClick={() => execute('desktop-import-review')}>Review files</button><button className="secondary-button" disabled={!!pending} onClick={() => execute('desktop-import-cancel')}>Discard selection</button></div>
          {!desktop.analysis.can_review && <p>Review is unavailable for this selection. Check the issues below and choose a smaller or readable selection.</p>}
          <div className="import-details">{desktop.analysis.issues.slice(0,20).map((issue,index)=><p key={index}>{issue.name}: {issue.reason}</p>)}</div>
        </section>}
        {pending === 'Checking selection metadata' && <button className="secondary-button" onClick={() => execute('desktop-import-cancel')}>Discard selection analysis</button>}
        {desktop.importPreview && <section className="import-report" aria-label="Review media import"><h3>Selected, not yet added · Review media import</h3><p>{desktop.importPreview.imported} new · {desktop.importPreview.duplicate} duplicate · {desktop.importPreview.repaired || 0} source locations repaired · {desktop.importPreview.rejected} rejected</p>
          <p className="small muted">Audio is transcribed. Video is searched through speech and sampled frames. Still images are indexed visually. No processing starts until you choose Start processing.</p>
          <p className="small">{bytes(desktop.importPreview.items.reduce((total,item)=>total+(item.size_bytes||0),0))} selected. Processing time is not estimated. ZIP sources are copied; other originals stay in place.</p>
          <div className="desktop-actions"><button data-import-confirm className="primary-button" disabled={locked || !(desktop.importPreview.imported || desktop.importPreview.repaired)} onClick={()=>execute('desktop-import-confirm')}>Add to library</button><button className="secondary-button" disabled={!!pending} onClick={()=>execute('desktop-import-cancel')}>Cancel import</button></div>
          {locked && <p>Add to library is unavailable while another action or library job is running. Wait for it to finish.</p>}
          {!(desktop.importPreview.imported || desktop.importPreview.repaired) && <p>Add to library is unavailable: {desktop.importPreview.duplicate ? 'these sources are already in the library. Nothing new will be added. Check their processing status below.' : 'no readable supported files passed review. Nothing was added. Choose other files or correct the listed problems.'}</p>}
          <details className="import-details"><summary>Verified files and issues</summary>
          {desktop.importPreview.items.slice(0,100).map((item,index)=><p className="small" key={index}><strong className="mw-name" title={item.name}>{item.name}</strong> · {item.media_kind}{item.media_kind==='image' ? ` · ${item.width} × ${item.height}` : ''} · {bytes(item.size_bytes||0)} · {item.action}</p>)}
          {desktop.importPreview.items.length>100 && <p className="small">Showing the first 100 of {desktop.importPreview.items.length} items.</p>}
          {desktop.importPreview.errors?.slice(0,100).map((item,index)=><p className="small" key={index}>{item.name}: {item.reason}</p>)}
          </details>
        </section>}
        {report && !desktop.analysis && !desktop.importPreview && <section className="import-report" aria-live="polite"><h3>{desktop.currentImportId && desktop.currentImportId === job?.import_id ? 'This add attempt report' : 'Previous import report'}</h3><p>{reportCommitted ? `${report.imported} added to library · ${report.duplicate} duplicate · ${report.rejected} rejected · ${report.repaired || 0} source locations repaired` : `${report.imported} prepared for addition · ${report.duplicate} duplicate · ${report.rejected} rejected · ${report.repaired || 0} locations prepared for repair. No completed addition is confirmed by this report.`}</p>{report.errors?.slice(0,20).map((failure, index) => <p key={index} className="small"><strong>{failure.name}</strong>: {failure.reason}</p>)}{!!report.rejected && <p className="small muted">Correct the listed file problems and add the sources again. Existing sources are preserved.</p>}</section>}
        <div className="archive-columns"><section className="archive-sources"><h3>Recording sources</h3><label className="filter-input"><input placeholder="Find a title or status…" aria-label="Find an imported recording" value={desktop.filter} onChange={event => desktop.setFilter(event.target.value)}/></label><div className="archive-source-list">{visible.map(recording => <div className="archive-source" key={recording.id}><strong className="mw-name" title={recording.title}>{recording.title}</strong><span>{recording.media_kind}{recording.media_kind==='image' && ` · ${recording.width} × ${recording.height}`} · {recording.source_available===false ? 'Source missing · Add files to reconnect · ' : ''}{recording.status === 'indexed' ? `${recording.passages} searchable passages` : recording.status === 'error' ? (recording.error || 'Needs attention · reselect a missing source or retry processing') : recording.status === 'pending' ? 'Added · waiting for processing' : recording.status}</span></div>)}{!visible.length && <p className="empty-small">{recordings.length ? 'No titles or statuses match.' : 'Choose recordings to begin.'}</p>}</div></section>
        <section className="archive-queue"><h3>Processing queue</h3><p className="queue-state" role="status">{job?.state === 'pausing' ? 'Pausing after the current recording' : job?.state}</p>{job?.phase && <p className="small muted">{job.phase}</p>}<p className="small">{state.pending_recordings ?? recordings.filter(r => r.status !== 'indexed').length} recordings awaiting processing</p><p className="small muted">Latest operation: {job?.completed || 0} of {job?.queued || 0} completed</p><progress aria-label="Completed recordings" value={job?.completed || 0} max={job?.queued || 1}/>
          {job?.error && <p className="error-message" role="alert">{job.error}</p>}
          {!desktop.readiness && <div className="processing-gate" role="status"><p>Added to library does not mean searchable. Start processing is unavailable: {packagesMissing ? 'local processing packages are missing. Open Processing setup first, then prepare model weights in Models.' : state.embedding_index?.reindex_required ? 'the search index needs an explicit reindex review.' : 'required models or inference destinations are not ready. Check Processing setup, then Models or Inference settings.'}</p>
          {onProcessingSetup && <button className="secondary-button" onClick={() => { setPanel(null); onProcessingSetup(); }}>Open Processing setup</button>}
          <button className="secondary-button" onClick={() => execute('desktop-models')}>Manage models</button><button className="secondary-button" onClick={() => execute('desktop-inference')}>Inference settings</button></div>}
          {desktop.readiness && (locked || downloading || desktop.importPreview || !state.pending_recordings) && <p className="small">Start processing is unavailable: {pending ? 'wait for the current action.' : locked ? 'a library job is already running.' : downloading ? 'wait for the model download.' : desktop.importPreview ? 'confirm or cancel the reviewed selection first.' : 'there are no queued sources. Choose files and add them to the library first.'}</p>}
          <div className="desktop-actions">{job?.state === 'processing' || job?.state === 'pausing' ? <button className="secondary-button" disabled={!!pending || job.state === 'pausing'} onClick={() => execute('desktop-process-pause')}>Pause after recording</button> : <button className="primary-button" disabled={locked || downloading || !desktop.readiness || !!desktop.importPreview || !(state.pending_recordings ?? recordings.filter(r => r.status !== 'indexed').length) && job?.state !== 'error' && job?.state !== 'paused'} onClick={() => execute(job?.state === 'paused' ? 'desktop-process-resume' : job?.state === 'error' ? 'desktop-process-retry' : 'desktop-process-start')}>{job?.state === 'paused' ? 'Resume processing' : job?.state === 'error' ? 'Retry processing' : 'Start processing'}</button>}</div>
          <p className="small muted">Pause stops at a safe recording boundary. Resume keeps completed work. If a source moved, add its new location using Add files.</p>
        </section></div>
        <div className="desktop-actions desktop-section-actions"><button className="secondary-button" onClick={() => execute('desktop-refresh')}>Refresh library</button><button className="secondary-button" disabled={locked || !!desktop.importPreview} onClick={() => execute('desktop-reindex')}>Review reindex</button><button className="secondary-button" disabled={!!pending} onClick={() => execute('desktop-export')}>Export catalogue and transcripts</button></div>
      </>}
      {state && panel === 'inference' && <form autoComplete="off" onSubmit={event => { event.preventDefault(); execute('desktop-save-inference'); }}>
        <p className="small muted desktop-intro">Recordings and the search index stay on this Mac. Choose where transcription, embeddings and answers run. MultiWell never switches destinations automatically.</p>
        <label className="desktop-field">Inference destination<select value={desktop.mode} onChange={event => desktop.editDraft(() => desktop.setMode(event.target.value as 'local' | 'remote'))}><option value="local">This Mac · local inference</option><option value="remote">Another machine · remote inference</option></select></label>
        {desktop.mode === 'local' ? <p className="inference-disclosure">Audio, sampled images and passages stay on this Mac during local inference. Models must be downloaded first. Saving local inference clears the worker address, so an unavailable worker cannot block recovery. A saved credential is kept unless you explicitly clear it.</p> : <>
          <label className="desktop-field">Worker URL<input type="url" placeholder="https://your-worker.example" autoComplete="off" spellCheck={false} value={desktop.url} onChange={event => desktop.editDraft(() => { desktop.setUrl(event.target.value); desktop.setConsent(false); })}/></label>
          <p className="small muted">Use a worker you control running the compatible MultiWell worker protocol. Public endpoints require HTTPS. HTTP is allowed only for trusted loopback, LAN or Tailscale addresses.</p>
          <label className="desktop-field">Worker credential<input type="password" autoComplete="new-password" spellCheck={false} value={desktop.token} placeholder={state.settings.remote_token_set ? 'Saved credential · leave blank to keep it' : 'Enter worker credential'} onChange={event => desktop.editDraft(() => { desktop.setToken(event.target.value); desktop.setClearToken(false); })}/></label>
          <p className="small muted">A blank field preserves the stored credential. Credentials are excluded from preferences, history and logs. Remote inference requires a worker credential.</p>
          <div className="inference-disclosure"><h3>What leaves this Mac</h3><p>Your worker may receive audio for transcription, sampled images for visual analysis, and queries and retrieved passages for embeddings and answers. Original files and the index remain here. Your worker handles transferred data under its own storage and privacy rules.</p><label><input type="checkbox" checked={desktop.consent} onChange={event => desktop.editDraft(() => desktop.setConsent(event.target.checked))}/>I consent to sending this data to the worker URL above.</label></div>
        </>}
        {(state.settings.remote_token_set || desktop.clearToken) && <><button type="button" className="secondary-button" aria-pressed={desktop.clearToken} onClick={() => execute('desktop-clear-credential')}>{desktop.clearToken ? 'Keep saved credential instead' : 'Clear saved credential on save'}</button>{desktop.clearToken && <p className="small muted">Saving will remove the stored credential. Choose local inference before saving, or keep the credential to use your remote worker.</p>}</>}
        {desktop.testResult && <div role={desktop.testResult.ok ? 'status' : 'alert'} className={desktop.testResult.ok ? 'desktop-notice' : 'error-message'}>{desktop.testResult.ok ? 'Connection verified. ' : 'Connection failed. '}{desktop.testResult.detail}{!desktop.testResult.ok && <p>Check the worker URL, credential and model compatibility, then test again, or switch to this Mac.</p>}</div>}
        {desktop.inferenceBusy && <p className="small muted">The current search or answer must finish before changing its inference destination.</p>}
        <div className="desktop-actions desktop-section-actions"><button className="secondary-button" type="button" disabled={!!pending || remoteCredentialMissing || desktop.mode === 'remote' && !desktop.consent} onClick={() => execute('desktop-test')}>Test connection</button><button type="submit" className="primary-button" disabled={locked || desktop.inferenceBusy || downloading || remoteCredentialMissing || desktop.mode === 'remote' && !desktop.consent}>Save inference settings</button>{desktop.mode === 'remote' && <button className="secondary-button" type="button" onClick={() => execute('desktop-local')}>Switch to this Mac</button>}</div>
        <p className="small muted">Running MultiWell {desktop.bridge.version} · Engine {state.version}. The saved destination is {state.settings.inference_mode === 'remote' ? 'your remote worker' : 'this Mac'}.</p>
      </form>}
    </div>
  </Modal>;
}

function RoleDestinations({state}:{state:DesktopState}) {
  if (!state.role_destinations) return null;
  return <section aria-label="Selected model destinations"><h3>Selected destinations</h3>{Object.entries(state.role_destinations).map(([role,route])=><p key={role}><strong>{role === 'embedding' ? 'Search embeddings' : role === 'transcription' ? 'Speech transcription' : 'Answers and generation'}: </strong>{route?.error || (route?.provider === 'local' ? 'Managed models on this Mac' : `${route?.provider === 'ollama' ? 'Ollama' : 'Matching worker'} · ${route?.url}${route?.model ? ` · ${route.model}` : ''}`)}{route?.provider !== 'local' && !route?.error && !route?.consent && ' · transfer consent required'}</p>)}</section>;
}
