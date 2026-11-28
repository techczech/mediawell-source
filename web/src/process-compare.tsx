// Sample comparison — choose before running (contract `compare`, states instructions, models and failed; C2, C3,
// C6). A task's sample tried with two candidates side by side on the same originals: each column has its own
// instruction and its own model from what this vault is offered. A try is the engine's own `sample` with explicit
// candidates (task_runner.sample: up to four, each with its own model; the same sample items across tries), so main
// asks before anything leaves this Mac (askSample) and Local only refuses as it does for any sample.
// Nothing here reaches the record. A candidate that failed on any sample item cannot be chosen. "Use chosen
// candidate" copies its model and instruction into the task view's draft, marked not saved; only Save there makes
// the task's new instruction version.
import { useEffect, useRef, useState } from 'react';
import type { ModelWork } from './models-session';
import type { ProcessView } from './process-worklist';
import type { Original } from './process-triage-queue';
import { SAMPLE_SIZE, eligibilityOf, requirementOf, type Requirement } from './process-task-view';
import { MW_NAMES, noun, taskBridge, unitOf, type Kind, type TaskBridge, type TaskSpec } from './tasks-api';
import { runGone, vaultRefusal } from './vault-api';
import './process-compare.css';

/** One column: a model and an instruction, as the engine's `clean_candidate` takes them. */
export type Candidate = { model: TaskSpec['model']; instruction: string };
type Sample = Awaited<ReturnType<TaskBridge['sampleResults']>>;
type Item = Sample['items'][number];
const ENDED = ['finished', 'stopped', 'refused'];
const LETTERS = ['A', 'B'] as const;
const keyOf = (model: Candidate['model']) => `${model.source}:${model.id}`;
const same = (a?: Candidate, b?: Candidate) => !!a && !!b && keyOf(a.model) === keyOf(b.model) && a.instruction.trim() === b.instruction.trim();
const copy = (candidate: Candidate): Candidate => ({ model: { source: candidate.model.source, id: candidate.model.id }, instruction: candidate.instruction });
const nameOf = (path: string) => path.split('/').pop() || path;
const OWN_ONLY = ['generation', 'embedding', 'transcription'];

/** Where a column's model runs, in the task view's words. */
const whereWords = (need: Requirement) => need.state === 'ready' ? need.where === 'this-mac' ? 'this Mac' : `leaves this Mac for ${need.provider ?? 'an external service'}`
  : need.state === 'unknown' ? 'checking this Mac…' : 'not usable yet';

function runWords(sample: Sample | null, running: boolean) {
  if (!sample) return 'Not tried yet.';
  const results = `${sample.done} of ${sample.total} results`;
  if (running) return `Trying the sample: ${results} so far.`;
  if (sample.state === 'finished') return `Sample finished: ${results}${sample.failed ? `, ${sample.failed} failed` : ''}.`;
  if (sample.state === 'stopped') return `Sample stopped: ${results}.${sample.reason ? ` ${sample.reason}` : ''}`;
  if (sample.state === 'refused') return sample.reason ?? 'The sample was refused.';
  if (sample.state === 'waiting') return `Waiting: ${sample.reason ?? 'the reason was not reported'}`;
  return `Sample ${sample.state}: ${results}.`;
}

/** The task a route compares: a saved one, or a starter's draft that trying saves first. */
function taskOf(view: ProcessView, work: ModelWork, made?: string) {
  const id = view.taskId ?? (view.starter ? work.view?.bound[view.starter] : undefined) ?? made;
  const task = id ? work.tasks.find(entry => entry.id === id) : undefined;
  const starter = !id && view.starter ? work.starters.find(entry => entry.id === view.starter) : undefined;
  const spec: TaskSpec | undefined = task ? { name: task.name, instruction: task.instruction, model: { ...task.model }, output: { kind: task.output.kind } as TaskSpec['output'], scope: task.scope, review: task.review, schedule: task.schedule }
    : starter?.spec ? structuredClone(starter.spec) : undefined;
  return { id: task?.id ?? made, task, spec };
}

export function CompareView({ vault, vaultName, work, view, go, back, original }: {
  vault: string; vaultName: string; work: ModelWork; view: ProcessView; go: (view: ProcessView) => void; back: () => void;
  original?: (path: string) => Original | null;
}) {
  const bridge = taskBridge();
  const [made, setMade] = useState<string>();
  const { id, task, spec } = taskOf(view, work, made);
  const [setups, setSetups] = useState<Candidate[] | null>(null);
  const [runId, setRunId] = useState(view.runId ?? null);
  const [sample, setSample] = useState<Sample | null>(null);
  const [at, setAt] = useState<string | null>(null);
  const [chosen, setChosen] = useState<number | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [said, setSaid] = useState('');
  const alive = useRef(true), locked = useRef(false), touched = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // The columns start as the task itself, and as the candidates of the sample shown, until the person changes one.
  const own: Candidate | null = spec ? { model: spec.model, instruction: spec.instruction } : null;
  useEffect(() => { if (!setups && own && !touched.current) setSetups([copy(own), copy(own)]); }, [!!own]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!sample || touched.current || !sample.candidates.length) return;
    const [first, second] = sample.candidates;
    setSetups([copy(first), copy(second ?? first)]);
  }, [sample?.runId]); // eslint-disable-line react-hooks/exhaustive-deps

  const running = !!sample && !ENDED.includes(sample.state);
  useEffect(() => {
    if (!bridge || !runId || sample?.runId === runId && !running) return;
    let current = true;
    const load = async () => {
      try { const value = await bridge.sampleResults(vault, runId); if (current) setSample(value); } catch (e) {
        if (!current) return;
        // A sample that is gone, or not this vault's, does not come back: stop asking and show none of its old results.
        if (runGone(e)) { setRunId(null); setSample(null); }
        setError(vaultRefusal(e, 'MultiWell could not read this sample.'));
      }
    };
    void load(); const timer = setInterval(() => void load(), 3000);
    return () => { current = false; clearInterval(timer); };
  }, [runId, vault, sample?.state]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (fn: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError(''); setSaid('');
    try { await fn(); } catch (e) { if (alive.current) setError(vaultRefusal(e, 'The sample could not be tried. Nothing was changed.')); }
    finally { locked.current = false; if (alive.current) { setBusy(false); void work.reload(); } }
  };

  if (!bridge || !spec || !setups) return <div className="pt-view"><div className="pt-actions"><p role="status">{!bridge ? 'Task work is unavailable in this window.' : view.taskId && work.loaded ? 'This task is no longer in this vault.' : 'Reading this task…'}</p><button type="button" onClick={back}>Back to worklist</button></div></div>;

  const scope = eligibilityOf(spec, work.loaded ? work.cover : null, work.offered);
  const size = scope.eligible ? Math.min(SAMPLE_SIZE, scope.eligible) : SAMPLE_SIZE;
  const paths = sample ? [...new Set(sample.items.map(item => item.path))] : [];
  const selected = at && paths.includes(at) ? at : paths[0] ?? null;
  const found = selected ? original?.(selected) ?? null : null;
  const kind = selected ? sample!.items.find(item => item.path === selected)?.kind as Kind | undefined : undefined;
  const needs = setups.map(setup => requirementOf(setup.model, work.models, work.offered));
  const models = [{ key: 'multiwell:generation', name: `${MW_NAMES.generation} · this Mac` },
    ...work.offered.filter(m => !(m.source === 'multiwell' && OWN_ONLY.includes(m.id))).map(m => ({ key: keyOf(m), name: `${m.name} · ${m.runs === 'this-mac' ? 'this Mac' : m.provider ?? m.runs}${m.issue ? ` · ${m.issue}` : ''}` }))];
  const secondLocal = work.offered.some(m => m.source === 'lmstudio' && m.runs === 'this-mac' && !m.issue && keyOf(m) !== keyOf(setups[0].model));

  const columns = setups.map((setup, n) => {
    const tried = sample?.candidates[n];
    const current = !!tried && same(tried, setup);
    const items = current ? sample!.items.filter(item => item.candidate === n) : [];
    const shown: Item | undefined = items.find(item => item.path === selected);
    const failed = items.filter(item => item.state === 'failed').length, done = items.filter(item => item.state === 'done').length;
    const pending = items.filter(item => item.state === 'pending').length;
    return { setup, tried, current, items, shown, failed, done, choosable: current && !failed && !pending && done > 0 };
  });
  const pick = chosen !== null && columns[chosen]?.choosable ? chosen : null;
  const twin = same(setups[0], setups[1]);
  const edit = (n: number, change: Partial<Candidate>) => { touched.current = true; setSetups(setups.map((setup, m) => m === n ? { ...setup, ...change } : setup)); };
  const ready = !busy && !running && setups.every(setup => setup.instruction.trim()) && !needs.some(need => need.state === 'needs') && scope.eligible !== 0;
  const leaves = needs.filter(need => need.state === 'ready' && need.where === 'leaves') as Extract<Requirement, { state: 'ready' }>[];

  const tryIt = () => act(async () => {
    let taskId = id;
    if (!taskId) { const row = await bridge.create(vault, spec); taskId = row.id; if (alive.current) setMade(row.id); }
    const answer = await bridge.sample(vault, taskId, (twin ? [setups[0]] : setups).map(copy));
    if (!alive.current) return;
    if (answer.cancelled) { setSaid('Nothing was sent, and the sample did not run.'); return; }
    if (answer.runId) { touched.current = false; setChosen(null); setSample(null); setRunId(answer.runId); }
  });
  const use = () => { if (pick === null || !id) return; go({ at: 'task', taskId: id, draft: { ...copy(columns[pick].setup), label: LETTERS[pick] } }); };
  const tryLabel = sample ? 'Try again on the same sample' : `Try on ${noun(size, scope.one, scope.many)}`;

  return <section className="pt-view pc" aria-label="Sample comparison">
    <div className="pt-actions"><h2>Sample comparison — choose before running</h2><button type="button" onClick={back}>Back to worklist</button></div>
    <p className="pc-task">{spec.name} · up to {noun(SAMPLE_SIZE, scope.one, scope.many)} from {scope.eligible === null ? 'this task’s scope' : `${noun(scope.eligible, scope.one, scope.many)} in ${vaultName}`}. Samples stay outside the record.</p>
    <div className="pc-source">
      <div className="pc-picture">{found?.previewUrl ? <img src={found.previewUrl} alt="" /> : <div className="pc-noimg">{selected ? 'No preview' : 'No sample yet'}</div>}</div>
      <div>
        <h3>Same original for both</h3>
        {selected ? <>
          <label>Sample<select data-sample value={selected} onChange={e => setAt(e.target.value)}>{paths.map(path => <option key={path} value={path}>{original?.(path)?.name ?? nameOf(path)}</option>)}</select></label>
          <p className="mw-name" title={found?.name ?? nameOf(selected)} data-sample-ref>{found?.name ?? nameOf(selected)} · original {kind ? unitOf([kind])[0] : 'item'}</p>
          <button type="button" className="vs-btn" disabled={!found} onClick={() => found?.open()}>Open full original</button>
          {!found && <small>This original is not listed in the connected folders right now.</small>}
        </> : <p>{running || runId ? 'Reading the sample…' : `Trying picks up to ${noun(size, scope.one, scope.many)} from this task’s scope. Both candidates see the same originals, and trying again keeps them.`}</p>}
      </div>
    </div>
    <div className="pc-head"><h3>Compare the candidates</h3><p className="pc-status" role="status">{runWords(sample, running)}</p></div>
    <div className="pc-compare">{columns.map((column, n) => {
      const letter = LETTERS[n], need = needs[n];
      const failedHere = column.shown?.state === 'failed';
      return <article key={n} className={`pc-col${pick === n ? ' on' : ''}`} data-column={letter} data-failed={column.current && column.failed > 0 ? '' : undefined}>
        <h4>Candidate {letter}</h4>
        <small data-model>{need.name} · {whereWords(need)}</small>
        <label>Instruction<textarea name={`instruction-${letter}`} value={column.setup.instruction} onChange={e => edit(n, { instruction: e.target.value })} /></label>
        <label>Model<select name={`model-${letter}`} value={keyOf(column.setup.model)} onChange={e => { const [source, ...rest] = e.target.value.split(':'); edit(n, { model: { source, id: rest.join(':') } }); }}>
          {!models.some(m => m.key === keyOf(column.setup.model)) && <option value={keyOf(column.setup.model)}>{need.name}</option>}
          {models.map(m => <option key={m.key} value={m.key}>{m.name}</option>)}
        </select></label>
        {need.state === 'needs' && <p className="pt-notice warn">{need.says}</p>}
        {!column.tried ? <p className="pc-out pc-none">{n === 1 && twin ? 'Same as A. Change its instruction or model to compare.' : 'Not tried yet.'}</p>
          : !column.current ? <p className="pc-out pc-none">Changed since this sample was tried. Try again to see this candidate.</p>
          : failedHere ? <p className="pt-notice warn pc-out" data-candidate-failed>Candidate failed on this original: {column.shown!.reason || 'no reason was reported.'}</p>
          : <p className="pc-out" data-candidate={letter}>{column.shown?.state === 'done' ? column.shown.result?.text ?? 'The model returned no text.' : column.shown?.state === 'pending' ? 'Waiting for this result…' : column.shown?.reason ?? 'No result for this original.'}</p>}
        {n === 1 && !secondLocal && <small data-no-second>No second local model is available: LM Studio lists none besides {needs[0].name} right now. Load one in LM Studio to compare models; a second instruction works with the same model.</small>}
        {column.current && column.failed > 0 && <small>Failed on {column.failed} of {noun(column.items.length, `sample ${scope.one}`, `sample ${scope.many}`)}; it cannot be chosen. Change its model or instruction and try again.</small>}
        <button type="button" className="vs-btn" aria-pressed={pick === n} disabled={!column.choosable} onClick={() => setChosen(n)}>Choose {letter}</button>
      </article>;
    })}</div>
    <p className="pc-status" data-choice-status>{pick === null ? 'No candidate chosen. Samples stay outside the record.'
      : `Selected candidate ${LETTERS[pick]}. Using it copies its model and instruction into the task draft; nothing is saved until you save the task. Samples stay outside the record.`}</p>
    {leaves.length > 0 && <p className="pc-status">Sample items leave this Mac for {[...new Set(leaves.map(need => need.provider ?? 'an external service'))].join(' and ')}; MultiWell asks before anything is sent.</p>}
    {!id && <small>Trying saves {spec.name} as a task first. Nothing runs on the whole vault.</small>}
    <div className="pt-actions">
      <button type="button" className={`vs-btn${pick === null ? ' pri' : ''}`} disabled={!ready} onClick={() => void tryIt()}>{tryLabel}</button>
      {running && <button type="button" className="vs-btn" onClick={() => void act(async () => { await bridge.stop(vault, sample!.runId); })}>Stop sample</button>}
      <button type="button" className={`vs-btn${pick === null ? '' : ' pri'}`} disabled={pick === null} onClick={use}>Use chosen candidate</button>
      <button type="button" className="vs-btn" onClick={() => go(id ? { at: 'task', taskId: id } : { at: 'task', starter: view.starter })}>Review full run</button>
    </div>
    {said && <p className="pt-notice" role="status">{said}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
