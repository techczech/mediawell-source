import { useEffect, useRef, useState } from 'react';
import { registry } from '../../shared/mediawell-shell.mjs';
import type { Command } from './session-types';
import type { Original } from './process-triage-queue';
import { ReadingSourcePreview } from './reading-source';
import { readingWords } from './recognition-provenance';
import type { OfferedModel, TaskBridge, TaskSpec } from './tasks-api';

export type SamplePicture = { path: string; name: string };
export type RecognitionSampleSource = { path: string; page?: number };

type ModelRef = TaskSpec['model'];
type Sample = Awaited<ReturnType<TaskBridge['sampleResults']>>;
type CandidateItem = Sample['items'][number];

const keyOf = ({ source, id }: ModelRef) => JSON.stringify([source, id]);

export function useReadTextCommands(onCommands: ((commands: Command[]) => void) | undefined, actions: Record<string, (() => void) | false>) {
  const current = useRef(actions);
  current.current = actions;
  const enabled = Object.keys(actions).filter(id => actions[id]).join(',');
  useEffect(() => {
    onCommands?.(enabled ? enabled.split(',').map(id => ({
      id, label: registry.byId(id)!.label, shortcut: '', run: () => {
        const action = current.current[id];
        if (action) action();
      },
    })) : []);
    return () => onCommands?.([]);
  }, [enabled, onCommands]);
}

function Candidate({ letter, item, offer, status, selected, choose }: {
  letter: 'A' | 'B'; item?: CandidateItem; offer?: OfferedModel; status?: string;
  selected: boolean; choose: () => void;
}) {
  const result = item?.result;
  const provenance = result?.recognition;
  const hasPositions = result?.layout?.lines.some(line => line.polygon_px?.length || line.baseline_px?.length);
  const method = result?.method === 'vision_transcription' ? 'Vision model · Plain text'
    : hasPositions ? 'Page recognition · Lines and positions' : undefined;
  const detail = [provenance?.connection_label || offer?.recognition_connection?.label,
    provenance?.engine || offer?.recognition_connection?.engine,
    provenance?.destination, method].filter(Boolean);
  const name = provenance?.model_name ?? offer?.name;
  return <section className="pt-recognition-panel" aria-labelledby={`sample-candidate-${letter}`}>
    <h3 id={`sample-candidate-${letter}`}>Candidate {letter}</h3>
    <div>
      {name && <h4>{name}</h4>}
      {detail.length > 0 && <small>{[...new Set(detail)].join(' · ')}</small>}
      {result && <p className="pt-recognition-text">{readingWords(result.text ?? '')}</p>}
      {(item?.reason || status) && <p role="status">{item?.reason || status}</p>}
      {item?.state === 'done' && result && <button type="button" className={`vs-btn${selected ? ' pri' : ''}`}
        aria-pressed={selected} onClick={choose}>Use this one</button>}
    </div>
  </section>;
}

export function RecognitionSample({ sample, target, primary, original, offers, selected, busy, pending,
  choose, compare, back, stop, run, error, onCommands }: {
  sample: Sample | null; target: RecognitionSampleSource; primary: ModelRef;
  original?: (path: string) => Original | null; offers: OfferedModel[];
  selected: ModelRef | null; busy: boolean; pending: boolean; error: string;
  choose: (model: ModelRef) => void; compare: (model: ModelRef) => void;
  back: () => void; stop: () => void; run: () => void; onCommands?: (commands: Command[]) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const source = original?.(target.path) ?? null;
  const name = source?.name ?? target.path.split('/').pop();
  const primaryKey = keyOf(primary);
  const alternatives = offers.filter(offer => keyOf(offer) !== primaryKey);
  const [wanted, setWanted] = useState('');
  const compared = sample?.candidates[1]?.model;
  const alternative = alternatives.find(offer => keyOf(offer) === wanted) ?? alternatives[0];
  const offerOf = (model: ModelRef) => offers.find(offer => keyOf(offer) === keyOf(model));
  const a = sample?.items.find(item => item.candidate === 0);
  const b = sample?.items.find(item => item.candidate === 1);
  const stopped = sample?.state === 'stopped';
  const status = stopped ? 'The sample was cancelled.' : sample?.state === 'asking' ? 'Waiting for send confirmation.' : 'Reading the source…';
  const canCompare = !!alternative && !compared && !!a && sample?.state === 'finished' && !busy;
  const chosen = selected ? offerOf(selected) : null;
  const chosenName = chosen?.name ?? (selected && (keyOf(selected) === primaryKey ? a : b)?.result?.recognition?.model_name);
  useReadTextCommands(onCommands, {
    'read-text-use-model-a': a?.state === 'done' && !!a.result && (() => choose(primary)),
    'read-text-use-model-b': b?.state === 'done' && !!b.result && !!compared && (() => choose(compared)),
    'read-text-run-page': !!selected && !busy && !pending && run,
  });
  return <section className="pt-recognition-sample" aria-label="Try on a sample">
    <header className="pt-actions pt-recognition-header">
      <div><h2 ref={heading} tabIndex={-1}>Try on a sample</h2><p>{name}{target.page != null ? ` · Page ${target.page}` : ''}</p></div>
      <button type="button" className="vs-btn" disabled={busy} onClick={back}>Back to task</button>
    </header>
    <div className="pt-actions pt-recognition-controls">
      <label>Comparison model<select value={compared ? keyOf(compared) : alternative ? keyOf(alternative) : ''}
        disabled={!canCompare} onChange={event => setWanted(event.target.value)}>
        {!alternatives.length && <option value="" />}
        {alternatives.map(offer => <option key={keyOf(offer)} value={keyOf(offer)}>
          {[offer.name, offer.recognition_connection?.engine, offer.recognition_connection?.label ?? offer.provider, offer.runs === 'leaves-this-mac' ? 'Leaves this Mac' : null].filter(Boolean).join(' · ')}
        </option>)}
      </select></label>
      <button type="button" className="vs-btn" disabled={!canCompare}
        onClick={() => { if (alternative) compare({ source: alternative.source, id: alternative.id }); }}>Compare another model</button>
    </div>
    <div className="pt-recognition-grid">
      <section className="pt-recognition-panel pt-recognition-page" aria-label="Sample page">
        <h3>Sample page</h3>
        <div><ReadingSourcePreview source={source} page={target.page} /></div>
      </section>
      <Candidate letter="A" item={a} offer={offerOf(primary)}
        status={a?.state === 'pending' || !a ? sample?.reason ?? status : undefined}
        selected={!!selected && keyOf(selected) === primaryKey} choose={() => choose(primary)} />
      <Candidate letter="B" item={b} offer={compared ? offerOf(compared) : undefined}
        status={compared ? b?.state === 'pending' || !b ? status : undefined
          : alternatives.length ? 'Choose a model to read the same page.' : 'Add another eligible model in Settings to compare.'}
        selected={!!selected && !!compared && keyOf(selected) === keyOf(compared)}
        choose={() => { if (compared) choose(compared); }} />
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="pt-actions pt-recognition-footer">
      <span role="status">{selected ? `This task will use ${chosenName ?? 'this model'}.` : 'Choose a candidate for this task.'}</span>
      {pending && <button type="button" className="vs-btn" disabled={busy} onClick={stop}>Stop sample</button>}
      <button type="button" className="vs-btn pri" disabled={!selected || busy || pending} onClick={run}>Run on this page</button>
    </div>
  </section>;
}
