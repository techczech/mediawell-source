import type { RecognitionProvenance as Provenance } from './tasks-api';

export function readingWords(text: string, unavailable?: boolean) {
  return unavailable ? 'This reading is unavailable.' : text || 'No text found';
}

export function RecognitionProvenance({ value }: { value: Provenance }) {
  const imported = value.method === 'page_xml_import';
  const day = new Date(value.completed_at);
  return <small data-part="provenance">
    {[
      [value.engine, value.engine_version ?? (imported ? '(engine version not reported)' : null)].filter(Boolean).join(' '),
      value.model_id,
      value.model_version ?? 'Version not reported',
      imported ? 'PAGE XML import' : value.method === 'vision_transcription' ? 'Vision model transcription' : 'Text recognition',
      value.instruction_revision && `Instruction ${value.instruction_revision}`,
      value.destination,
      value.record_entry && `Record entry ${value.record_entry}`,
      value.model_name && value.model_name !== value.model_id ? value.model_name : '',
      value.connection_label && value.connection_label !== value.engine ? value.connection_label : '',
      Number.isNaN(day.getTime()) ? '' : day.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }),
    ].filter(Boolean).join(' · ')}
  </small>;
}
