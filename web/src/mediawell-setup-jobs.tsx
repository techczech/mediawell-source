import { useState } from 'react';
import { AlertTriangle, Check, LoaderCircle, Pause, Play } from 'lucide-react';
import type { DesktopState } from './archive-desktop-api';
import { MODEL_STATUS_TEXT, ROLES, ROLE_TEXT, STATE_TEXT, approximate, componentState, exactBytes, formatBytes, groupsText, isRunning, type JobProgress } from './mediawell-setup-model';
import type { RuntimeSetup } from './mediawell-setup';

const stamp = (value: string | null) => { const date = value ? new Date(value) : null; return date && !Number.isNaN(date.getTime()) ? date.toLocaleString('en-GB') : ''; };

function Detail({ job }: { job: JobProgress }) {
  const { measured, installed, health } = job;
  return <>
    {job.components.length > 0 && <details className="mw-setup-details" open={isRunning(job)}>
      <summary>{job.components.length} package{job.components.length === 1 ? '' : 's'}</summary>
      <ul className="mw-setup-packages">{job.components.map(component => <li key={`${component.name}-${component.version}`}>
        <div><strong>{component.name}</strong> <small>{component.version}</small></div>
        <small>{formatBytes(component.bytes)} · {component.state === 'verified' ? `Verified${component.source === 'reused' ? ' · reused from a verified copy' : component.source === 'downloaded' ? ' · downloaded' : ''}` : componentState('absent', false)}</small>
      </li>)}</ul>
    </details>}
    {measured && <p className="small muted">Measured: {formatBytes(measured.expandedBytes.exact)} unpacked in {measured.files.toLocaleString('en-GB')} files; at most {formatBytes(measured.peakBytes.conservativeBound)} needed at once.{measured.unmeasured.length > 0 && ' Some parts could not be measured.'}</p>}
    {installed && <p className="small muted">Installed: {formatBytes(installed.regularBytes.exact)} ({exactBytes(installed.regularBytes.exact)}) in {installed.files.toLocaleString('en-GB')} files.{health && (health.ok ? ' The import check passed.' : ' The import check did not pass.')}</p>}
  </>;
}

function JobCard({ job, setup, blocked }: { job: JobProgress; setup: RuntimeSetup; blocked: string | null }) {
  const [confirm, setConfirm] = useState<'cancel' | 'discard' | null>(null);
  const running = isRunning(job), still = !!setup.busy;
  const { total, verified, bytes, verifiedBytes } = job.packages;
  const done = (confirm: 'cancel' | 'discard') => { setConfirm(null); void setup.remove(job, confirm); };
  return <article className={`mw-setup-job mw-setup-job-${job.state}`} aria-label={`${groupsText(job.groups)}: ${STATE_TEXT[job.state]}`}>
    <header><h4>{groupsText(job.groups)}</h4><span className="mw-setup-pill">{running && <LoaderCircle size={12} className="spin" />}{STATE_TEXT[job.state]}</span></header>
    {total > 0 && <>
      <progress aria-label={`${groupsText(job.groups)} packages verified`} value={verified} max={total} />
      <p className="small">{verified} of {total} packages verified{bytes !== null && verifiedBytes !== null ? ` · ${formatBytes(verifiedBytes)} of ${formatBytes(bytes)}` : ''}</p>
    </>}
    {job.reason && ['failed', 'interrupted', 'retained', 'paused'].includes(job.state) && <p role="alert" className="mw-setup-reason"><AlertTriangle size={14} />{job.reason}</p>}
    {job.state === 'verified' && <p className="small">These packages are installed, tested and verified, but not running yet. Switching restarts the library engine at a quiet moment; your library and originals are not changed. Packages are not models: processing is not ready yet.</p>}
    {job.state === 'retained' && job.retained.length > 0 && <details className="mw-setup-details" open><summary>{job.retained.length} item{job.retained.length === 1 ? '' : 's'} kept</summary>
      <p className="small">MediaWell did not create these or they changed, so it left them alone. Removing the preparation deletes only what MediaWell made.</p>
      <ul>{job.retained.map(name => <li key={name}><code>{name}</code></li>)}</ul></details>}
    <Detail job={job} />
    <div className="mw-setup-actions">
      {running && <button onClick={() => void setup.pause(job)}><Pause size={14} />Pause</button>}
      {['paused', 'interrupted', 'failed'].includes(job.state) && <button disabled={still} onClick={() => void setup.resume(job)}><Play size={14} />Resume</button>}
      {job.state === 'verified' && <button className="mw-setup-primary" disabled={still || !!blocked} onClick={() => void setup.activate(job)}>Switch to these packages</button>}
      {(running || job.state === 'paused') && confirm !== 'cancel' && <button disabled={still} onClick={() => setConfirm('cancel')}>Cancel preparation</button>}
      {['interrupted', 'failed', 'retained', 'verified'].includes(job.state) && confirm !== 'discard' && <button disabled={still} onClick={() => setConfirm('discard')}>Remove this preparation</button>}
    </div>
    {job.state === 'verified' && blocked && <p className="small muted" role="status">{blocked}</p>}
    {confirm && <div className="mw-setup-confirm" role="group" aria-label="Confirm removal">
      <p className="small">{confirm === 'cancel' ? 'Cancel and delete the packages downloaded so far? Your library and the running engine are not touched.' : 'Remove this preparation? Only files MediaWell made for it are deleted; anything else is kept.'}</p>
      <button disabled={still} onClick={() => done(confirm)}>{confirm === 'cancel' ? 'Cancel and delete' : 'Remove'}</button>
      <button onClick={() => setConfirm(null)}>Keep it</button>
    </div>}
    {job.updatedAt && <p className="small muted">Updated {stamp(job.updatedAt)}</p>}
  </article>;
}

export function SetupJobs({ setup, workBlock }: { setup: RuntimeSetup; workBlock: string | null }) {
  const text = setup.outcomeText;
  return <>
    {setup.jobs.length > 0 && <section className="mw-setup-jobs" aria-label="Preparations">
      <h3>Preparations</h3>
      {setup.jobs.map(job => job.state === 'active' ? null : <JobCard key={job.job} job={job} setup={setup} blocked={workBlock} />)}
    </section>}
    {setup.removal && <p role="status" className="small">{setup.removal.text}</p>}
    {text && setup.outcome && <section className={`mw-setup-outcome ${text.ok ? 'mw-setup-ok' : 'mw-setup-warn'}`} role="status" aria-label="Last switch">
      <h4>{text.ok ? <Check size={15} /> : <AlertTriangle size={15} />}{text.title}</h4>
      <p className="small">{text.body}</p>
      {['failed', 'recovered'].includes(setup.outcome.outcome) && setup.jobs.some(job => job.job === setup.outcome?.job && job.state === 'failed') && <p className="small muted">Choose Resume to check the kept preparation again. When it is verified, choose Switch to these packages.</p>}
      <small className="muted">{stamp(setup.outcome.at)}</small>
    </section>}
  </>;
}

/** Packages are not models and are never reported as processing readiness. */
export function SetupModels({ state, openModels, openSettings }: { state: DesktopState | null; openModels: () => void; openSettings: (section?: string) => void }) {
  const ready = state?.processing_ready;
  return <section className="mw-setup-models" aria-labelledby="mw-setup-models-title">
    <h3 id="mw-setup-models-title">Models and readiness</h3>
    <p className="small">Packages are the software. Models are separate downloads, each with its own licence. Preparing packages does not download a model and does not start processing.</p>
    {state ? <ul className="mw-setup-packages">
      {ROLES.map(role => {
        const model = state.models.find(item => item.id === role);
        return <li key={role}>
          <div><strong>{ROLE_TEXT[role].label}</strong> <small>{model?.name ?? 'Not listed by the engine'}</small></div>
          <small>{model ? `${MODEL_STATUS_TEXT[model.status] ?? model.status} · ${approximate(model.size_bytes || null)}${model.licence ? ` · Licence: ${model.licence}` : ''}` : 'The engine did not report this model.'}</small>
        </li>;
      })}
    </ul> : <p className="small muted">The engine has not reported its models yet.</p>}
    <p className="small" role="status">Processing readiness reported by the engine: {ready === undefined ? 'not reported' : ready ? 'ready' : 'not ready'}.</p>
    <div className="mw-setup-actions"><button onClick={openModels}>Open Models and licences</button><button onClick={() => openSettings('inference')}>Open inference Settings</button></div>
  </section>;
}
