import { useEffect, useRef, useState } from 'react';
import { registry } from '../../shared/mediawell-shell.mjs';
import type { Command } from './session-types';
import { taskBridge, type ItemRecord, type RecognitionLayout, type PageXmlScore } from './tasks-api';
import { vaultRefusal } from './vault-api';
import { RecognitionProvenance, readingHasPositions } from './recognition-provenance';
import './page-xml-review.css';

export type PageXmlTarget = { vault: string; path: string; refresh: () => void };

function confidence(score: PageXmlScore | null) {
  return score && `Reported ${score.scope} confidence ${score.value} on a ${score.scale} scale`;
}

export function usePageXmlReview(target: PageXmlTarget | undefined, record: ItemRecord | null, away: boolean,
                                onCommands?: (commands: Command[]) => void) {
  const bridge = taskBridge();
  const proposal = target ? record?.pageXmlProposal : undefined;
  const accepted = record?.accepted.find(entry => entry.field === 'read_text');
  const hasAcceptedReading = record?.accepted.some(entry => entry.field === 'read_text');
  const details = proposal ? proposal.details : accepted?.pageXml;
  const key = target ? `${target.vault}/${target.path}` : '';
  const revision = record?.revision;
  const drawingKey = `${key}:${proposal?.id ?? accepted?.recognition?.record_entry ?? ''}`;
  const [shown, setShown] = useState('');
  const [focus, setFocus] = useState<{ key: string; id: string } | null>(null);
  const [status, setStatus] = useState<{ key: string; busy: boolean; error?: string; message?: string }>({ key: '', busy: false });
  const inFlight = useRef(false);
  const current = status.key === key ? status : null;
  const available = !!record && record.original === 'available' && record.checked !== false && !away;
  const canImport = !!bridge?.importPageXml && !!target && available && !proposal;
  const canDiscard = !!bridge?.decidePageXml && !!target && !!revision && !!proposal;
  const canAccept = canDiscard && available && !proposal?.activeChanged;
  const layout = available ? proposal ? details?.layout : details?.layout ?? accepted?.recognition?.layout : null;
  const hasLines = readingHasPositions(layout);
  const showLines = hasLines && shown === drawingKey;
  const toggleLines = () => setShown(showLines ? '' : drawingKey);

  async function apply(action: 'import' | 'accept' | 'discard') {
    if (inFlight.current || !target || !bridge) return;
    if (action === 'import' ? !canImport : action === 'accept' ? !canAccept : !canDiscard) return;
    inFlight.current = true;
    setStatus({ key, busy: true });
    try {
      const result = action === 'import'
        ? await bridge.importPageXml!(target.vault, target.path)
        : await bridge.decidePageXml!(target.vault, target.path, proposal!.id, action, revision!);
      if (!result.saved) {
        setStatus({ key, busy: false });
        return;
      }
      target.refresh();
      setShown('');
      setStatus({ key, busy: false, message: 'indexPending' in result && result.indexPending
        ? 'Reading accepted. Exact words will find it when the index refreshes.' : undefined });
    } catch (error) {
      target.refresh();
      setStatus({ key, busy: false, error: vaultRefusal(error, 'MultiWell could not complete this PAGE XML action. Reopen the picture and try again.') });
    } finally {
      inFlight.current = false;
    }
  }

  const handlers = useRef<Record<string, () => void>>({});
  handlers.current = {
    'page-xml-import': () => void apply('import'),
    'page-xml-accept': () => void apply('accept'),
    'page-xml-discard': () => void apply('discard'),
    'page-xml-lines': toggleLines,
  };
  const offered = [
    canImport && !current?.busy && 'page-xml-import',
    canAccept && !current?.busy && 'page-xml-accept',
    canDiscard && !current?.busy && 'page-xml-discard',
    hasLines && 'page-xml-lines',
  ].filter(Boolean).join(',');
  useEffect(() => {
    const commands = offered ? offered.split(',').map(id => ({
      id, label: registry.byId(id)!.label, shortcut: '', context: true, run: () => handlers.current[id]?.(),
    })) : [];
    onCommands?.(commands);
    return () => onCommands?.([]);
  }, [onCommands, offered]);

  const actions = proposal ? <div className="px-actions">
    <button type="button" className="sr-btn pri" disabled={!canAccept || current?.busy} onClick={() => void apply('accept')}>{hasAcceptedReading ? 'Replace the accepted reading with this one' : 'Accept this reading'}</button>
    <button type="button" className="sr-btn" disabled={!canDiscard || current?.busy} onClick={() => void apply('discard')}>{hasAcceptedReading ? 'Keep the accepted reading, discard this one' : 'Discard this reading'}</button>
  </div> : canImport ? <button type="button" className="sr-btn" disabled={current?.busy}
    onClick={() => void apply('import')}>Import PAGE XML…</button> : null;
  const panel = (actions || details || current?.error || current?.message) && <section className="sr-part px-review" aria-label="PAGE XML reading">
    {proposal && <><h3>Waiting for review</h3><div className="sr-entry">
      <h3>Imported reading (PAGE XML) · waits for review</h3>
      <p>{proposal.text || 'No text found'}</p>
      <RecognitionProvenance value={proposal.recognition} />
      {proposal.activeChanged && <p>The accepted reading changed since this file was imported. Discard this reading and import the file again.</p>}
      {!available && <p>Open the original used for this reading to accept it.</p>}
    </div></>}
    {details?.confidence && <small>{confidence(details.confidence)}</small>}
    {details?.warning && <p className="sr-none">{details.warning}</p>}
    {hasLines && <button type="button" className="sr-btn" aria-pressed={showLines} onClick={toggleLines}>{showLines ? 'Hide lines' : 'Show lines'}</button>}
    {showLines && layout && <ReadingLines layout={layout} focus={id => setFocus({ key: drawingKey, id })} />}
    {actions}
    {!proposal && canImport && <small>Add a reading made in another tool, such as Transkribus or eScriptorium, from its PAGE XML export.</small>}
    {current?.busy && <p className="sr-none" role="status">Working on this reading…</p>}
    {current?.error && <p className="sr-none" role="alert">{current.error}</p>}
    {current?.message && <p className="sr-none" role="status">{current.message}</p>}
  </section>;
  const overlay = showLines && layout ? (image: HTMLImageElement | null) =>
    <PageXmlOverlay image={image} layout={layout} focused={focus?.key === drawingKey ? focus.id : null} /> : undefined;
  return { panel, overlay };
}

type LineLayout = Pick<RecognitionLayout, 'width_px' | 'height_px' | 'lines'>;

export function ReadingLines({ layout, focus }: { layout: LineLayout; focus: (id: string) => void }) {
  return <ol aria-label="Lines in reading order" className="px-lines">
    {layout.lines.map(line => <li key={line.id}><button type="button" className="px-line"
      onFocus={() => focus(line.id)} onClick={() => focus(line.id)}>
      {line.text || 'Empty line'}
      {line.confidence && <small>{confidence(line.confidence)}</small>}
    </button></li>)}
  </ol>;
}

export function PageXmlOverlay({ image, layout, focused }: {
  image: HTMLImageElement | HTMLCanvasElement | null; layout: LineLayout; focused: string | null;
}) {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const { width_px: width, height_px: height } = layout;
  useEffect(() => {
    if (!image) return;
    const measure = () => {
      const box = image.getBoundingClientRect();
      const naturalWidth = image instanceof HTMLImageElement ? image.naturalWidth : image.width;
      const naturalHeight = image instanceof HTMLImageElement ? image.naturalHeight : image.height;
      const scale = Math.min(naturalWidth / width, naturalHeight / height);
      const renderScale = Math.min(box.width / naturalWidth, box.height / naturalHeight);
      // The checked thumbnail only scales pixels. Allow its one-pixel rounding.
      setSize(scale > 0 && Math.abs(naturalWidth - width * scale) <= 1 && Math.abs(naturalHeight - height * scale) <= 1 && renderScale > 0
        ? { width: naturalWidth * renderScale, height: naturalHeight * renderScale } : null);
    };
    measure();
    image.addEventListener('load', measure);
    const observer = new ResizeObserver(measure);
    observer.observe(image);
    return () => { observer.disconnect(); image.removeEventListener('load', measure); };
  }, [image, width, height]);
  if (!image || !size) return null;
  const points = (coordinates: [number, number][]) => coordinates.map(([x, y]) => `${x},${y}`).join(' ');
  return <svg className="px-overlay" aria-hidden="true" style={size} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
    {layout.lines.map(line => <g key={line.id} className={focused === line.id ? 'focused' : undefined}>
      {line.polygon_px && <polygon points={points(line.polygon_px)} vectorEffect="non-scaling-stroke" />}
      {line.baseline_px && <polyline points={points(line.baseline_px)} vectorEffect="non-scaling-stroke" />}
    </g>)}
  </svg>;
}
