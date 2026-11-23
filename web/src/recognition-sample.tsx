import type { Original } from './process-triage-queue';
import { ReadingSourcePreview } from './reading-source';
import { RecognitionProvenance } from './recognition-provenance';
import type { TaskBridge } from './tasks-api';

export type SamplePicture = { path: string; name: string };

type Sample = Awaited<ReturnType<TaskBridge['sampleResults']>>;

export function RecognitionSample({ sample, original, busy, accepted, accept, stop }: {
  sample: Sample; original?: (path: string) => Original | null;
  busy: boolean; accepted: boolean; accept?: () => void; stop: () => void;
}) {
  const item = sample.items[0];
  const source = item ? original?.(item.path) : null;
  const reading = item?.result?.recognition;
  const page = item?.page;
  const complete = sample.state === 'finished' && item?.state === 'done' && reading;
  const incomplete = item?.state === 'incomplete';
  const stoppable = ['starting', 'running', 'queued', 'waiting', 'paused'].includes(sample.state);
  const status = incomplete ? 'Incomplete reading'
    : sample.state === 'waiting' ? 'Waiting for model'
    : sample.state === 'refused' ? 'Reading refused'
    : sample.state === 'stopped' ? 'Sample cancelled'
    : item?.state === 'failed' ? 'Reading failed'
    : 'Sample reading';
  return <section className="pt-sample" aria-label="Read text sample">
    <h3>{accepted ? 'Accepted reading' : status}</h3>
    {item && <div className="pt-reading">
      <div>
        <ReadingSourcePreview source={source ?? null} page={page} />
        <b>{source?.name ?? item.path.split('/').pop()}{page != null ? ` · page ${page}` : ''}</b>
      </div>
      <div>
        <h4>{complete ? 'Recognised text' : incomplete ? 'Partial text' : 'Reading status'}</h4>
        <p>{reading ? item.result?.text || item.reason || 'No text found' : item.reason ?? sample.reason ?? (stoppable ? 'Reading the source…' : 'No reading was produced.')}</p>
        {reading && item.reason && item.result?.text && <p role="status">{item.reason}</p>}
        {reading && <RecognitionProvenance value={{ ...reading, method: item.result?.method }} />}
      </div>
    </div>}
    {!item && <p role="status">{sample.reason ?? (sample.state === 'finished' ? 'No sample source was found in this scope.' : sample.state === 'stopped' ? 'The sample was cancelled.' : 'Preparing the sample…')}</p>}
    <div className="pt-actions">
      {complete && !accepted && accept && <button type="button" className="vs-btn pri" disabled={busy} onClick={accept}>Accept reading</button>}
      {source && <button type="button" className="vs-btn" onClick={() => source.open(page ?? undefined)}>{page != null ? `Open page ${page}` : accepted ? 'Open picture and record' : 'Open picture'}</button>}
      {stoppable && <button type="button" className="vs-btn" disabled={busy} onClick={stop}>Stop sample</button>}
    </div>
  </section>;
}
