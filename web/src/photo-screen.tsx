// The Photo screen (contracts: photo): one picture as large as the window allows, a strip of its neighbours,
// one line of file facts, previous and next, Details, and Add to a selection (drawn disabled until the
// Selection screen exists). It works from what the folder listing already holds, so it is the same for a
// picture that was never processed; text the app read is shown, labelled, only when the library holds it.
// The folder controller still owns the one ordering, selection and gallery position; this file is its view.
// Inside a vault the picture's readable record sits beside it (source-record.tsx), and a picture whose folder is
// disconnected shows that notice in place of the picture, never a stand-in preview.
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ChevronLeft, ChevronRight, ListPlus, ScanText, Info } from 'lucide-react';
import type { BrowseController } from './mediawell-browse-controller';
import { fileSize, type CollectionItem } from './mediawell-browse-state';
import type { PreviewQueue } from './mediawell-browse-previews';
import { ORIGIN_LABEL } from './mediawell-browse-text';
import { availabilityText } from './mediawell-source-inspector';
import { kindLabel, usePreview } from './mediawell-source-grid';
import { Picture, Strip } from './mediawell-picture-strip';
import { AppWindow } from './app-window';
import { SourceAway, SourceRecord, type SourceEvidence } from './source-record';
import { usePageXmlReview } from './page-xml-review';
import './photo-screen.css';

export type PhotoShell = {
  bindings: { palette?: string; cheat?: string };
  onPalette: () => void;
  onCheat: () => void;
  onSettings: () => void;
};

const count = (value: number) => value.toLocaleString('en-GB');

/** The one line under the picture: the facts the listing holds, in order, with nothing invented for what it does not. */
export const factsLine = (item: CollectionItem) => [item.name, item.width && item.height ? `${count(item.width)} × ${count(item.height)}` : null].filter(Boolean).join(', ');

type Panel = 'closed' | 'details' | 'text';

export function PhotoScreen({ browse, shell, queue, pictures, active, title, path, rootUnavailable, notices, status, evidence }: {
  browse: BrowseController;
  shell: PhotoShell;
  queue: PreviewQueue;
  /** The pictures of the folder in the folder's own order. */
  pictures: CollectionItem[];
  active: CollectionItem;
  title: string;
  /** The folder's display path, for Details; never an authority. */
  path: string;
  rootUnavailable: boolean;
  /** Messages about the folder that sit above the picture. */
  notices?: ReactNode;
  /** The screen's own note at the bottom left. */
  status?: ReactNode;
  /** Inside a vault: the picture's readable record, and whether its folder is away. */
  evidence?: SourceEvidence | null;
}) {
  const view: RefObject<HTMLDivElement | null> = useRef(null);
  const [panel, setPanel] = useState<Panel>('closed');
  const index = pictures.findIndex(item => item.id === active.id);
  const go = (to: number) => { const next = pictures[to]; if (next) browse.select(next.id, false); };
  const toggle = (which: Exclude<Panel, 'closed'>) => setPanel(current => current === which ? 'closed' : which);
  // Focus lands on the screen so the arrow keys act at once.
  useEffect(() => { if (!view.current?.contains(document.activeElement)) view.current?.focus({ preventScroll: true }); }, []);

  function key(event: React.KeyboardEvent) {
    if ((event.target as HTMLElement).closest('input,textarea,select,[role=dialog]') || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') { event.preventDefault(); go(index - 1); }
    else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') { event.preventDefault(); go(index + 1); }
    else if (event.key === 'Escape') { event.preventDefault(); browse.setMode('gallery'); }
  }

  const read = browse.text.text.state === 'ready' && (browse.text.text.origin === 'extracted' || browse.text.text.origin === 'generated') ? browse.text.text : null;
  const record = evidence?.read.state === 'ready' ? evidence.read.record : null;
  const pageXml = usePageXmlReview(evidence?.pageXml, record, !!evidence?.away, evidence?.onPageXmlCommands);
  const preview = usePreview(queue, active.id, active.previewUrl);
  const refusal = preview?.state === 'failed' ? preview.refusal : undefined;
  const where = active.source === 'catalogue' ? 'Imported library' : [path, active.folder].filter(Boolean).join('/') || 'Top level of the opened folder';
  // The text panel only exists while there is text to show.
  const shown: Panel = panel === 'text' && !read ? 'closed' : panel;

  return <AppWindow
    back={{ label: `Back to ${title}`, onBack: () => browse.setMode('gallery') }}
    location={<span className="ph-loc">{index >= 0 ? `Picture ${count(index + 1)} of ${count(pictures.length)}` : 'Picture'}</span>}
    bindings={shell.bindings} onPalette={shell.onPalette} onCheat={shell.onCheat} onSettings={shell.onSettings} status={status}>
    <div ref={view} className="ph" tabIndex={-1} onKeyDown={key} role="group" aria-label="Photo">
      {notices}
      <div className="ph-row">
        <div className="ph-stage" data-part="picture">
          <button type="button" className="ph-nav l" aria-label="Previous picture" onClick={() => go(index - 1)} disabled={index <= 0}><ChevronLeft size={22} aria-hidden="true" /></button>
          <div className="ph-pic">{evidence?.away ? <SourceAway away={evidence.away} />
            : <Picture item={active} queue={queue} overlay={pageXml.overlay} rootUnavailable={rootUnavailable} onReopen={browse.canOpen ? () => void browse.openFolder() : undefined} />}</div>
          <button type="button" className="ph-nav r" aria-label="Next picture" onClick={() => go(index + 1)} disabled={index < 0 || index >= pictures.length - 1}><ChevronRight size={22} aria-hidden="true" /></button>
          {shown === 'details' && <aside className="ph-det" aria-label="Details">
            <h2>Details</h2>
            <dl>
              <dt>Name</dt><dd className="mw-name" title={active.name}>{active.name}</dd>
              <dt>Kind</dt><dd>{kindLabel[active.kind]}</dd>
              <dt>Size</dt><dd>{fileSize(active.sizeBytes)}</dd>
              {active.width && active.height && <><dt>Dimensions</dt><dd>{count(active.width)} × {count(active.height)} pixels</dd></>}
              <dt>Location</dt><dd>{where}</dd>
              <dt>Original</dt><dd>{availabilityText(active, rootUnavailable, refusal)}</dd>
            </dl>
          </aside>}
          {shown === 'text' && read && <aside className="ph-det ph-text" aria-label="Text the app read">
            <h2>Text the app read</h2>
            <p><span className="ph-madeby">Made by the app</span> {ORIGIN_LABEL[read.origin]} · {read.method}</p>
            {/* Plain text only: rendered as a text node, so markup in it is shown, never interpreted. */}
            <pre>{read.body}</pre>
            {read.truncated && <p className="ph-note">Shortened for display; the library holds the full text.</p>}
          </aside>}
        </div>
        {evidence && <SourceRecord item={active} evidence={{ ...evidence, readingReview: pageXml.panel }} />}
      </div>
      {read && <div className="ph-read" data-state="enriched">
        <ScanText size={16} aria-hidden="true" />
        <span><b>Text the app read in this image</b></span>
        <button type="button" className="ph-link" aria-pressed={shown === 'text'} onClick={() => toggle('text')}>{shown === 'text' ? 'Hide it' : 'Show it'}</button>
        <span className="ph-madeby">Made by the app</span>
      </div>}
      <Strip className="ph-strip" items={pictures} active={active} selectedIds={browse.state.selectedIds} queue={queue} rootUnavailable={rootUnavailable}
        onClick={({ id }) => browse.select(id, false)} empty="No pictures here." />
      <div className="ph-foot">
        <span className="ph-facts" title={active.name} data-part="facts">{factsLine(active)}</span>
        <span className="ph-sp" />
        <div className="ph-acts" data-part="actions">
          {evidence?.addSelection?.(undefined, { className: 'ph-btn pri', up: true })}
          {evidence?.actions ? evidence.actions(undefined, { className: 'ph-btn', up: true })
            : !evidence?.addSelection && <button type="button" className="ph-btn pri" disabled title="Selections require an open vault."><ListPlus size={15} aria-hidden="true" /><span>Add to a selection</span></button>}
          <button type="button" className="ph-btn" aria-pressed={shown === 'details'} onClick={() => toggle('details')}><Info size={15} aria-hidden="true" /><span>Details</span></button>
        </div>
      </div>
    </div>
  </AppWindow>;
}
