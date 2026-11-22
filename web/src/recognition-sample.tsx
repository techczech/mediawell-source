import type { Original } from './process-triage-queue';
import { RecognitionProvenance } from './recognition-provenance';
import type { TaskBridge } from './tasks-api';

type Sample = Awaited<ReturnType<TaskBridge['sampleResults']>>;

export function RecognitionSample({ sample, original, busy, accepted, accept, stop }: {
  sample: Sample; original?: (path: string) => Original | null;
  busy: boolean; accepted: boolean; accept?: () => void; stop: () => void;
}) {
  const item = sample.items[0];
  const source = item ? original?.(item.path) : null;
  const reading = item?.result?.recognition;
  const complete = sample.state === 'finished' && item?.state === 'done' && reading;
  const stoppable = ['starting', 'running', 'queued', 'waiting', 'paused'].includes(sample.state);
  return <section className="pt-sample" aria-label="Read text sample">
    <h3>{accepted ? 'Accepted reading' : 'Sample reading'}</h3>
    {item && <div className="pt-reading">
      <div>
        {source?.previewUrl && <img src={source.previewUrl} alt={source.name} />}
        <b>{source?.name ?? item.path.split('/').pop()}</b>
      </div>
      <div>
        <h4>{complete ? 'Recognised text' : reading ? 'Incomplete reading' : 'Reading status'}</h4>
        <p>{reading ? item.result?.text || item.reason || 'No text found' : item.reason ?? sample.reason ?? (stoppable ? 'Reading the picture…' : 'No reading was produced.')}</p>
        {reading && item.reason && item.result?.text && <p role="status">{item.reason}</p>}
        {reading && <RecognitionProvenance value={{ ...reading, method: item.result?.method }} />}
      </div>
    </div>}
    {!item && <p role="status">{sample.reason ?? (sample.state === 'finished' ? 'No picture was found in this scope.' : 'Preparing the sample…')}</p>}
    <div className="pt-actions">
      {complete && !accepted && accept && <button type="button" className="vs-btn pri" disabled={busy} onClick={accept}>Accept reading</button>}
      {source && <button type="button" className="vs-btn" onClick={source.open}>{accepted ? 'Open picture and record' : 'Open picture'}</button>}
      {stoppable && <button type="button" className="vs-btn" disabled={busy} onClick={stop}>Stop sample</button>}
    </div>
  </section>;
}
