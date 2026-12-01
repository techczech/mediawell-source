import { useEffect, useState, type ReactNode } from 'react';
import type { Reader } from './document-reader';
import type { PdfFigure } from './document-figures';

type Result = { figures: PdfFigure[]; limited: boolean } | 'unavailable' | null;

export function FigurePanel({ reader, page, name, selected, onPick, addSelection, onRead }: {
  addSelection?: (figure: PdfFigure) => ReactNode;
  onRead?: (figures: PdfFigure[]) => void;
  reader: Reader; page: number; name: string; selected?: number; onPick: (figure: PdfFigure) => void;
}) {
  const [result, setResult] = useState<Result>(null);
  useEffect(() => {
    const stop = new AbortController();
    void reader.figurePreviews.read(page, stop.signal).then(
      figures => { if (!stop.signal.aborted) setResult(figures); },
      () => { if (!stop.signal.aborted) setResult('unavailable'); },
    );
    return () => stop.abort();
  }, [reader, page]);
  useEffect(() => { if (result && result !== 'unavailable') onRead?.(result.figures); }, [result, onRead]);

  return <aside className="do-figures" data-part="figures" aria-label="Figures on this page">
    <h2 className="do-secbar">Figures on this page</h2>
    <div className="do-figures-body">
      {result === null ? <p role="status">Finding figures…</p>
        : result === 'unavailable' ? <p role="status">Figures could not be read on this page.</p>
          : !result.figures.length ? <p role="status">No figures on this page.</p>
            : <>
              <ul>{result.figures.map(figure => <li key={figure.number}>
                <button type="button" className="do-figure" aria-current={selected === figure.number ? 'true' : undefined} onClick={() => onPick(figure)}>
                  <img src={figure.image} alt="" draggable={false} />
                  <b>Figure {figure.number}</b>
                  <span className="do-figure-context">{figure.context || 'No surrounding text is available in this PDF.'}</span>
                  <span className="do-figure-source">{name}, page {figure.page.toLocaleString('en-GB')}</span>
                </button>
                {addSelection?.(figure)}
              </li>)}</ul>
              {result.limited && <p role="status">Only the first {result.figures.length} figures are shown.</p>}
            </>}
    </div>
  </aside>;
}
