// The Process view `searchable` (contract `searchable`, states meaning, text, blocked and setup; C1, C2, C3, C6):
// two outcome cards, By meaning and Exact words, each saying what it reads and how much of the vault it covers now,
// beside the run review: scope, what is missing before search can find it, the model and where it runs, the time and
// whether content leaves this Mac. A job holding the worker goes to the blocker view; a missing requirement goes to
// the task view's needs. Every number is the engine's (`searchPlan`, `searchCoverage`, `coverage`); what it does not
// count is said to be not counted. Exact words need no run: they read what records and transcripts hold now.
import { useState } from 'react';
import type { ModelWork } from './models-session';
import type { ProcessView } from './process-worklist';
import { count, gigabytes, noun, taskBridge, timeWords, type SearchPlan } from './tasks-api';
import { SEARCH_TASK, TaskPreparation, preparationAvailable } from './task-preparation';
import { missingWords, wordsHeld } from './search-coverage';
import './search-coverage.css';

export type Finding = 'meaning' | 'text';
/** What stands in the way of Run, as separate facts: a job claims the worker, a requirement is missing, or the
 * worker cannot be confirmed. A failed read is unknown, whatever an earlier read said. */
export function searchableGate(work: Pick<ModelWork, 'plan' | 'planError' | 'models'>): { loading: boolean; unknown: boolean; claimed: boolean; setup: boolean } {
  const plan = work.plan;
  if (work.planError) return { loading: false, unknown: true, claimed: false, setup: false };
  if (!plan) return { loading: true, unknown: false, claimed: false, setup: false };
  const own = work.models.find(row => row.id === 'embedding');
  const needs = plan.model.status !== 'ready' || own?.packages_ready === false || !!plan.rebuild?.needed;
  const setup = !!plan.blocked && needs;
  return { loading: false, unknown: false, setup, claimed: !!plan.blocker || !!plan.queueable || (!!plan.blocked && !needs) };
}
/** "No" only when it is true: the vault is Local only, or the engine says the work runs on this Mac and sends nothing. */
export const staysOnMac = (localOnly: boolean, plan: Pick<SearchPlan, 'runs' | 'leaves'> | null) => localOnly || (!!plan && plan.runs === 'this-mac' && plan.leaves === false);
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function SearchableView({ vault, vaultName, localOnly, work, go, back, onExplore }: {
  /** The vault id: a preparation of Make searchable's packages is bound to this vault's own search task. */
  vault: string; vaultName: string; localOnly: boolean; work: ModelWork; go: (view: ProcessView) => void; back: () => void;
  /** Explore, opened on Exact words. */
  onExplore?: () => void;
}) {
  const [finding, setFinding] = useState<Finding>('meaning');
  const plan = work.plan;
  const gate = searchableGate(work);
  const total = plan?.coverage?.total ?? work.searched?.total ?? null;
  const items = plan?.items ?? total?.items;
  const missing = work.loaded ? missingWords(work.cover, work.view?.lines.find(line => line.task.id === work.view?.bound.describe)?.task.output.field ?? 'description') : [];
  const held = work.loaded ? wordsHeld(work.cover, work.searched) : null;
  /** The whole-vault task Make searchable runs: its task view names what it needs and prepares it. */
  const searchTask = plan?.searchRun?.taskId ?? work.tasks.find(task => task.output.kind === 'embedding' && task.scope.type === 'vault')?.id;
  const review = () => searchTask ? go({ at: 'task', taskId: searchTask }) : void window.archiveDesktop?.openSettings?.('models');
  // `searchable:setup`: the search model's packages are missing, so they are prepared for this vault's search task,
  // which is saved first if it has never been (saving runs nothing). Model files stay with Settings → Models.
  const packages = work.models.find(row => row.id === 'embedding')?.packages_ready === false && preparationAvailable();
  const saveSearchTask = async () => { if (searchTask) return { id: searchTask }; const created = await taskBridge()!.create(vault, SEARCH_TASK); void work.reload(); return created; };
  const meaning = finding === 'meaning';
  const ready = plan?.model.status === 'ready';
  const leaves = meaning ? staysOnMac(localOnly, plan) : true;   // exact words are read by the engine on this Mac, with no model
  const scope = `${vaultName}${items !== undefined ? ` · ${noun(items, 'item')} to check` : ''}${!meaning && missing.length ? `; ${missing.join('; ')}` : ''}`;

  return <section className="pt-view pt-searchable" aria-label="Make searchable" data-finding={finding}>
    <div className="pt-actions"><h2>Make searchable — words or meaning</h2><button type="button" onClick={back}>Back to worklist</button></div>
    <div className="pt-work">
      <section className="pt-list" aria-label="What should finding mean?">
        <h3>What should finding mean?</h3>
        <div className="fo-seg" role="group" aria-label="Way of finding">
          <button type="button" aria-pressed={meaning} onClick={() => setFinding('meaning')}>By meaning</button>
          <button type="button" aria-pressed={!meaning} onClick={() => setFinding('text')}>Exact words</button>
        </div>
        <div className="pt-search-cards">
          <article className="pt-search-card" data-card="meaning" aria-current={meaning}>
            <small>By meaning</small>
            <b>Find related ideas across media</b>
            <span>Uses extracted document text, pictures, sampled video frames and transcripts. Finding spoken words requires a transcript.</span>
            <span data-coverage>{total ? `Current coverage: ${count(total.embedded)} of ${noun(total.items, 'item')}.` : 'Current coverage: not read yet.'}</span>
          </article>
          <article className="pt-search-card" data-card="text" aria-current={!meaning}>
            <small>Exact words</small>
            <b>Find words in the record</b>
            <span>Literal text inside readable records and transcripts. File names are a separate mode in Explore.</span>
            <span data-coverage>{held ? held.fields : 'Record text: not read yet.'}</span>
            <span data-coverage>{held ? held.inside : 'Text inside items: not counted yet.'}</span>
          </article>
        </div>
      </section>
      <aside className="pt-next" aria-label="Run review">
        <h3>Run review</h3>
        <dl>
          <dt>Scope</dt><dd data-review="scope">{scope}</dd>
          <dt>Model</dt><dd data-review="model">
            {!meaning ? 'None: exact words need no model' : plan ? `${plan.model.name} · ${plan.runs !== 'this-mac' ? plan.runs : ready ? 'on this Mac' : 'not on this Mac yet'}` : 'Not read yet'}
            {meaning && plan && plan.model.downloadBytes > 0 && <> · About {gigabytes(plan.model.downloadBytes)} to download</>}
          </dd>
          <dt>Time</dt><dd data-review="time">{meaning ? capital(timeWords(plan?.time)) : 'Nothing to run: the words are read as the records hold them now'}</dd>
          <dt>Content leaves this Mac</dt><dd data-review="leaves">{leaves ? 'No' : 'Not confirmed: a run that would send anything asks first'}</dd>
        </dl>
        {meaning ? <>
          {gate.loading && <p role="status">Reading the search plan…</p>}
          {gate.claimed && <div className="pt-notice warn" data-gate="blocked"><p>A job claims the worker. {plan?.blocked ?? ''}</p><button type="button" className="vs-btn" onClick={() => go({ at: 'blocker' })}>Show which job</button></div>}
          {gate.setup && <div className="pt-notice warn" data-gate="setup"><p>Required processing is unavailable. {plan?.blocked}</p>
            {!ready && plan?.model.status !== 'downloading'
              ? <button type="button" className="vs-btn" onClick={() => void window.archiveDesktop?.openSettings?.('models')}>Get the search model in Settings…</button>
              : !packages && <button type="button" className="vs-btn" onClick={review}>Review requirement</button>}
            <TaskPreparation vault={vault} taskId={searchTask ?? null} needed={packages} changed={false} save={saveSearchTask} onActivated={() => void work.reload()} /></div>}
          {gate.unknown && <div className="pt-notice warn" data-gate="unknown"><p role="alert">{work.planError}</p><button type="button" className="vs-btn" onClick={() => go({ at: 'blocker' })}>Check current worker status</button></div>}
          <div className="pt-actions">
            <button type="button" className="vs-btn pri" disabled={!plan || gate.unknown || !!plan.blocked || !ready || !!work.busy} onClick={() => void work.makeSearchable()}>Run reviewed work</button>
          </div>
        </> : <>
          <p>Exact words are found in what the records and transcripts hold now. To cover more, describe pictures or transcribe recordings first.</p>
          <div className="pt-actions"><button type="button" className="vs-btn pri" disabled={!onExplore} onClick={() => onExplore?.()}>Explore exact words</button></div>
        </>}
      </aside>
    </div>
  </section>;
}
