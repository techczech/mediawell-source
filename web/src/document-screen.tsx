// The Document screen (contracts: document) for PDFs: page thumbnails down the left, the page readable in the middle
// with its words selectable, previous and next page, and the three states the contract names: Has text, Scanned and
// Password. Add to a selection and Show figures are drawn disabled until the Selection screen and the figures reader
// exist. The folder controller keeps the selection and the gallery position; this file reads only through
// document-reader.ts and writes nothing anywhere. A password lives in this screen's form until it is handed to the
// reader, once, and goes no further.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { ChevronLeft, ChevronRight, Eye, EyeOff, FileWarning, Images, ListPlus, Lock, TriangleAlert } from 'lucide-react';
import type { BrowseController } from './mediawell-browse-controller';
import { BrowseRequestError, isDisconnected } from './mediawell-browse-api';
import type { CollectionItem } from './mediawell-browse-state';
import { refOf } from './mediawell-browse-text';
import { DocumentRefused, openReader, type Reader } from './document-reader';
import { AppWindow } from './app-window';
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

/** PDFs from a live folder are the documents this screen reads; other documents keep selecting until theirs arrive. */
export const isReadableDocument = (item: CollectionItem) => item.kind === 'document' && /\.pdf$/i.test(item.name) && !!refOf(item);

type Reading =
  | { state: 'opening' }
  | { state: 'locked'; wrong: boolean; busy: boolean }
  | { state: 'open'; reader: Reader; scanned: boolean }
  | { state: 'failed'; message: string };

const failedText = (error: unknown) => error instanceof DocumentRefused || error instanceof BrowseRequestError ? error.message : 'This PDF could not be read. It may be damaged. The original is unchanged.';

/** One open reader for one source: opened on arrival and on each password, closed on leaving. */
function useReading(item: CollectionItem, onLost: () => void) {
  const [reading, setReading] = useState<Reading>({ state: 'opening' });
  const held = useRef<Reader | null>(null);
  const turn = useRef(0);
  const ref = refOf(item);
  const key = ref ? `${ref.locationId}:${ref.itemId}:${ref.revision}` : '';
  const lost = useRef(onLost);
  lost.current = onLost;
  const stopping = useRef<AbortController | null>(null);

  const failed = useCallback((error: unknown) => {
    if (isDisconnected(error)) lost.current();
    setReading({ state: 'failed', message: failedText(error) });
  }, []);

  const open = useCallback((password?: string) => {
    const mine = ++turn.current;
    const current = () => mine === turn.current;
    stopping.current?.abort();
    const stop = stopping.current = new AbortController();
    void (async () => {
      if (!ref || item.sizeBytes === null) { setReading({ state: 'failed', message: 'This PDF is no longer available from its folder.' }); return; }
      try {
        const reader = await openReader(ref, item.sizeBytes, password, stop.signal);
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
function Sheet({ reader, page, onFailed }: { reader: Reader; page: number; onFailed: (error: unknown) => void }) {
  const [broken, setBroken] = useState(false);
  const mid = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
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
    drawing.done.then(drawn => drawn && here ? reader.textLayer(page, slot, width, stale.signal) : undefined).catch(error => {
      if (!here) return;
      // One bad page leaves the rest readable; a lost source or a stuck file ends the reading.
      if (error instanceof BrowseRequestError || (error instanceof DocumentRefused && error.reason === 'timeout')) onFailed(error); else setBroken(true);
    });
    return () => { here = false; stale.abort(); drawing.cancel(); };
  }, [reader, page, width, onFailed]);
  return <section className="do-mid" ref={mid} data-part="page" aria-label={`Page ${count(page)}`} tabIndex={0}>
    <div className="do-sheet"><canvas ref={canvas} /><div ref={words} className="do-words" />{broken && <p className="do-broken" role="alert">This page could not be shown. The other pages may still open.</p>}</div>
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

export function DocumentScreen({ browse, shell, documents, active, title, notices, status }: {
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
}) {
  const index = documents.findIndex(item => item.id === active.id);
  const back = () => browse.setMode('gallery');
  return <AppWindow
    back={{ label: `Back to ${title}`, onBack: back }}
    location={<span className="do-loc">{index >= 0 ? `Document ${count(index + 1)} of ${count(documents.length)}` : 'Document'}</span>}
    bindings={shell.bindings} onPalette={shell.onPalette} onCheat={shell.onCheat} onSettings={shell.onSettings} status={status}>
    <Reading key={`${active.id}:${active.revision}`} item={active} browse={browse} notices={notices} onBack={back} />
  </AppWindow>;
}

function Reading({ item, browse, notices, onBack }: { item: CollectionItem; browse: BrowseController; notices?: ReactNode; onBack: () => void }) {
  const { reading, unlock, failed } = useReading(item, browse.recheck);
  const view = useRef<HTMLDivElement>(null);
  const asked = browse.leaf?.id === item.id ? browse.leaf : null;
  const [page, setPage] = useState(asked?.page ?? 1);
  const pages = reading.state === 'open' ? reading.reader.pages : 0;
  const shown = pages ? Math.min(Math.max(page, 1), pages) : page;
  const go = (to: number) => { if (to >= 1 && to <= pages) setPage(to); };
  // Asked again while here (the same result chosen again): turn to it.
  useEffect(() => { if (asked) setPage(asked.page); }, [asked?.token]); // eslint-disable-line react-hooks/exhaustive-deps
  // Focus lands on the screen so the arrow keys act at once.
  useEffect(() => { if (!view.current?.contains(document.activeElement)) view.current?.focus({ preventScroll: true }); }, []);

  function key(event: React.KeyboardEvent) {
    const typing = (event.target as HTMLElement).closest('input,textarea,select,[role=dialog]');
    if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'PageUp') { event.preventDefault(); go(shown - 1); }
    else if (event.key === 'ArrowRight' || event.key === 'PageDown') { event.preventDefault(); go(shown + 1); }
    else if (event.key === 'Escape') { event.preventDefault(); onBack(); }
  }

  const caption = pages ? `${item.name}, page ${count(shown)} of ${count(pages)}` : item.name;
  const open = reading.state === 'open' ? reading : null;
  return <div ref={view} className="do" tabIndex={-1} onKeyDown={key} role="group" aria-label="Document">
    {notices}
    <div className="do-tool">
      <button type="button" className="do-ico" aria-label="Previous page" onClick={() => go(shown - 1)} disabled={!pages || shown <= 1}><ChevronLeft size={16} aria-hidden="true" /></button>
      <button type="button" className="do-ico" aria-label="Next page" onClick={() => go(shown + 1)} disabled={!pages || shown >= pages}><ChevronRight size={16} aria-hidden="true" /></button>
      <span className="do-cap" data-part="page" aria-live="polite">{caption}</span>
      <span className="do-sp" />
      <div className={`do-acts${open ? '' : ' dim'}`} data-part="actions">
        <button type="button" className="do-btn" disabled title="Selections arrive with the Selection screen."><ListPlus size={15} aria-hidden="true" /><span>Add to a selection</span></button>
        <button type="button" className="do-btn" disabled title="Figures arrive with the figures reader."><Images size={15} aria-hidden="true" /><span>Show figures</span></button>
      </div>
    </div>
    {open?.scanned && <div className="do-scan" data-state="scan" role="status">
      <TriangleAlert size={15} aria-hidden="true" /><span>This is a scan, so its words cannot be searched yet.</span>
      <button type="button" className="do-link" disabled title="Making a folder searchable arrives with the Searchable screen.">Make this folder searchable…</button>
    </div>}
    <div className="do-body">
      {open ? <>
        <Pages reader={open.reader} pages={pages} page={shown} onPick={setPage} />
        <Sheet reader={open.reader} page={shown} onFailed={failed} />
      </> : <>
        <aside className="do-pages" data-part="pages" aria-label="Pages">
          <div className="do-secbar"><span>Pages</span></div>
          <div className="do-pgl still">{reading.state === 'locked' && Array.from({ length: LOCKED_THUMBS }, (_, number) => <span key={number} className="do-pgw still"><span className="do-pg"><span className="do-lockov"><Lock size={18} aria-hidden="true" /></span></span></span>)}</div>
        </aside>
        <section className="do-mid still" data-part="page">
          {reading.state === 'opening' && <p className="do-wait" role="status">Opening…</p>}
          {reading.state === 'locked' && <><div className="do-sheet blank" /><LockCard wrong={reading.wrong} busy={reading.busy} onUnlock={unlock} /></>}
          {reading.state === 'failed' && <div className="do-failed" role="alert"><FileWarning size={26} aria-hidden="true" /><b>{reading.message}</b></div>}
        </section>
      </>}
    </div>
  </div>;
}
