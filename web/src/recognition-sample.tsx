import { useEffect, useRef, useState, type ReactNode } from 'react';
import { registry } from '../../shared/mediawell-shell.mjs';
import type { Command } from './session-types';
import type { Original } from './process-triage-queue';
import { ReadingSourcePreview } from './reading-source';
import { RecognitionProvenance, readingWords } from './recognition-provenance';
import { SEND_DECLINED, pageQuestionAction, type OfferedModel, type TaskBridge, type TaskSpec } from './tasks-api';

export type SamplePicture = { path: string; name: string };
export type RecognitionSampleSource = { path: string; page?: number };

type ModelRef = TaskSpec['model'];
type Sample = Awaited<ReturnType<TaskBridge['sampleResults']>>;
type CandidateItem = Sample['items'][number];

const keyOf = ({ source, id }: ModelRef) => JSON.stringify([source, id]);
const offerPlace = (runs: OfferedModel['runs']) =>
  runs === 'leaves-this-mac' ? 'leaves this Mac' : runs === 'this-mac' ? 'this Mac' : null;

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

/** What Run on this page will do with the chosen reading's page, from the engine's own answer. Words only. */
export function whatRunDoes(pageRun: CandidateItem['pageRun'], offer: OfferedModel | undefined): string | null {
  const connection = offer?.recognition_connection?.label ?? offer?.provider ?? 'this connection';
  const thisMac = offer?.runs === 'this-mac';
  switch (pageRun) {
    case 'keeps':
      if (offer?.source === 'transkribus') return 'Run on this page puts this reading in Review results. The page is not sent to Transkribus again and no more credits are used.';
      return thisMac ? 'Run on this page puts this reading in Review results. The page is not read again.'
        : `Run on this page puts this reading in Review results. The page is not sent to ${connection} again.`;
    case 'sends':
      return `Run on this page sends this page to ${connection} again and reads it afresh. You are asked before it is sent. The new reading may differ from the one above.`;
    case 'waiting':
      return 'A reading of this page is already waiting in Review results, so Run on this page does not read it again.';
    case 'reads':
      return 'Run on this page reads the page again on this Mac. Nothing is sent. The new reading may differ from the one above.';
    default:
      return null;
  }
}
const STOPPED = 'You stopped this reading.';

function Reading({ letter, item, offer, status, selected, busy, choose, stop, retry, children }: {
  letter: 'A' | 'B'; item?: CandidateItem; offer?: OfferedModel; status?: string;
  selected: boolean; busy: boolean; choose: () => void;
  stop?: () => void; retry?: () => void; children?: ReactNode;
}) {
  const result = item?.result;
  const provenance = result?.recognition;
  const name = provenance?.model_name ?? offer?.name;
  const connection = offer?.recognition_connection?.label ?? offer?.provider;
  const offerDetails = offer && [connection, offerPlace(offer.runs)].filter(Boolean).join(' · ');
  const declined = status === SEND_DECLINED;
  return <section className="pt-recognition-panel" aria-labelledby={`sample-candidate-${letter}`}>
    <h3 id={`sample-candidate-${letter}`}>Reading {letter}</h3>
    <div>
      {name && <h4>{name}</h4>}
      {provenance
        ? <RecognitionProvenance value={provenance} compact connection={connection ?? undefined} />
        : offerDetails && <p className="small">{offerDetails}</p>}
      {result && <p className="pt-recognition-text">{readingWords(result.text ?? '')}</p>}
      {status && <p className={retry ? 'pt-notice warn' : undefined} role="status">{declined
        ? `Not sent. You said no to sending this page to ${connection ?? 'this connection'}.` : status}</p>}
      {stop && <button type="button" className="vs-btn" disabled={busy} onClick={stop}>Stop</button>}
      {retry && <button type="button" className="vs-btn" disabled={busy} onClick={retry}>{pageQuestionAction(status) ?? 'Try again'}</button>}
      {item?.state === 'done' && result && <button type="button" className={`vs-btn${selected ? ' pri' : ''}`}
        aria-pressed={selected} disabled={busy} onClick={choose}>Use this model for the task</button>}
      {children}
    </div>
  </section>;
}

export function RecognitionSample({ sample, target, primary, original, offers, selected, busy, pending, declinedModel, declinedReason, pageRunNotice,
  choose, compare, back, stop, run, error, onCommands }: {
  sample: Sample | null; target: RecognitionSampleSource; primary: ModelRef;
  original?: (path: string) => Original | null; offers: OfferedModel[];
  selected: ModelRef | null; busy: boolean; pending: boolean; declinedModel: ModelRef | null; error: string;
  declinedReason?: string; pageRunNotice?: string | null;
  choose: (model: ModelRef) => void; compare: (model: ModelRef) => void;
  back: () => void; stop: () => void; run: () => void; onCommands?: (commands: Command[]) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const source = original?.(target.path) ?? null;
  const name = source?.name ?? target.path.split('/').pop();
  const primaryKey = keyOf(primary);
  const offerOf = (model: ModelRef) => offers.find(offer => keyOf(offer) === keyOf(model));
  const declinedA = !!declinedModel && keyOf(declinedModel) === primaryKey;
  const declinedB = !!declinedModel && !declinedA;
  const compared = declinedB ? declinedModel : sample?.candidates[1]?.model;
  const a = declinedA ? undefined : sample?.items.find(item => item.candidate === 0);
  const b = declinedB ? undefined : sample?.items.find(item => item.candidate === 1);
  const alternatives = offers.filter(offer => !offer.issue && keyOf(offer) !== primaryKey &&
    !(compared && keyOf(offer) === keyOf(compared)));
  const [wanted, setWanted] = useState('');
  const alternative = alternatives.find(offer => keyOf(offer) === wanted) ?? alternatives[0];
  const busyA = pending && !declinedModel && (!a || a.state === 'pending');
  const busyB = pending && !declinedModel && !!compared && (!b || b.state === 'pending');
  const canCompare = !!alternative && !busyA && !busyB && !busy;
  const chosen = selected ? offerOf(selected) : null;
  const chosenName = chosen?.name ?? (selected && (keyOf(selected) === primaryKey ? a : b)?.result?.recognition?.model_name);
  const chosenItem = selected ? keyOf(selected) === primaryKey ? a : b : undefined;
  const pageRunWords = selected ? whatRunDoes(chosenItem?.pageRun, chosen ?? undefined) : null;
  const statusOf = (item: CandidateItem | undefined, active: boolean, declined: boolean) => {
    if (declined) return declinedReason ?? SEND_DECLINED;
    if (active) return 'Reading the page…';
    if (sample?.state === 'stopped' && (!item || item.state === 'pending')) {
      return sample.reason && pageQuestionAction(sample.reason) ? sample.reason : STOPPED;
    }
    return item?.reason ?? (item?.state === 'pending' || !item ? sample?.reason ?? undefined : undefined);
  };
  const statusA = statusOf(a, busyA, declinedA);
  const statusB = statusOf(b, busyB, declinedB);
  const retryable = (item: CandidateItem | undefined, status: string | undefined) =>
    !busyA && !busyB && (item?.state === 'failed' || status === STOPPED || !!pageQuestionAction(status));
  useReadTextCommands(onCommands, {
    'read-text-use-model-a': !busy && a?.state === 'done' && !!a.result && (() => choose(primary)),
    'read-text-use-model-b': !busy && b?.state === 'done' && !!b.result && !!compared && (() => choose(compared)),
    'read-text-run-page': !!selected && !busy && !pending && run,
  });
  return <section className="pt-recognition-sample" aria-label="Try on a sample">
    <header className="pt-actions pt-recognition-header">
      <div><h2 ref={heading} tabIndex={-1}>Try on a sample</h2><p className="mw-name" title={name}>{name}{target.page != null ? ` · Page ${target.page}` : ''}</p></div>
      <button type="button" className="vs-btn" disabled={busy} onClick={back}>Back to task</button>
    </header>
    <div className="pt-recognition-grid">
      <section className="pt-recognition-panel pt-recognition-page" aria-label="Sample page">
        <h3>Sample page</h3>
        <div><ReadingSourcePreview source={source} page={target.page} /></div>
      </section>
      <Reading letter="A" item={a} offer={offerOf(primary)} status={statusA} busy={busy}
        selected={!!selected && keyOf(selected) === primaryKey} choose={() => choose(primary)}
        stop={busyA ? stop : undefined} retry={retryable(a, statusA) ? () => compare(primary) : undefined} />
      <Reading letter="B" item={b} offer={compared ? offerOf(compared) : undefined} busy={busy}
        status={compared ? statusB : alternatives.length ? 'Choose a model to read the same page.' : 'Add another Read text model in Settings to compare.'}
        selected={!!selected && !!compared && keyOf(selected) === keyOf(compared)}
        choose={() => { if (compared) choose(compared); }} stop={busyB ? stop : undefined}
        retry={compared && retryable(b, statusB) ? () => compare(compared) : undefined}>
        {alternatives.length > 0 && <div className="pt-recognition-controls">
          <label>{compared ? 'Or compare a different model' : 'Compare with'}
            <select value={alternative ? keyOf(alternative) : ''} disabled={!canCompare}
              onChange={event => setWanted(event.target.value)}>
              {alternatives.map(offer => <option key={keyOf(offer)} value={keyOf(offer)}>
                {[offer.name, offer.recognition_connection?.label ?? offer.provider, offerPlace(offer.runs)].filter(Boolean).join(' · ')}
              </option>)}
            </select>
          </label>
          <button type="button" className="vs-btn" disabled={!canCompare}
            onClick={() => { if (alternative) compare({ source: alternative.source, id: alternative.id }); }}>Read with this model</button>
        </div>}
      </Reading>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="pt-actions pt-recognition-footer">
      <div className="pt-recognition-footer-words" role="status">
        <span>{selected ? `This task will use ${chosenName ?? 'this model'}.` : 'Choose the model this task should use.'}</span>
        {pageRunNotice ? <p className="pt-notice warn">{pageRunNotice}</p> : pageRunWords && <p className="small">{pageRunWords}</p>}
      </div>
      <button type="button" className="vs-btn pri" disabled={!selected || busy || pending} onClick={run}>{pageQuestionAction(pageRunNotice) ?? 'Run on this page'}</button>
    </div>
  </section>;
}
