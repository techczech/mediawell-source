// The Document screen (contracts: document) for PDFs: page thumbnails down the left, the page readable in the middle
// with its words selectable, previous and next page, and the three states the contract names: Has text, Scanned and
// Password. Text, Markdown, HTML, RTF, Word and ODT files (ticket 25) read in the same screen as one sanitised, read-only
// page of words: page thumbnails and page turning do not apply to them and are not drawn, and two quiet notes (a guessed
// text encoding, a long file cut short) sit under the toolbar in the same plain style as the opening note.
// PDF figures are read on demand. The folder controller keeps the selection and the gallery position; this file reads only through
// document-reader.ts and writes nothing anywhere. Presentations open as slides from a PDF the engine makes, and sheets,
// old word processors and EPUB as its text: the engine does that work apart from the request, so this screen shows a
// quiet Preparing note until it is done, and names a tool that is missing. The screen has no control for any of it. A password lives in this screen's form until it is handed to the
// reader, once, and goes no further. Inside a vault the document's readable record sits beside the page (source-record.tsx);
// a document whose folder is disconnected is not opened, the page area says so, and the page asked for is kept for when it is back.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { ChevronLeft, ChevronRight, Eye, EyeOff, FileWarning, Images, ListPlus, Lock, TriangleAlert } from 'lucide-react';
import type { SourcePlace } from './tasks-api';
import type { BrowseController } from './mediawell-browse-controller';
import { BrowseRequestError, isDisconnected } from './mediawell-browse-api';
import type { CollectionItem } from './mediawell-browse-state';
import { refOf } from './mediawell-browse-text';
import { DocumentRefused, isMadeFormat, isSlides, isTextFormat, openMadeText, openReader, openTextReader, preparedForm, type Reader, type TextReader } from './document-reader';
import { FigurePanel } from './document-figure-panel';
import type { PdfFigure } from './document-figures';
import { documentFormat } from '../../shared/document-read.mjs';
import { AppWindow } from './app-window';
import { SourceAway, SourceRecord, type SourceEvidence } from './source-record';
import './document-screen.css';

export type DocumentShell = {
  bindings: { palette?: string; cheat?: string };
  onPalette: () => void;
  onCheat: () => void;
  onSettings: () => void;
};

const SIDE_PAD = 48;
const PAGE_WIDTH_MOST = 860;
const THUMB_ROW = 148;
const THUMB_SPARE = 4;
const LOCKED_THUMBS = 6;

const count = (value: number) => value.toLocaleString('en-GB');

/** What this screen reads from a live folder: PDFs, HTML, RTF, Word, ODT, presentations, sheets, old word processors and EPUB (kind document) and plain text and Markdown (kind text). Other documents keep selecting. */
export const isReadableDocument = (item: CollectionItem) => {
  const format = documentFormat(item.name);
  return !!format && !!refOf(item) && (item.kind === 'document' || (item.kind === 'text' && (format === 'text' || format === 'markdown')));
};

type Reading =
  | { state: 'opening' }
  | { state: 'preparing' }
  | { state: 'locked'; wrong: boolean; busy: boolean }
  | { state: 'open'; reader: Reader; scanned: boolean }
  | { state: 'text'; reader: TextReader; note?: string }
  | { state: 'failed'; message: string };

const failedText = (error: unknown, name: string) => error instanceof DocumentRefused || error instanceof BrowseRequestError ? error.message
  : isTextFormat(name) || isMadeFormat(name) ? 'This document could not be read. It may be damaged. The original is unchanged.' : 'This PDF could not be read. It may be damaged. The original is unchanged.';

/** One open reader for one source: opened on arrival and on each password, closed on leaving. */
function useReading(item: CollectionItem, onLost: () => void) {
  const [reading, setReading] = useState<Reading>({ state: 'opening' });
  const held = useRef<Reader | TextReader | null>(null);
  const turn = useRef(0);
  const ref = refOf(item);
  const key = ref ? `${ref.locationId}:${ref.itemId}:${ref.revision}` : '';
  const lost = useRef(onLost);
  lost.current = onLost;
  const stopping = useRef<AbortController | null>(null);

  const failed = useCallback((error: unknown) => {
    if (isDisconnected(error)) lost.current();
    setReading({ state: 'failed', message: failedText(error, item.name) });
  }, [item.name]);

  const open = useCallback((password?: string) => {
    const mine = ++turn.current;
    const current = () => mine === turn.current;
    stopping.current?.abort();
    const stop = stopping.current = new AbortController();
    void (async () => {
      if (!ref || item.sizeBytes === null) { setReading({ state: 'failed', message: `This ${isTextFormat(item.name) || isMadeFormat(item.name) ? 'document' : 'PDF'} is no longer available from its folder.` }); return; }
      try {
        if (isTextFormat(item.name)) {
          const reader = await openTextReader(ref, item.name, item.sizeBytes, stop.signal);
          if (!current()) { void reader.close(); return; }
          held.current = reader;
          setReading({ state: 'text', reader });
          return;
        }
        let made = false, size = item.sizeBytes;
        if (isMadeFormat(item.name)) {
          const form = await preparedForm(ref, stop.signal, () => { if (current()) setReading({ state: 'preparing' }); });
          if (!current()) return;
          if (form.state !== 'ready') { setReading({ state: 'failed', message: form.message ?? 'This document could not be read. It may be damaged. The original is unchanged.' }); return; }
          if (!form.pdfBytes) {
            const reader = await openMadeText(ref, form.textBytes ?? 0, stop.signal);
            if (!current()) { void reader.close(); return; }
            held.current = reader;
            setReading({ state: 'text', reader, note: [form.message, form.truncated ? 'Only the start of this document was kept.' : null].filter(Boolean).join(' ') || undefined });
            return;
          }
          made = true;
          size = form.pdfBytes;
        }
        const reader = await openReader(ref, size, password, stop.signal, made);
        if (!current()) { void reader.close(); return; }
        held.current = reader;
        setReading({ state: 'open', reader, scanned: false });
        // Whatever ends the document ends this screen's reading. A scan check that fails with it adds nothing to that.
        void reader.fatal.then(error => { if (current()) failed(error); });
        void reader.scanned().then(scanned => { if (current() && scanned) setReading({ state: 'open', reader, scanned }); }, () => {});
      } catch (error) {
        if (!current()) return;
        if (error instanceof DocumentRefused && (error.reason === 'password' || error.reason === 'wrong-password')) { setReading({ state: 'locked', wrong: error.reason === 'wrong-password', busy: false }); return; }
        failed(error);
      }
    })();
  }, [key, failed]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setReading({ state: 'opening' });
    open();
    return () => { turn.current++; stopping.current?.abort(); void held.current?.close(); held.current = null; };
  }, [open]);

  const unlock = useCallback((password: string) => {
    setReading(current => current.state === 'locked' ? { ...current, busy: true } : current);
    open(password);
  }, [open]);
  return { reading, unlock, failed };
}

/** The left column. A very long document stays cheap: only the rows near the view exist. */
function Pages({ reader, pages, page, onPick }: { reader: Reader; pages: number; page: number; onPick: (page: number) => void }) {
  const list = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 600 });
  const measure = () => { const box = list.current; if (box) setView({ top: box.scrollTop, height: box.clientHeight }); };
  useEffect(() => {
    measure();
    const box = list.current;
    if (!box || typeof ResizeObserver === 'undefined') return;
    const watcher = new ResizeObserver(measure);
    watcher.observe(box);
    return () => watcher.disconnect();
  }, []);
  // The page in hand stays in view however it was reached.
  useLayoutEffect(() => {
    const box = list.current;
    if (!box) return;
    const top = (page - 1) * THUMB_ROW;
    if (top < box.scrollTop) box.scrollTop = top;
    else if (top + THUMB_ROW > box.scrollTop + box.clientHeight) box.scrollTop = top + THUMB_ROW - box.clientHeight;
    measure();
  }, [page]);
  const first = Math.max(1, Math.floor(view.top / THUMB_ROW) + 1 - THUMB_SPARE);
  const last = Math.min(pages, Math.ceil((view.top + view.height) / THUMB_ROW) + THUMB_SPARE);
  const live = useRef({ first, last });
  live.current = { first, last };
  const rows = [];
  for (let number = first; number <= last; number++) rows.push(<Thumb key={number} reader={reader} number={number} top={(number - 1) * THUMB_ROW} on={number === page} onPick={onPick} live={live} />);
  return <aside className="do-pages" data-part="pages" aria-label="Pages">
    <div className="do-secbar"><span>Pages</span></div>
    <div className="do-pgl" ref={list} onScroll={measure}><div className="do-pgt" style={{ height: pages * THUMB_ROW }}>{rows}</div></div>
  </aside>;
}

function Thumb({ reader, number, top, on, onPick, live }: { reader: Reader; number: number; top: number; on: boolean; onPick: (page: number) => void; live: RefObject<{ first: number; last: number }> }) {
  const [picture, setPicture] = useState<string | null>(null);
  useEffect(() => {
    let here = true;
    reader.thumbnail(number, () => here && number >= live.current.first && number <= live.current.last).then(url => { if (here) setPicture(url); }, () => { /* the page says so when it is opened */ });
    return () => { here = false; };
  }, [reader, number, live]);
  return <button type="button" className={`do-pgw${on ? ' sel' : ''}`} style={{ top }} aria-label={`Page ${count(number)}`} aria-current={on ? 'page' : undefined} onClick={() => onPick(number)}>
    <span className="do-pg">{picture && <img src={picture} alt="" draggable={false} />}</span><em>{count(number)}</em>
  </button>;
}

/** The page, sized to read comfortably, with its words laid over it so they can be selected and copied. */
type FigureFocus = { figure: PdfFigure };

function Sheet({ reader, page, focus, onFailed }: { reader: Reader; page: number; focus: FigureFocus | null; onFailed: (error: unknown) => void }) {
  const [broken, setBroken] = useState(false);
  const mid = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [drawnPage, setDrawnPage] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (focus && drawnPage === page) target.current?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [focus, drawnPage, page]);
  useEffect(() => {
    const box = mid.current;
    if (!box) return;
    const measure = () => setWidth(Math.max(320, Math.min(box.clientWidth - SIDE_PAD, PAGE_WIDTH_MOST)));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const watcher = new ResizeObserver(measure);
    watcher.observe(box);
    return () => watcher.disconnect();
  }, []);
  useEffect(() => { mid.current?.scrollTo?.({ top: 0 }); }, [page]);
  // The old page's words go before this page is painted; its late work is cancelled and can no longer reach the slot.
  useLayoutEffect(() => {
    if (!width || !canvas.current || !words.current) return;
    const slot = words.current;
    slot.replaceChildren();
    const drawing = reader.draw(page, canvas.current, width);
    const stale = new AbortController();
    let here = true;
    setBroken(false);
    drawing.done.then(drawn => {
      if (!drawn || !here) return;
      setDrawnPage(page);
      return reader.textLayer(page, slot, width, stale.signal);
    }).catch(error => {
      if (!here) return;
      // One bad page leaves the rest readable; a lost source or a stuck file ends the reading.
      if (error instanceof BrowseRequestError || (error instanceof DocumentRefused && error.reason === 'timeout')) onFailed(error); else setBroken(true);
    });
    return () => { here = false; stale.abort(); drawing.cancel(); };
  }, [reader, page, width, onFailed]);
  const bounds = focus?.figure.bounds;
  return <section className="do-mid" ref={mid} data-part="page" aria-label={`Page ${count(page)}`} tabIndex={0}>
    <div className="do-sheet">
      <canvas ref={canvas} /><div ref={words} className="do-words" />
      {bounds && drawnPage === page && <div ref={target} className="do-figure-focus" aria-hidden="true" style={{
        inset: `${bounds.top * 100}% ${(1 - bounds.right) * 100}% ${(1 - bounds.bottom) * 100}% ${bounds.left * 100}%`,
      }} />}
      {broken && <p className="do-broken" role="alert">This page could not be shown. The other pages may still open.</p>}
    </div>
  </section>;
}

function LockCard({ wrong, busy, onUnlock }: { wrong: boolean; busy: boolean; onUnlock: (password: string) => void }) {
  const [value, setValue] = useState('');
  const [shown, setShown] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, [wrong, busy]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!value || busy) return;
    const password = value;
    setValue('');
    onUnlock(password);
  };
  return <form className="do-lock" onSubmit={submit} autoComplete="off" data-state="locked">
    <span className="do-lk"><Lock size={26} aria-hidden="true" /></span>
    <b>This PDF has a password.</b>
    <span className="do-mut">Enter it to read the file. The password is not saved.</span>
    {wrong && <span className="do-wrong" role="alert">That password did not open this PDF. Try it again.</span>}
    <div className="do-row">
      <span className="do-pw">
        <Lock size={15} aria-hidden="true" />
        <input ref={input} type={shown ? 'text' : 'password'} aria-label="Password" value={value} onChange={event => setValue(event.target.value)} maxLength={1024} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} disabled={busy} />
        <button type="button" className="do-clr" aria-label={shown ? 'Hide password' : 'Show password'} onClick={() => setShown(current => !current)}>{shown ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}</button>
      </span>
      <button type="submit" className="do-btn pri" disabled={!value || busy}><span>{busy ? 'Reading…' : 'Read file'}</span></button>
    </div>
  </form>;
}

/** The one page of a text-like document: Markdown and plain text as written, HTML and converted documents as sanitised nodes. */
function TextSheet({ reader, onCut, onFailed }: { reader: TextReader; onCut: () => void; onFailed: (error: unknown) => void }) {
  const slot = useRef<HTMLDivElement>(null);
  const html = reader.content.html !== null;
  // Anything that goes wrong building the page ends in the calm document message, never an uncaught error.
  useLayoutEffect(() => {
    if (!html || !slot.current) return;
    try { if (reader.show(slot.current).cut) onCut(); } catch { onFailed(new DocumentRefused('unreadable')); }
  }, [reader, html, onCut, onFailed]);
  return <section className="do-mid do-textmid" data-part="page" aria-label="Document text" tabIndex={0}>
    <article className={`do-text${html ? ' do-html' : ''}`}>{html ? <div ref={slot} /> : <pre className="do-plain">{reader.content.text}</pre>}</article>
  </section>;
}

/** What the person should not take on trust: a guessed encoding, a long file cut short, a file with no words. */
function TextNotes({ reader, cut, note }: { reader: TextReader; cut: boolean; note?: string }) {
  const { encoding, truncated: shortened, text } = reader.content;
  const truncated = shortened || cut;
  const notes = [
    encoding?.basis === 'guessed' ? `This file does not say how its text is encoded, so MultiWell guessed ${encoding.label}. Some characters may look wrong.` : null,
    truncated ? 'Only the start of this document is shown. The rest is not shown.' : null,
    text.trim() ? null : 'This document has no text to show.',
    note ?? null,
  ].filter((note): note is string => note !== null);
  return notes.length ? <div className="do-note" data-part="notes" role="status">{notes.map(note => <span key={note}>{note}</span>)}</div> : null;
}

export function DocumentScreen({ browse, shell, documents, active, title, notices, status, evidence }: {
  browse: BrowseController;
  shell: DocumentShell;
  /** The documents of the folder in the folder's own order. */
  documents: CollectionItem[];
  active: CollectionItem;
  title: string;
  /** Messages about the folder that sit above the page. */
  notices?: ReactNode;
  /** The screen's own note at the bottom left. */
  status?: ReactNode;
  /** Inside a vault: the document's readable record, and whether its folder is away. */
  evidence?: SourceEvidence | null;
}) {
  const index = documents.findIndex(item => item.id === active.id);
  const back = () => browse.setMode('gallery');
  return <AppWindow
    back={{ label: `Back to ${title}`, onBack: back }}
    location={<span className="do-loc">{index >= 0 ? `Document ${count(index + 1)} of ${count(documents.length)}` : 'Document'}</span>}
    bindings={shell.bindings} onPalette={shell.onPalette} onCheat={shell.onCheat} onSettings={shell.onSettings} status={status}>
    {evidence?.away
      ? <div className="do" role="group" aria-label="Document">{notices}<div className="do-body">
          <section className="do-mid still" data-part="page"><SourceAway away={evidence.away} /></section>
          <SourceRecord item={active} evidence={evidence} page={active.name.toLowerCase().endsWith('.pdf') ? browse.leaf?.page ?? 1 : undefined} />
        </div></div>
      : <Reading key={`${active.id}:${active.revision}`} item={active} browse={browse} notices={notices} onBack={back}
          evidence={evidence} />}
  </AppWindow>;
}

export function SelectionDocument({ item, place, onLost }: {
  item: CollectionItem; place?: SourcePlace; onLost: () => void;
}) {
  const page = place && ('page' in place ? place.page : 'slide' in place ? place.slide : undefined);
  const figure = place && 'page' in place ? place.figure : undefined;
  return <Reading item={item} asked={page ? { id: item.id, page, token: 0, figure } : null}
    onLost={onLost} embedded />;
}

function Reading({ item, browse, notices, onBack, evidence, asked: initial, onLost, embedded = false }: {
  item: CollectionItem; browse?: BrowseController; notices?: ReactNode; onBack?: () => void; evidence?: SourceEvidence | null;
  asked?: { id: string; page: number; token: number; figure?: number } | null; onLost?: () => void; embedded?: boolean;
}) {
  const actions = evidence?.actions;
  const { reading, unlock, failed } = useReading(item, onLost ?? (() => browse?.recheck()));
  const view = useRef<HTMLDivElement>(null);
  const asked = initial ?? (browse?.leaf?.id === item.id ? browse.leaf : null);
  const citation = evidence?.readingAnchor;
  const [page, setPage] = useState(asked?.page ?? 1);
  const [showFigures, setShowFigures] = useState(!!asked?.figure && !embedded);
  const [figureFocus, setFigureFocus] = useState<FigureFocus | null>(null);
  const pages = reading.state === 'open' ? reading.reader.pages : 0;
  const shown = pages ? Math.min(Math.max(page, 1), pages) : page;
  const turnPage = (to: number) => { setPage(to); setFigureFocus(null); };
  const go = (to: number) => { if (to >= 1 && to <= pages) turnPage(to); };
  // Asked again while here (the same result chosen again): turn to it.
  useEffect(() => { if (asked) { turnPage(asked.page); if (asked.figure && !embedded) setShowFigures(true); } }, [asked?.token]); // eslint-disable-line react-hooks/exhaustive-deps
  // Focus lands on the screen so the arrow keys act at once.
  useEffect(() => { if (!embedded && !view.current?.contains(document.activeElement)) view.current?.focus({ preventScroll: true }); }, [embedded]);

  function key(event: React.KeyboardEvent) {
    const typing = (event.target as HTMLElement).closest('input,textarea,select,[role=dialog]');
    if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'PageUp') { event.preventDefault(); go(shown - 1); }
    else if (event.key === 'ArrowRight' || event.key === 'PageDown') { event.preventDefault(); go(shown + 1); }
    else if (event.key === 'Escape' && onBack) { event.preventDefault(); onBack(); }
  }

  const caption = pages ? `${item.name}, page ${count(shown)} of ${count(pages)}` : item.name;
  const open = reading.state === 'open' ? reading : null;
  const textual = reading.state === 'text' || isTextFormat(item.name) || (isMadeFormat(item.name) && !isSlides(item.name));
  const [cut, setCut] = useState(false);
  const markCut = useCallback(() => setCut(true), []);
  const live = !!open || reading.state === 'text';
  const pdf = documentFormat(item.name) === 'pdf';
  const figuresReader = pdf && open && showFigures ? open.reader : null;
  useEffect(() => () => figuresReader?.figurePreviews.close(), [figuresReader]);
  const requested = useRef<number | undefined>(undefined);
  useEffect(() => {
    requested.current = asked?.figure;
  }, [asked?.token, asked?.figure]);
  const focusRequested = useCallback((figures: PdfFigure[]) => {
    const wanted = requested.current;
    const chosen = figures.find(item => item.number === wanted);
    if (chosen) { requested.current = undefined; setFigureFocus({ figure: chosen }); }
  }, []);
  const figureReader = embedded && pdf && open && asked?.figure ? open.reader : null;
  useEffect(() => {
    const figure = requested.current;
    if (!figureReader || !figure || !asked || shown !== asked.page) return;
    const stop = new AbortController();
    void figureReader.figurePreviews.read(shown, stop.signal).then(result => {
      if (stop.signal.aborted || requested.current !== figure) return;
      focusRequested(result.figures);
    }, () => {});
    return () => stop.abort();
  }, [figureReader, asked?.token, shown, focusRequested]);
  const focus = (figuresReader || embedded) && figureFocus?.figure.page === shown ? figureFocus : null;
  return <div ref={view} className={`do${embedded ? ' do-embedded' : ''}`} tabIndex={-1} onKeyDown={key} role="group" aria-label="Document">
    {notices}
    <div className="do-tool">
      {!textual && <>
        <button type="button" className="do-ico" aria-label="Previous page" onClick={() => go(shown - 1)} disabled={!pages || shown <= 1}><ChevronLeft size={16} aria-hidden="true" /></button>
        <button type="button" className="do-ico" aria-label="Next page" onClick={() => go(shown + 1)} disabled={!pages || shown >= pages}><ChevronRight size={16} aria-hidden="true" /></button>
      </>}
      <span className="do-cap" title={item.name} data-part="page" aria-live="polite">{caption}</span>
      <span className="do-sp" />
      {!embedded && <div className={`do-acts${live ? '' : ' dim'}`} data-part="actions">
        {/* Inside a vault: Add to playlist… and Link to… at the page or slide in view; a text-like document is kept whole. */}
        {live && evidence?.addSelection?.(open ? isSlides(item.name) ? { slide: shown } : { page: shown } : undefined, { className: 'do-btn' })}
        {actions ? actions(open ? isSlides(item.name) ? { slide: shown } : { page: shown } : undefined, { className: 'do-btn' })
          : !evidence?.addSelection && <button type="button" className="do-btn" disabled title="Selections require an open vault."><ListPlus size={15} aria-hidden="true" /><span>Add to a selection</span></button>}
        <button type="button" className="do-btn do-show-figures" disabled={!pdf || !open} aria-pressed={!!figuresReader} onClick={() => {
          setShowFigures(current => !current);
          setFigureFocus(null);
        }}><Images size={15} aria-hidden="true" /><span>Show figures</span></button>
      </div>}
    </div>
    {open?.scanned && <div className="do-scan" data-state="scan" role="status">
      <TriangleAlert size={15} aria-hidden="true" /><span>{evidence ? 'This PDF appears to be scanned. Accepted recognised text is available in Exact words.' : 'This is a scan, so its words cannot be searched yet.'}</span>
      <button type="button" className="do-link" disabled title="Making a folder searchable arrives with the Searchable screen.">Make this folder searchable…</button>
    </div>}
    {pages > 0 && asked && citation?.itemId === item.id && citation.page === asked.page && asked.page > pages &&
      <p className="do-scan" role="status">The page this search result pointed to is no longer in this PDF. Search again to find the current reading.</p>}
    {reading.state === 'text' && <TextNotes reader={reading.reader} cut={cut} note={reading.note} />}
    <div className="do-body">
      {reading.state === 'text' ? <TextSheet reader={reading.reader} onCut={markCut} onFailed={failed} /> : open ? <>
        {!embedded && <Pages reader={open.reader} pages={pages} page={shown} onPick={turnPage} />}
        {embedded && focus ? <figure className="do-embedded-figure" data-part="selection-figure">
          <img src={focus.figure.image} alt={`Figure ${focus.figure.number}, page ${shown}`} />
        </figure> : <Sheet reader={open.reader} page={shown} focus={focus} onFailed={failed} />}
      </> : <>
        {!textual && <aside className="do-pages" data-part="pages" aria-label="Pages">
          <div className="do-secbar"><span>Pages</span></div>
          <div className="do-pgl still">{reading.state === 'locked' && Array.from({ length: LOCKED_THUMBS }, (_, number) => <span key={number} className="do-pgw still"><span className="do-pg"><span className="do-lockov"><Lock size={18} aria-hidden="true" /></span></span></span>)}</div>
        </aside>}
        <section className="do-mid still" data-part="page">
          {reading.state === 'opening' && <p className="do-wait" role="status">Opening…</p>}
          {reading.state === 'preparing' && <p className="do-wait" role="status">Preparing this document…</p>}
          {reading.state === 'locked' && <><div className="do-sheet blank" /><LockCard wrong={reading.wrong} busy={reading.busy} onUnlock={unlock} /></>}
          {reading.state === 'failed' && <div className="do-failed" role="alert"><FileWarning size={26} aria-hidden="true" /><b>{reading.message}</b></div>}
        </section>
      </>}
      {(figuresReader || evidence) && <div className="do-side">
        {figuresReader && <FigurePanel key={shown} onRead={shown === asked?.page ? focusRequested : undefined} reader={figuresReader} page={shown} name={item.name} selected={focus?.figure.number}
          onPick={figure => { go(figure.page); setFigureFocus({ figure }); }}
          addSelection={evidence?.addSelection && (figure => evidence.addSelection?.({ page: figure.page, figure: figure.number }, { className: 'do-btn', inline: true }))} />}
        {evidence && <SourceRecord item={item} evidence={evidence} page={pdf ? shown : undefined} />}
      </div>}
    </div>
  </div>;
}
