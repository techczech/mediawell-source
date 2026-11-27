import type { EarlierReading, RecognitionProvenance as Provenance, RecognitionLayout } from './tasks-api';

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

/** A stored date as the Mac shows it, or '' when the record holds none that can be read. */
export function recordDate(value: string | null | undefined): string {
  if (!value) return '';
  const day = new Date(value);
  return Number.isNaN(day.getTime()) ? '' : day.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

/** The two lines of an earlier reading's row: only the dates the record holds, and which ones it does not. */
export function earlierLines(reading: EarlierReading): [string, string] {
  const { recognition } = reading;
  const imported = recognition.method === 'page_xml_import';
  const accepted = recordDate(reading.acceptedAt);
  const replaced = recordDate(reading.replacedAt);
  const read = recordDate(recognition.completed_at);
  const local = !recognition.destination || recognition.destination === 'This Mac';
  const who = imported ? 'PAGE XML file, imported'
    : [recognition.model_name || recognition.model_id, recognition.connection_label || (local ? 'this Mac' : recognition.engine)].filter(Boolean).join(' · ');
  if (!accepted && !read) return ['Earlier reading', `${who} · dates not recorded`];
  const first = accepted ? `Accepted ${accepted}` : `${imported ? 'Imported' : 'Read'} ${read}`;
  const ending = accepted ? replaced ? '' : ' · replacement date not recorded'
    : replaced ? ' · acceptance date not recorded' : ' · acceptance and replacement dates not recorded';
  return [replaced ? `${first} · replaced ${replaced}` : first, who + ending];
}

/** Earlier accepted readings, read only, beside the accepted one. */
export function EarlierReadings({ earlier, more = 0 }: { earlier: EarlierReading[]; more?: number }) {
  if (!earlier.length) return null;
  return <details className="rp-earlier">
    <summary>Earlier readings ({earlier.length + more})</summary>
    <p className="small">Read only. Search uses the accepted reading above.</p>
    {earlier.map((reading, index) => {
      const [first, second] = earlierLines(reading);
      return <details key={index} className="rp-earlier-row">
        <summary><b>{first}</b><span className="small">{second}</span></summary>
        <p className="rp-earlier-text">{readingWords(reading.text, reading.recognition.unavailable)}</p>
      </details>;
    })}
    {more > 0 && <p className="small">{more === 1 ? '1 older reading is kept in the record folder.' : `${more} older readings are kept in the record folder.`}</p>}
    {earlier.some(reading => !recordDate(reading.acceptedAt)) &&
      <p className="small">Readings accepted before MultiWell recorded acceptance dates show the date they were read instead.</p>}
  </details>;
}

export function RecognitionProvenance({ value, compact, connection, hasPositions, acceptedAt, earlier, earlierMore }: {
  value: Provenance; compact?: boolean; connection?: string; hasPositions?: boolean;
  acceptedAt?: string | null; earlier?: EarlierReading[]; earlierMore?: number;
}) {
  const accepted = recordDate(acceptedAt);
  const imported = value.method === 'page_xml_import';
  const day = new Date(value.completed_at);
  const date = Number.isNaN(day.getTime()) ? '' : day.toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric',
  });
  const name = value.model_name || value.model_id;
  const via = value.connection_label || connection || value.engine;
  const local = !value.destination || value.destination === 'This Mac';
  if (compact) return <small data-part="provenance">{[via, local ? 'this Mac' : 'leaves this Mac'].filter(Boolean).join(' · ')}</small>;
  const facts: Fact[] = imported ? [
    ['Source', 'PAGE XML file, imported'], ['Made by', value.engine || 'Not reported'],
    ...(date ? [['Imported on', date] as Fact] : []),
    ...(accepted ? [['Accepted on', accepted] as Fact] : []),
  ] : [
    ['Model', name],
    ...(via ? [['Connection', via] as Fact] : []),
    ['Where it ran', local ? 'This Mac' : via ? `Left this Mac, to ${via}` : 'Left this Mac'],
    ...(date ? [['Read on', date] as Fact] : []),
    ...(accepted ? [['Accepted on', accepted] as Fact] : []),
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
    {earlier && <EarlierReadings earlier={earlier} more={earlierMore} />}
  </div>;
}
