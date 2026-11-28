// Keep a complete copy in a chosen vault and report only the engine's acknowledged progress.
import { useEffect, useState } from 'react';
import { CopySetup, CopySpace, copySize } from './keep-copy-layout';
import { AppWindow } from './app-window';
import type { FolderShell } from './folder-screen';
import { plural, vaultBridge, vaultRefusal, type CopyProgress, type VaultFolder, type VaultView } from './vault-api';
import './keep-copy.css';

const number = (value: number) => value.toLocaleString('en-GB');

export function KeepCopyScreen({ source, folder, vaults, shell, onBack, onOpen, hidden, onProgress, onRemoved }: {
  source: string; folder: VaultFolder; vaults: VaultView[]; shell: FolderShell; onBack: () => void;
  onOpen: (vault: string) => void; hidden: boolean; onProgress: (progress: CopyProgress | null) => void; onRemoved: (result: { cleanupPending?: true; detachedOnly?: true }) => void;
}) {
  const bridge = vaultBridge();
  const kept = !!folder.keptAt;
  const [checkEveryFile, setCheckEveryFile] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [plan, setPlan] = useState<{ total: number; needed: number; free: number; keptBytes?: number; needsReceiptRepair?: true } | null>(null);
  const [target, setTarget] = useState('');
  const [job, setJob] = useState<string | null>(null);
  const [progress, setProgress] = useState<CopyProgress | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    let live = true;
    const read = kept ? bridge?.keepCopyUpdatePlan : bridge?.keepCopyPlan;
    void read?.(source, folder.folderId).then(
      answer => { if (live) setPlan(answer); },
      failure => { if (live) setError(vaultRefusal(failure, 'MultiWell could not read the source folder.')); },
    );
    return () => {
      live = false;
      if (kept) void bridge?.keepCopyCancelPlan?.(source, folder.folderId).catch(() => {});
    };
  }, [bridge, source, folder.folderId, kept]);
  useEffect(() => {
    if (!job) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const answer = await bridge!.keepCopyStatus!(job);
        if (!live) return;
        setProgress(answer);
        onProgress(answer);
        if (answer.state === 'copying') timer = setTimeout(() => void poll(), 250);
      } catch (failure) {
        if (!live) return;
        setError(vaultRefusal(failure, 'MultiWell could not read the copy progress.'));
      }
    };
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, [bridge, job, onProgress]);
  useEffect(() => {
    if (!kept && !hidden && progress?.state === 'complete') onOpen(progress.vaultId);
  }, [hidden, kept, onOpen, progress]);
  const start = async () => {
    if (!bridge?.keepCopyStart || (kept && !bridge.keepCopyUpdate)) return;
    setError(''); setStarting(true); setPaused(false);
    try {
      const started = kept ? await bridge.keepCopyUpdate!(source, folder.folderId, checkEveryFile) : await bridge.keepCopyStart(source, folder.folderId, target || null);
      setJob(started.id);
      const initial: CopyProgress = { state: 'copying', files: 0, total: plan?.total ?? 0, bytes: 0, needed: plan?.needed ?? 0 };
      setProgress(initial); onProgress(initial);
    } catch (failure) { setError(vaultRefusal(failure, 'MultiWell could not start the copy.')); }
    finally { setStarting(false); }
  };
  const pause = async () => {
    if (!job) return;
    try { setPaused(true); await bridge!.keepCopyPause!(job); }
    catch (failure) { setPaused(false); setError(vaultRefusal(failure, 'MultiWell could not pause the copy.')); }
  };
  const remove = async () => {
    if (!bridge?.keepCopyRemove) return;
    setError(''); setRemoving(true);
    try {
      const result = await bridge.keepCopyRemove(source, folder.folderId);
      if (result.removed) onRemoved(result);
    } catch (failure) { setError(vaultRefusal(failure, 'MultiWell could not remove the copy.')); }
    finally { setRemoving(false); }
  };
  const insufficient = !!plan && plan.needed > plan.free;
  const action = kept ? 'Update the copy' : 'Keep a copy';
  const repairOnly = !!plan?.needsReceiptRepair && !plan.total && !checkEveryFile;
  const canUpdate = !!plan && (plan.total > 0 || repairOnly || (kept && checkEveryFile));
  const title = kept ? `${job ? 'Updating the' : 'Kept'} copy of ${folder.name}`
    : job ? `Keeping a copy of ${folder.name}` : `Keep a copy of ${folder.name} in MultiWell?`;
  const keptDate = folder.keptAt && new Date(folder.keptAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const destinations = vaults.filter(vault => vault.name.toLowerCase() !== 'my library');
  return <div className="mw-keep-window" hidden={hidden}>
    <AppWindow back={{ label: 'Back to the folder', onBack }} location={<h1>{job ? 'Working' : 'Keep a copy'}</h1>} find={null}
      bindings={shell.bindings} onPalette={shell.onPalette} onCheat={shell.onCheat} onSettings={shell.onSettings}>
      <section className="mw-keep-copy" aria-label={job ? 'Working' : 'Keep a copy'} data-keep-copy>
        {!job && <CopySetup title={title} bytes={kept ? plan?.keptBytes : plan?.needed}
          settings={() => void window.archiveDesktop?.openSettings?.('storage')}
          destination={!kept && <label>Keep in <select value={target} onChange={event => setTarget(event.target.value)}><option value="">My library</option>
            {destinations.map(vault => <option key={vault.vaultId} value={vault.vaultId}>{vault.name}</option>)}</select></label>}
          space={<>
            {kept && <p>A copy was kept on {keptDate}.</p>}
            {kept && plan?.keptBytes !== undefined && <p>The copy takes {copySize(plan.keptBytes)}.</p>}
            {kept && plan && <p role="status">{plan.total === 0 ? (repairOnly ? 'An interrupted update needs to be finished.' : 'No new or changed files.') : `${plural(plan.total, 'new or changed file')} to update.`}</p>}
            {plan ? <CopySpace needed={plan.needed} free={plan.free} verb={action} /> : !error && <p role="status">Checking the space this folder needs…</p>}
            {!kept && plan?.total === 0 && <p role="status">There are no supported files to copy.</p>}
          </>}
          actions={<>
            {kept && <label><input type="checkbox" checked={checkEveryFile} onChange={event => setCheckEveryFile(event.target.checked)} />Check every file</label>}
            <div className="pt-actions">
              {!kept && <button type="button" className="vs-btn" onClick={onBack}>Not now</button>}
              {kept && !plan && !error && bridge?.keepCopyCancelPlan && <button type="button" className="vs-btn"
                onClick={() => void bridge.keepCopyCancelPlan!(source, folder.folderId).catch(() => {})}>Cancel check</button>}
              <button type="button" className="vs-btn pri" disabled={!canUpdate || insufficient || starting || removing} onClick={() => void start()}>{repairOnly ? 'Finish the update' : action}</button>
              {kept && <button type="button" className="vs-btn" disabled={starting || removing} onClick={() => void remove()}>Remove the copy</button>}
            </div>
            {kept && <p className="kc-meta">Removing the copy leaves the originals where they are.</p>}
          </>}
        />}
        {job && <div className="kc-work"><h2 className="mw-name" title={title}>{title}</h2>
        {progress?.state === 'copying' && <>
          <p role="status">{number(progress.files)} of {number(progress.total)} files copied and verified. {copySize(progress.bytes)} copied.</p>
          <progress aria-label="Files copied and verified" max={progress.total || 1} value={progress.files} />
          <p>You can keep browsing while MultiWell is open.</p>
          <div className="pt-actions"><button type="button" className="vs-btn" disabled={paused} onClick={() => void pause()}>Pause</button>
            <button type="button" className="vs-btn" onClick={onBack}>Back to the folder</button></div>
        </>}
        {progress?.state === 'failed' && <>
          <p role="alert">{progress.detail}</p>
          <div className="pt-actions">
            <button type="button" className="vs-btn pri" disabled={starting || removing} onClick={() => void start()}>{paused ? 'Resume' : action}</button>
            {kept && <button type="button" className="vs-btn" disabled={starting || removing} onClick={() => void remove()}>Remove the copy</button>}
            <button type="button" className="vs-btn" onClick={onBack}>Back to the folder</button>
          </div>
        </>}
        {progress?.state === 'complete' && <>
          <p role="status">{kept ? 'The copy was checked.' : 'The copy was verified and kept.'}</p>
          {kept && <p>{progress.checkMode === 'every-file' ? 'Checked every file.' : 'Used the quick check for unchanged files.'}</p>}
          {!!progress.keptAside?.length && <>
            <p>MultiWell kept earlier versions under these names.</p>
            <ul>{progress.keptAside.map(name => <li key={name}><span className="mw-name" title={name}>{name}</span></li>)}</ul>
          </>}
          {kept && <div className="pt-actions"><button className="vs-btn pri" onClick={() => onOpen(progress.vaultId)}>Open the vault</button></div>}
        </>}
        </div>}
        {error && <p role="alert">{error}</p>}
      </section>
    </AppWindow>
  </div>;
}
