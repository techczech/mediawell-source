// Define the work — say what you need (contract `task`, states ready, needs and saved; C2, C3, C6). The main column
// is the outcome: its purpose, the instruction, what it works on, the output and the review setting, with a bounded
// sample, Save for later and Run. The model, its inputs and where it runs are secondary facts beside it.
// A model already usable on this Mac is used as it is, with no setup step. A model that is not usable yet names the
// concrete requirement and links to the existing Settings models action; it never states a download size or a time.
// Saving creates or edits the task and nothing else: no sample and no run. Proposals are reviewed in triage.
// When MultiWell's own model is on this Mac but the packages that run it are not, the task offers to prepare exactly
// those packages for this saved task (task-preparation.tsx): the plan's exact bytes, an acknowledgement, then Use.
// After that it offers Run and never runs on its own; a run that was waiting carries on through Run.
import { useEffect, useRef, useState } from 'react';
import type { ModelWork } from './models-session';
import type { ProcessView } from './process-worklist';
import { ALL_KINDS, MW_NAMES, count, pageQuestionAction, isSpeechModel, kindOfPath, kindsOfScope, noun, suffix, taskBridge, unitOf, type Coverage, type DesktopModelRow, type Kind, type OfferedModel, type RunAnswer, type TaskBridge, type TaskRow, type TaskSpec } from './tasks-api';
import { runGone, vaultRefusal } from './vault-api';
import { TaskPreparation, preparationAvailable } from './task-preparation';
import { ReadTextModelPicker } from './read-text-model-picker';
import { RecognitionSample, useReadTextCommands, type RecognitionSampleSource, type SamplePicture } from './recognition-sample';
import type { Command } from './session-types';
import type { Original } from './process-triage-queue';
import './process-task-view.css';

/** rag_worker/task_scope.SAMPLE_SIZE: a sample is never more than this many items. */
export const SAMPLE_SIZE = 5;
/** What MultiWell's own generation model reads, and the picture types it takes (rag_worker/task_models
 * READS_PICTURES and LOCAL_PICTURES), for when the engine's own offer has not been read. HEIC and HEIF are
 * describable wherever /usr/bin/sips exists, which is every Mac. */
const RECOGNITION_READS: Kind[] = ['image', 'pdf'];
const OWN_READS: Kind[] = ['text', 'document', 'pdf', 'image', 'video'];
const OWN_PICTURES = ['.jpg', '.jpeg', '.png', '.gif', '.tif', '.tiff', '.webp', '.heic', '.heif'];
const SPEECH_READS: Kind[] = ['audio', 'video'];
const OUTPUT_WORDS: Record<string, string> = { description: 'Description', read_text: 'Read text', tags: 'Suggested category tags', transcript: 'Transcript', match: 'Matches', embedding: 'Search vectors' };
const listWords = (words: string[]) => words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

// ---- what the task needs, from the engine's own model state ----
/** Whether the chosen model can be used now. `needs` names the requirement in the engine's words where it gave
 * them; `unknown` is before the model state has been read. Nothing here has a size or a time. */
export type Requirement =
  | { state: 'ready'; name: string; where: 'this-mac' | 'leaves'; provider: string | null }
  | { state: 'needs'; name: string; says: string }
  | { state: 'unknown'; name: string };
export function requirementOf(model: TaskSpec['model'], models: DesktopModelRow[], offered: OfferedModel[]): Requirement {
  const offer = offered.find(entry => entry.source === model.source && entry.id === model.id);
  if (model.source === 'multiwell') {
    const row = models.find(entry => entry.id === model.id);
    const name = MW_NAMES[model.id] ?? row?.name ?? model.id;
    if (offer?.issue) return { state: 'needs', name, says: offer.issue };
    if (!row) return offer ? { state: 'ready', name, where: 'this-mac', provider: null } : { state: 'unknown', name };
    if (row.status === 'downloading') return { state: 'needs', name, says: `${name} is still downloading to this Mac.` };
    if (row.status !== 'ready') return { state: 'needs', name, says: `${name} is not on this Mac yet.` };
    if (row.packages_ready === false) return { state: 'needs', name, says: `${name} is on this Mac, but the processing packages that run it are not ready${row.package_detail ? `: ${row.package_detail}` : ''}.` };
    return { state: 'ready', name, where: 'this-mac', provider: null };
  }
  if (!offer && model.source === 'transkribus') return { state: 'needs', name: 'Transkribus model unavailable', says: 'Check the recognition API in Settings and that this vault allows remote models, then choose an offered model again.' };
  if (!offer && model.source === 'polyscriptor') return { state: 'needs', name: 'Polyscriptor model unavailable', says: 'Check the engine server in Settings, then choose an offered model again.' };
  if (!offer) return { state: 'needs', name: model.id, says: model.source === 'lmstudio' ? `LM Studio does not list ${model.id} right now.` : `${model.id} is not offered to this vault right now.` };
  if (offer.issue) return { state: 'needs', name: offer.name, says: offer.issue };
  return { state: 'ready', name: offer.name, where: offer.runs === 'this-mac' ? 'this-mac' : 'leaves', provider: offer.provider };
}

// ---- what the task works on ----
/** `captured`: the originals the scope is taken from (the vault's, or a selection's paths); `eligible`: those of the
 * scope's kinds this model can read. Counted from the record's coverage, or from the kinds of a selection's paths;
 * null when this window cannot count them (a folder or tag scope). */
export type Eligibility = { captured: number | null; eligible: number | null; kinds: Kind[]; one: string; many: string };
export function eligibilityOf(spec: TaskSpec, cover: Coverage | null, offered: OfferedModel[]): Eligibility {
  const offer = offered.find(entry => entry.source === spec.model.source && entry.id === spec.model.id);
  const own = spec.model.source === 'multiwell';
  const reads: Kind[] = spec.output.kind === 'read_text' ? RECOGNITION_READS : offer?.reads ?? (isSpeechModel(spec.model) ? SPEECH_READS : own ? OWN_READS : ALL_KINDS);
  const scope = spec.scope as { type: string; path?: unknown; paths?: unknown };
  const items = (kinds: Kind[]) => kinds.reduce((sum, kind) => sum + (cover?.kinds[kind]?.items ?? 0), 0);
  let captured: number | null = null, eligible: number | null = null, kinds: Kind[] = [];
  if (scope.type === 'item' && typeof scope.path === 'string') {
    const kind = kindOfPath(scope.path);
    captured = 1; eligible = kind && reads.includes(kind) ? 1 : 0; kinds = eligible && kind ? [kind] : [];
  } else if (scope.type === 'selection' && Array.isArray(scope.paths)) {
    const paths = scope.paths.filter((path): path is string => typeof path === 'string');
    const usable = paths.filter(path => { const kind = kindOfPath(path); return !!kind && reads.includes(kind) && (kind !== 'image' || !own || OWN_PICTURES.includes(suffix(path))); });
    captured = paths.length; eligible = usable.length; kinds = [...new Set(usable.map(path => kindOfPath(path)!))];
  } else {
    const scoped = kindsOfScope(spec.scope);
    if (scoped) { kinds = scoped.filter(kind => reads.includes(kind)); if (cover) { captured = items(ALL_KINDS); eligible = items(kinds); } }
  }
  const [one, many] = kinds.length ? unitOf(kinds) : ['item', 'items'];
  return { captured, eligible, kinds, one, many };
}

// ---- the task a route opens ----
type Choice = { task?: TaskRow; spec: TaskSpec };
const specOf = (task: TaskRow): TaskSpec => ({ name: task.name, instruction: task.instruction, model: { ...task.model }, output: { ...task.output } as TaskSpec['output'], scope: structuredClone(task.scope), review: task.review, schedule: task.schedule });
const newSpec = (): TaskSpec => ({ name: 'New task', instruction: '', model: { source: 'multiwell', id: 'generation' }, output: { kind: 'description' }, scope: { type: 'vault' }, review: true, schedule: 'manual' });
/** A saved task, a starter's draft, or a new task. */
function choiceOf(view: ProcessView, work: ModelWork): Choice | null {
  const id = view.taskId ?? (view.starter ? work.view?.bound[view.starter] : undefined);
  const task = id ? work.tasks.find(entry => entry.id === id) : undefined;
  if (task) return { task, spec: specOf(task) };
  if (view.taskId) return null;
  const starter = view.starter ? work.starters.find(entry => entry.id === view.starter) : undefined;
  return starter?.spec ? { spec: structuredClone(starter.spec) } : { spec: newSpec() };
}

/** The task view of the Process place. Keyed by the route, so a draft keeps its form (and its sample) when saving
 * it makes it a saved task. */
export function TaskView({ localOnlyLocked, vault, vaultName, work, view, go, back, onScope, original, pictures, onCommands }: { onCommands?: (commands: Command[]) => void; localOnlyLocked?: boolean; vault: string; vaultName: string; work: ModelWork; view: ProcessView; go: (view: ProcessView) => void; back: () => void;
  /** Change scope of a selection scope: Choose files in the Files place, with the form as it is. */
  onScope?: (view: ProcessView) => void; original?: (path: string) => Original | null; pictures?: SamplePicture[] }) {
  const choice = choiceOf(view, work);
  const key = view.taskId ? `task:${view.taskId}` : view.starter ? `starter:${view.starter}` : 'new';
  if (!choice) return <div className="pt-view"><div className="pt-actions"><p role="status">{work.loaded ? 'This task is no longer in this vault.' : 'Reading this task…'}</p><button type="button" onClick={back}>Back to worklist</button></div></div>;
  // Confirmed in Choose files: the form opens with that selection, unsaved; what was typed before Change scope is kept.
  const start = view.scope || view.edits ? { ...(view.edits ?? choice.spec), ...(view.scope ? { scope: view.scope } : {}) } : undefined;
  return <TaskForm onCommands={onCommands} fixedOutput={view.starter === 'scans' && !choice.task} localOnlyLocked={localOnlyLocked} key={key} vault={vault} vaultName={vaultName} choice={choice} start={start} draft={choice.task ? view.draft : undefined} work={work} go={go} back={back} original={original} pictures={pictures}
    onScope={onScope ? spec => onScope({ ...view, scope: undefined, edits: spec }) : undefined} />;
}

type Sample = Awaited<ReturnType<TaskBridge['sampleResults']>>;
function TaskForm({ fixedOutput, localOnlyLocked, vault, vaultName, choice, start, draft, work, go, back, onScope, original, pictures = [], onCommands }: { onCommands?: (commands: Command[]) => void; fixedOutput?: boolean; localOnlyLocked?: boolean; vault: string; vaultName: string; choice: Choice; start?: TaskSpec; draft?: ProcessView['draft']; work: ModelWork; go: (view: ProcessView) => void; back: () => void; onScope?: (spec: TaskSpec) => void; original?: (path: string) => Original | null; pictures?: SamplePicture[] }) {
  const bridge = taskBridge()!;
  // A candidate chosen in the sample comparison is only in this draft until Save makes it the new instruction version.
  const initial = start ?? choice.spec;
  const [spec, setSpec] = useState(draft ? { ...initial, model: { ...draft.model }, instruction: draft.instruction } : initial), [saved, setSaved] = useState(choice.task);
  const [savedSpec, setSavedSpec] = useState<TaskSpec | undefined>(choice.task ? choice.spec : undefined);
  const chosenPaths = start?.scope.type === 'selection' && Array.isArray(start.scope.paths) ? start.scope.paths.length : 0;
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [said, setSaid] = useState(chosenPaths ? `Works on ${noun(chosenPaths, 'chosen original')}. Not saved; nothing has run.` : '');
  const [scoping, setScoping] = useState(false);
  const [samplePath, setSamplePath] = useState('');
  const [samplePage, setSamplePage] = useState('1');
  const [sample, setSample] = useState<Sample | null>(null);
  const [readingSample, setReadingSample] = useState<{ target: RecognitionSampleSource; primary: TaskSpec['model']; task: TaskRow } | null>(null);
  const [chosenReading, setChosenReading] = useState<TaskSpec['model'] | null>(null);
  const [declined, setDeclined] = useState<{ model: TaskSpec['model']; reason?: string } | null>(null);
  const [pageRunAnswer, setPageRunAnswer] = useState<RunAnswer | null>(null);
  const [sampleId, setSampleId] = useState<string | null>(null), [alternative, setAlternative] = useState('');
  const alive = useRef(true), locked = useRef(false);
  const comparisonRun = useRef<string | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const id = comparisonRun.current;
      comparisonRun.current = null;
      if (id) void bridge.stop(vault, id).catch(() => {});
    };
  }, [bridge, vault]);
  const act = async (fn: () => Promise<void>, refresh = true) => {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError(''); setSaid('');
    try { await fn(); } catch (e) { if (alive.current) setError(e instanceof Error ? e.message : 'The task could not be changed.'); }
    finally { locked.current = false; if (alive.current) { setBusy(false); if (refresh) void work.reload(); } }
  };
  useEffect(() => {
    if (!sampleId || sample?.runId === sampleId && ['finished', 'stopped', 'refused'].includes(sample.state)) return;
    let current = true;
    const load = async () => {
      try {
        const value = await bridge.sampleResults(vault, sampleId);
        if (current) {
          setSample(value);
          // A lost endQuestion reply can leave an inert ask in the engine.
          if (value.state !== 'asking' && value.state !== 'preparing') setDeclined(null);
        }
      } catch (e) {
        if (!current) return;
        // A sample that is gone, or not this vault's, does not come back: stop asking and show none of its old results.
        if (runGone(e)) { setSampleId(null); setSample(null); }
        setError(vaultRefusal(e, 'MultiWell could not read this sample.'));
      }
    };
    void load(); const timer = setInterval(() => void load(), 3000);
    return () => { current = false; clearInterval(timer); };
  }, [sampleId, vault, sample?.state]); // eslint-disable-line react-hooks/exhaustive-deps

  const recognition = spec.output.kind === 'read_text';
  const currentSpec = spec;
  const readScope = spec.scope as {type: string; path?: unknown; paths?: unknown; pages?: unknown; kinds?: Kind[]};
  const pdfs = pictures.filter(row => kindOfPath(row.path) === 'pdf');
  const selectedPages = Array.isArray(readScope.pages) ? readScope.pages as number[] : null;
  const sampleOptions = recognition ? pictures.filter(row => {
    const kind = kindOfPath(row.path);
    if (readScope.type === 'item') return row.path === readScope.path;
    if (readScope.type === 'selection') return Array.isArray(readScope.paths) && readScope.paths.includes(row.path);
    if (readScope.type === 'folder' && typeof readScope.path === 'string') return row.path.startsWith(readScope.path + '/');
    return kind != null && (kindsOfScope(spec.scope)?.includes(kind) ?? true);
  }) : [];
  const sampleName = (path: string) => path.split('/').pop() ?? path;
  const sampleSource = sampleOptions.find(row => row.path === samplePath) ?? sampleOptions[0];
  const sampleIsPdf = kindOfPath(sampleSource?.path ?? '') === 'pdf';
  const pageNumber = selectedPages ? selectedPages.find(page => page === Number(samplePage)) ?? selectedPages[0] : Number(samplePage);
  const sampleTarget = sampleSource && (!sampleIsPdf || (Number.isInteger(pageNumber) && pageNumber >= 1 && pageNumber <= 10_000))
    ? { path: sampleSource.path, ...(sampleIsPdf ? { page: pageNumber } : {}) } : undefined;
  const readingScope = readScope.type === 'kind' && Array.isArray(readScope.kinds)
    ? readScope.kinds.length > 1 ? 'both' : readScope.kinds[0] : readScope.type === 'vault' ? 'both' : selectedPages ? 'pdf-page' : 'saved';
  const dirty = !saved || JSON.stringify(currentSpec) !== JSON.stringify(savedSpec);
  const persist = async () => {
    const value = saved ? dirty ? await bridge.edit(vault, saved.id, currentSpec) : saved : await bridge.create(vault, currentSpec);
    if (alive.current) { setSaved(value); setSavedSpec(currentSpec); } return value;
  };
  const eligibleModels = work.offered.filter(model => recognition
    ? model.outputs?.includes('read_text') && ['this-mac', 'leaves-this-mac'].includes(model.runs)
    : !model.outputs || model.outputs.includes(spec.output.kind));
  const eligibleOffer = eligibleModels.find(model => model.source === spec.model.source && model.id === spec.model.id);
  const isSavedModel = spec.model.source === saved?.model.source && spec.model.id === saved?.model.id;
  const withheldModel = work.withheld.find(model => model.source === spec.model.source && model.id === spec.model.id);
  const missingConnection = isSavedModel && !eligibleOffer && saved?.modelLabel === null &&
    ['polyscriptor', 'transkribus'].includes(spec.model.source);
  const need = requirementOf(spec.model, work.models, work.offered);
  // Packages are what this view can prepare; model files keep their own licence and download in Settings.
  const packagesNeeded = need.state === 'needs' && (recognition ? eligibleOffer?.packages_ready === false
    : spec.model.source === 'multiwell' && work.models.find(entry => entry.id === spec.model.id)?.packages_ready === false);
  const canPrepare = packagesNeeded && preparationAvailable();
  const lastRun = saved ? work.tasks.find(entry => entry.id === saved.id)?.lastRun ?? null : null;
  /** Saves the form as the task for a preparation review, under the same lock as every other change. Runs nothing. */
  const saveForPreparation = async () => {
    if (locked.current) throw new Error('Wait for the task to finish saving.');
    locked.current = true; setBusy(true);
    try { return await persist(); } finally { locked.current = false; if (alive.current) { setBusy(false); void work.reload(); } }
  };
  const scope = eligibilityOf(currentSpec, work.loaded ? work.cover : null, work.offered);
  const blocked = (recognition && (!eligibleOffer || !!withheldModel)) || need.state === 'needs' || isSpeechModel(spec.model) && need.state === 'unknown';
  const nothing = scope.eligible === 0;
  const named = scope.eligible === null ? null : noun(scope.eligible, scope.one, scope.many);
  const tryLabel = recognition ? 'Try on a sample' : `Try on ${scope.eligible ? noun(Math.min(SAMPLE_SIZE, scope.eligible), scope.one, scope.many) : SAMPLE_SIZE}`;
  const runLabel = spec.review ? `Run on reviewed ${scope.many}` : `Run on ${named ?? scope.many}`;
  const readRunLabel = selectedPages?.length === 1 && typeof readScope.path === 'string'
    ? `Run on page ${selectedPages[0]} of ${sampleName(readScope.path)}`
    : scope.eligible == null ? 'Run on this scope'
      : `Run on ${count(scope.eligible)} ${scope.kinds.length > 1 ? 'pictures and PDFs'
        : scope.kinds.includes('pdf') ? scope.eligible === 1 ? 'PDF' : 'PDFs'
          : scope.eligible === 1 ? 'picture' : 'pictures'}`;
  const waiting = saved ? scope.kinds.reduce((sum, kind) => sum + (work.cover.kinds[kind]?.waitingBy?.[saved.id] ?? 0), 0) : 0;
  const validScope = !selectedPages || selectedPages.every(page => Number.isInteger(page) && page >= 1 && page <= 10_000);
  const ready = validScope && !busy && (recognition ? !!spec.model.id : !!spec.instruction.trim()) && !!spec.name.trim();
  const candidates = !recognition && alternative.trim() ? [{ model: spec.model, instruction: spec.instruction }, { model: spec.model, instruction: alternative }] : undefined;
  const speech = isSpeechModel(spec.model);
  const scopeKinds = spec.scope.type === 'kind' ? spec.scope.kinds as Kind[] : [];
  const scopeValue = speech && scopeKinds.length > 1 ? 'recordings' : scopeKinds[0] ?? (spec.scope.type === 'vault' ? 'vault' : 'captured');
  const outputKind = spec.output.kind;
  const changeOutput = (kind: 'description' | 'tags' | 'read_text') => {
    if (kind === 'read_text') {
      const selected = ['selection', 'item'].includes(spec.scope.type);
      setSpec({ ...spec, output: { kind }, model: { source: '', id: '' }, review: true, schedule: 'manual',
        scope: selected ? spec.scope : { type: 'kind', kinds: ['image'] } });
    } else {
      setSpec({ ...spec, output: { kind }, model: recognition ? { source: 'multiwell', id: 'generation' } : spec.model });
    }
  };
  const trySample = () => void act(async () => {
    const task = await persist();
    if (!alive.current) return;
    setSample(null);
    setSampleId(null);
    const started = await bridge.sample(vault, task.id, candidates, recognition && sampleTarget ? { ...sampleTarget, compare: true } : undefined);
    if (!started.runId) return;
    if (!alive.current) {
      if (recognition) await bridge.stop(vault, started.runId);
      return;
    }
    if (recognition && sampleTarget) {
      comparisonRun.current = started.runId;
      setChosenReading(null);
      setDeclined(started.cancelled ? { model: task.model, reason: started.reason ?? undefined } : null);
      setPageRunAnswer(null);
      setReadingSample({ target: sampleTarget, primary: task.model, task });
    }
    setSampleId(started.runId);
  });

  const reviewReadings = (taskId: string) => go({ at: 'triage', taskId });
  useReadTextCommands(readingSample ? undefined : onCommands, {
    'read-text-try-sample': recognition && !readingSample && ready && !blocked && !nothing && !!sampleTarget && trySample,
    'read-text-review': recognition && !readingSample && !!saved && (() => reviewReadings(saved.id)),
  });

  if (readingSample) {
    const pending = !!sampleId && (!sample || ['preparing', 'asking', 'starting', 'running', 'queued', 'waiting'].includes(sample.state));
    return <RecognitionSample onCommands={onCommands} sample={sample} target={readingSample.target} primary={readingSample.primary}
      original={original} offers={eligibleModels} selected={chosenReading} busy={busy} pending={pending} declinedModel={declined?.model ?? null} declinedReason={declined?.reason} pageRunNotice={pageRunAnswer?.reason} error={error}
      choose={model => { setPageRunAnswer(null); setChosenReading(model); setSpec(current => ({ ...current, model })); }}
      compare={model => void act(async () => {
        if (!sampleId) return;
        const { task } = readingSample;
        const started = await bridge.sample(vault, task.id, [{ model, instruction: task.instruction }], { compareRunId: sampleId });
        if (!alive.current) return;
        const same = (a: TaskSpec['model'], b: TaskSpec['model']) => a.source === b.source && a.id === b.id;
        if (!same(model, readingSample.primary) && chosenReading && !same(chosenReading, readingSample.primary)) {
          setChosenReading(null);
          setSpec(current => ({ ...current, model: readingSample.primary }));
        }
        setDeclined(started.cancelled ? { model, reason: started.reason ?? undefined } : null);
        const updated = await bridge.sampleResults(vault, sampleId);
        if (alive.current) {
          setSample(updated);
          if (!started.timedOut || updated.items.some(item => item.reason === started.reason)) setDeclined(null);
        }
      })}
      back={() => void act(async () => {
        if (sampleId) await bridge.stop(vault, sampleId);
        if (alive.current) {
          comparisonRun.current = null;
          setReadingSample(null);
          setSampleId(null);
          setSample(null);
          if (chosenReading) {
            const name = eligibleModels.find(model => model.source === chosenReading.source && model.id === chosenReading.id)?.name;
            if (name) setSaid(`This task now uses ${name}. Not saved yet.`);
          }
        }
      }, false)}
      stop={() => void act(async () => {
        if (!sampleId) return;
        await bridge.stop(vault, sampleId, true);
        const stopped = await bridge.sampleResults(vault, sampleId);
        if (alive.current) setSample(stopped);
      }, false)}
      run={() => void act(async () => {
        if (!sampleId || !chosenReading) return;
        const task = await persist();
        if (!alive.current) return;
        const resumeId = pageRunAnswer?.state === 'paused' && pageQuestionAction(pageRunAnswer.reason) === 'Resume'
          ? pageRunAnswer.runId : undefined;
        const began = await bridge.run(vault, task.id, resumeId ?? { sampleRunId: sampleId });
        if (!alive.current) return;
        if (began.cancelled) {
          setPageRunAnswer(pageQuestionAction(began.reason) ? began : null);
        } else {
          comparisonRun.current = null;
          go({ at: 'running', taskId: task.id, runId: began.runId });
        }
      }, false)} />;
  }

  return <div className="pt-work pt-task">
    <section className="pt-task-main" aria-label="Define the work">
      <div className="pt-actions"><h2>Define the work — say what you need</h2><button type="button" onClick={back}>Back to worklist</button></div>
      <h3>{spec.name || 'New task'}</h3>
      <label>Task name<input name="name" value={spec.name} onChange={e => setSpec({ ...spec, name: e.target.value })} /></label>
      {recognition ? <p>Read the words as written, keeping line breaks where possible.</p> : speech ? <p>{spec.instruction}</p> : <label>What should the model do?<textarea name="instruction" value={spec.instruction} onChange={e => setSpec({ ...spec, instruction: e.target.value })} /></label>}
      {recognition ? <>
        <label>Works on<select value={readingScope} disabled={busy} onChange={e => {
          const value = e.target.value;
          const scope = value === 'pdf-page' ? { type: 'item', path: pdfs[0].path, pages: [1] }
            : { type: 'kind', kinds: value === 'both' ? RECOGNITION_READS : [value] };
          setSpec({ ...spec, scope });
        }}>
          <option value="image">Pictures</option>
          <option value="pdf">PDF pages</option>
          <option value="both">Pictures and PDF pages</option>
          <option value="pdf-page" disabled={!pdfs.length}>One PDF page</option>
          {readingScope === 'saved' && <option value="saved" disabled>Chosen files</option>}
        </select></label>
        {readingScope === 'pdf-page' && <>
          <label>PDF<select value={String(readScope.path)} disabled={busy} onChange={e => setSpec({ ...spec, scope: { ...spec.scope, path: e.target.value } })}>
            {!pdfs.some(row => row.path === readScope.path) && <option value={String(readScope.path)}>{String(readScope.path).split('/').pop()} · unavailable</option>}
            {pdfs.map(row => <option key={row.path} value={row.path}>{row.name}</option>)}
          </select></label>
          <label>Page to read<input type="number" min={1} max={10000} value={selectedPages?.[0] ?? ''} disabled={busy}
            onChange={e => setSpec({ ...spec, scope: { ...spec.scope, pages: [e.target.valueAsNumber] } })} /></label>
        </>}
        <label>Try the sample on<select value={sampleSource?.path ?? ''} disabled={busy || !sampleOptions.length} onChange={e => { setSamplePath(e.target.value); setSamplePage('1'); }}>
          {!sampleOptions.length && <option value="">No pictures or PDFs in this scope</option>}
          {sampleOptions.map(row => {
            const file = sampleName(row.path);
            const duplicate = sampleOptions.some(other => other !== row && sampleName(other.path) === file);
            return <option key={row.path} value={row.path}>{duplicate ? row.name : file}</option>;
          })}
        </select></label>
        {sampleIsPdf && !selectedPages && <label>Page to try<input type="number" min={1} max={10000} value={samplePage} disabled={busy} onChange={e => setSamplePage(e.target.value)} /></label>}
      </> : <div className="pt-task-scope">
        <p>Works on: <b data-scope-summary>{named ? `${named} in ${vaultName}` : 'Part of this vault'}</b> <button type="button" className="vs-btn sm" aria-expanded={scoping} onClick={() => spec.scope.type === 'selection' && onScope ? onScope(spec) : setScoping(!scoping)}>Change scope</button></p>
        <small data-eligible>{scope.captured === null ? (work.loaded ? 'The originals in this scope are counted when it runs.' : 'Counting the originals in this scope…')
          : `${noun(scope.captured, 'captured original')}; ${scope.kinds.length ? `only supported ${listWords([...new Set(scope.kinds.map(kind => unitOf([kind])[1]))])} are eligible for this task.` : 'this model can read none of them.'}`}</small>
        {scoping && <label>Works on<select value={scopeValue} onChange={e => setSpec({ ...spec, scope: e.target.value === 'vault' ? { type: 'vault' } : { type: 'kind', kinds: e.target.value === 'recordings' ? SPEECH_READS : [e.target.value as Kind] } })}>
          {speech ? <option value="recordings">Audio and video recordings</option> : <option value="vault">Every item in this vault</option>}
          {!['vault', 'kind'].includes(spec.scope.type) && <option value="captured" disabled>Saved {spec.scope.type} scope</option>}
          {[['image', 'Pictures'], ['pdf', 'PDFs'], ['text', 'Text files'], ['document', 'Documents'], ['audio', 'Audio'], ['video', 'Video']].filter(([id]) => !speech || SPEECH_READS.includes(id as Kind)).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select></label>}
      </div>}
      {!fixedOutput && !saved && (outputKind === 'description' || outputKind === 'tags' || recognition)
        ? <label>Output<select value={outputKind} onChange={e => changeOutput(e.target.value as 'description' | 'tags' | 'read_text')}>
          <option value="description">Description</option><option value="tags">Suggested category tags</option><option value="read_text">Read text</option>
        </select></label>
        : <p>Output: <b>{spec.output.name ?? OUTPUT_WORDS[outputKind] ?? 'A field of the record'}</b></p>}
      {!recognition && <label className="pt-check"><input type="checkbox" checked={spec.review} onChange={e => setSpec({ ...spec, review: e.target.checked })} /> Wait for my review before adding to the record</label>}
      {!speech && !recognition && <details className="pt-task-alt"><summary>Compare another instruction</summary>
        <label>Second instruction for a side-by-side sample, with the same model<textarea name="alternative" value={alternative} onChange={e => setAlternative(e.target.value)} placeholder="Optional" /></label>
      </details>}
      <div className="pt-actions">
        {!speech && <button type="button" className="vs-btn pri" disabled={!ready || blocked || nothing || recognition && !sampleTarget} onClick={trySample}>{tryLabel}</button>}
        <button type="button" className="vs-btn" disabled={!ready} onClick={() => void act(async () => { await persist(); if (alive.current) setSaid('Saved. Nothing has run.'); })}>Save for later</button>
      </div>
      {recognition && (nothing || !spec.model.id) && <p className="small">{nothing
        ? 'No pictures or PDFs in this scope.' : 'Choose a model to try a sample or save the task.'}</p>}
      {draft && !said && <div className="pt-notice warn" data-draft>{dirty ? `Candidate ${draft.label} from the sample comparison is in this draft: not saved. Save for later makes its model and instruction this task’s new instruction version. Nothing reaches the record.` : `Candidate ${draft.label} is this task as saved. Nothing to save.`}</div>}
      {said && <div className="pt-notice" role="status">{said}</div>}
      {dirty && !said && <small>Unsaved changes. Saving alone runs nothing; a sample or a run uses the task as shown.</small>}
      {error && <p role="alert">{error}</p>}
      {sample && !recognition && <section className="pt-sample" aria-label="Sample results"><h3>Sample · {sample.state}</h3><p>Samples stay outside the record. {sample.done} complete, {sample.failed} failed.</p>
        {saved && <button type="button" className="vs-btn" disabled={dirty} title={dirty ? 'Save or try your changes first.' : undefined} onClick={() => go({ at: 'compare', taskId: saved.id, runId: sample.runId })}>Compare side by side</button>}
        {[...new Set(sample.items.map(item => item.path))].map(path => <article key={path}><b className="mw-name" title={path.split('/').pop()}>{path.split('/').pop()}</b><div className="pt-compare">{sample.candidates.map((candidate, column) => {
          const item = sample.items.find(entry => entry.path === path && entry.candidate === column);
          return <section key={column}><b>{candidate.model.source} · {candidate.model.id}</b><small>{candidate.instruction}</small><p>{item?.result?.text ?? item?.reason ?? item?.state ?? 'Waiting'}</p></section>; })}</div></article>)}
        {!['finished', 'stopped', 'refused'].includes(sample.state) && <button type="button" onClick={() => void act(async () => { await bridge.stop(vault, sample.runId); })}>Stop sample</button>}
      </section>}
      {saved && <div className="pt-task-review"><p>{recognition ? waiting ? `${noun(waiting, 'reading')} from this task ${waiting === 1 ? 'waits' : 'wait'} for review.` : 'Readings from this task wait in Review results.'
        : waiting ? `${noun(waiting, 'proposal')} from this task ${waiting === 1 ? 'waits' : 'wait'} for review.` : 'Proposals from this task are reviewed in triage.'}</p>
        <button type="button" className="vs-btn" onClick={() => reviewReadings(saved.id)}>{recognition ? 'Review results' : 'Review proposals'}</button></div>}
    </section>
    <aside className="pt-next pt-task-needs" aria-label={recognition ? 'Engine and model' : 'What this needs'}>
      {recognition ? <>
        <h3>Engine and model</h3>
        <ReadTextModelPicker offers={eligibleModels} withheld={work.withheld} localOnlyLocked={localOnlyLocked} model={spec.model}
          unavailableName={withheldModel?.name ?? (missingConnection ? 'Model no longer offered' : 'Saved model unavailable')}
          change={model => setSpec({ ...spec, model })} />
        {spec.model.id && need.state === 'ready' && <p data-model="ready">{need.where === 'this-mac'
          ? 'Ready on this Mac. Nothing leaves this Mac.'
          : `Leaves this Mac for ${eligibleOffer?.recognition_connection?.label ?? need.provider ?? 'an external service'}. You are asked before every send.`}</p>}
        {withheldModel ? <div className="pt-notice warn" data-requirement>
          <p><b>This task cannot run while this vault {localOnlyLocked ? 'stays' : 'is'} Local only.</b></p>
          <p>It uses {withheldModel.name} on {withheldModel.connection.label}, which leaves this Mac. Choose a model on this Mac above{localOnlyLocked ? '.' : ', or untick Local only at the top of this vault.'}</p>
        </div> : missingConnection ? <p className="pt-notice warn" data-requirement>This task's model is no longer offered: its connection was removed in Settings. Choose another model above.</p>
          : ((work.loaded && !eligibleModels.length) || (spec.model.id && need.state === 'needs')) && <div className="pt-notice warn" data-requirement>
          <p>{spec.model.id && need.state === 'needs' ? eligibleOffer?.issue ?? 'This model is no longer offered. Choose another model.'
            : 'No Read text model is set up yet. Add a local model or an engine server in Settings, or start LM Studio or Ollama with a vision model.'}</p>
          <button type="button" className="vs-btn" onClick={() => void window.archiveDesktop?.openSettings?.('models')}>Open Models in Settings…</button>
          {canPrepare && <p>Nothing is downloaded until you review the exact packages and agree.</p>}
        </div>}
        <TaskPreparation vault={vault} taskId={saved?.id ?? null} needed={canPrepare} changed={dirty} save={saveForPreparation} onActivated={() => void work.reload()} />
        <p>One reading per picture or PDF page. Every reading waits for your review before it enters the record.</p>
      </> : <>
      <h3>What this needs</h3>
      <p>{capital(scope.many)} from the selected scope.</p>
      <p data-model={need.state}><b>{need.name}</b><br />{need.state === 'ready' ? need.where === 'this-mac' ? 'Available on this Mac' : `Runs at ${need.provider ?? 'an external service'}` : need.state === 'unknown' ? 'Checking this Mac…' : 'Not usable yet'}</p>
      {need.state === 'needs' && <div className="pt-notice warn" data-requirement>
        <p>{need.says}</p>
        <button type="button" className="vs-btn" onClick={() => void window.archiveDesktop?.openSettings?.('models')}>Review requirement</button>
        {canPrepare ? <p>Nothing is downloaded until you review the exact packages and agree.</p>
          : <p>Download size is not known here. Nothing is downloaded or set up from this view.</p>}
      </div>}
      <TaskPreparation vault={vault} taskId={saved?.id ?? null} needed={canPrepare} changed={dirty} save={saveForPreparation} onActivated={() => void work.reload()} />
      <p>{need.state === 'ready' && need.where === 'leaves' ? `Items leave this Mac for ${need.provider ?? 'an external service'}; each run asks first.` : 'Nothing leaves this Mac.'} Accepted output keeps model, instruction and date.</p>
      {!speech && <label>Model<select value={`${spec.model.source}:${spec.model.id}`} onChange={e => { const [source, ...id] = e.target.value.split(':'); setSpec({ ...spec, model: { source, id: id.join(':') } }); }}>
        <option value="multiwell:generation">{MW_NAMES.generation} · this Mac</option>
        {!!spec.model.id && !(spec.model.source === 'multiwell' && spec.model.id === 'generation') && !eligibleOffer && <option value={`${spec.model.source}:${spec.model.id}`}>{need.name}</option>}
        {eligibleModels.filter(m => !(m.source === 'multiwell' && ['generation', 'embedding', 'transcription'].includes(m.id))).map(m => <option key={`${m.source}:${m.id}`} value={`${m.source}:${m.id}`}>{m.name} · {m.runs === 'this-mac' ? 'this Mac' : m.provider ?? m.runs}{m.issue ? ` · ${m.issue}` : ''}</option>)}
      </select></label>}
      <p>Duration has not been measured.</p>
      </>}
      {lastRun?.state === 'waiting' && <p data-waiting>{lastRun.reason ? `${lastRun.reason} ` : ''}This task’s run is waiting. Run carries on from where it got to.</p>}
      <button type="button" className="vs-btn pri" disabled={!ready || blocked || nothing || !!work.busy} onClick={() => void act(async () => { const task = await persist(); if (!alive.current) return; await work.run(task); if ((speech || recognition) && alive.current) go({ at: 'running', taskId: task.id }); }, false)}>{recognition ? readRunLabel : runLabel}</button>
      {recognition && !spec.model.id && <p className="small">Choose a model to run.</p>}
      {!recognition && nothing && <p>No {scope.many} in this scope. Change the scope or choose files.</p>}
    </aside>
  </div>;
}
