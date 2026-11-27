import type { RecognitionProvenance as Provenance, RecognitionLayout } from './tasks-api';

export function readingWords(text: string, unavailable?: boolean) {
  return unavailable ? 'This reading is unavailable.' : text || 'No text found';
}

export const readingHasPositions = (layout?: Pick<RecognitionLayout, 'lines'> | null) =>
  !!layout?.lines.some(line => line.polygon_px?.length || line.baseline_px?.length);

type Fact = [label: string, value: string, full?: string];
function Facts({ rows }: { rows: Fact[] }) {
  return <dl className="rp-facts">{rows.map(([label, value, full]) =>
    <div key={label}><dt>{label}</dt><dd title={full}>{value}</dd></div>)}</dl>;
}

export function RecognitionProvenance({ value, compact, connection, hasPositions }: {
  value: Provenance; compact?: boolean; connection?: string; hasPositions?: boolean;
}) {
  const imported = value.method === 'page_xml_import';
  const day = new Date(value.completed_at);
  const date = Number.isNaN(day.getTime()) ? '' : day.toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
  const name = value.model_name || value.model_id;
  const via = value.connection_label || connection || value.engine;
  const local = !value.destination || value.destination === 'This Mac';
  if (compact) return <small data-part="provenance">{[via, local ? 'this Mac' : 'leaves this Mac'].filter(Boolean).join(' · ')}</small>;
  const facts: Fact[] = imported ? [
    ['Source', 'PAGE XML file, imported'], ['Made by', value.engine || 'Not reported'],
    ...(date ? [['Imported on', date] as Fact] : []),
  ] : [
    ['Model', name],
    ...(via ? [['Connection', via] as Fact] : []),
    ['Where it ran', local ? 'This Mac' : via ? `Left this Mac, to ${via}` : 'Left this Mac'],
    ...(date ? [['Read on', date] as Fact] : []),
  ];

  const shorten = (label: string, text: string): Fact => [label, text.slice(0, 8), text.length > 8 ? text : undefined];
  const version = value.engine_version;
  const instruction = value.instruction_revision?.match(/\d+$/)?.[0];
  const method = imported ? 'PAGE XML import' : value.method === 'vision_transcription' ? 'Vision model transcription, plain text'
    : (hasPositions || readingHasPositions(value.layout)) ? 'Text recognition, with line positions' : 'Text recognition';
  const details: Fact[] = [
    ['Engine', value.engine || 'Not reported'],
    version && /^[a-f\d]{20,}$/i.test(version) ? shorten('Engine version', version) : ['Engine version', version || 'Not reported'],
    ['Model version', value.model_version || 'Not reported'],
    ...(value.model_id && value.model_id !== name ? [['Model identifier', value.model_id] as Fact] : []),
    ['Method', method],
    ...(value.instruction_revision ? [['Instruction', instruction ? `version ${instruction}` : value.instruction_revision] as Fact] : []),
    ...(/^https?:\/\//i.test(value.destination) ? [['Address', value.destination] as Fact] : []),
    ...(value.record_entry ? [shorten('Record entry', value.record_entry)] : []),
  ];
  return <div data-part="provenance">
    <Facts rows={facts} />
    <details className="rp-more"><summary>More details</summary><Facts rows={details} /></details>
  </div>;
}
