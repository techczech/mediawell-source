import type { RecognitionProvenance as Provenance } from './tasks-api';

export function readingWords(text: string, unavailable?: boolean) {
  return unavailable ? 'This reading is unavailable.' : text || 'No text found';
}

export function RecognitionProvenance({ value }: { value: Provenance }) {
  const day = new Date(value.completed_at);
  return <small data-part="provenance">
    {[
      [value.engine, value.engine_version].filter(Boolean).join(' '),
      value.model_id,
      value.model_version ?? 'Version not reported',
      value.method === 'vision_transcription' ? 'Vision model transcription' : 'Text recognition',
      `Instruction ${value.instruction_revision}`,
      value.destination,
      value.record_entry && `Record entry ${value.record_entry}`,
      Number.isNaN(day.getTime()) ? '' : day.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }),
    ].filter(Boolean).join(' · ')}
  </small>;
}
