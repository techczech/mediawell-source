// The Recording screen (contracts: recording): one recording, played straight from its folder through the checked
// read-only path, with its transcript beside it when there is one. Nothing is registered or processed to play it.
// The player is the app's one Playback (recording-player), which outlives this screen, so going back to the folder
// does not stop the sound. Controls the contract does not show (a mini-player in the folder) are not drawn.
// Inside a vault the recording's readable record sits beside the transcript (source-record.tsx); a recording whose
// folder is disconnected shows that notice in place of the player, and a moment asked for is kept for when it is back.
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { AudioLines, FileWarning, ListPlus, MessageSquareText, Pause, Play, Replace, RotateCcw, RotateCw, Sparkles, Volume2 } from 'lucide-react';
import type { BrowseController } from './mediawell-browse-controller';
import type { CollectionItem } from './mediawell-browse-state';
import { stamp } from './session-types';
import { AppWindow } from './app-window';
import { mediaUrl, usePlayback, type Playback } from './recording-player';
import { currentLine, parseTranscript } from './transcript-lines';
import type { PhotoShell } from './photo-screen';
import { SourceAway, SourceRecord, type SourceEvidence } from './source-record';
import './recording-screen.css';

const count = (value: number) => value.toLocaleString('en-GB');
const clock = (seconds: number) => stamp(seconds) || '00:00';

export function RecordingScreen({ browse, shell, player, recordings, active, title, rootUnavailable, notices, status, evidence }: {
  browse: BrowseController;
  shell: PhotoShell;
  player: Playback;
  /** The recordings of the folder in the folder's own order. */
  recordings: CollectionItem[];
  active: CollectionItem;
  title: string;
  rootUnavailable: boolean;
  notices?: ReactNode;
  /** The screen's own note at the bottom left. */
  status?: ReactNode;
  /** Inside a vault: the recording's readable record, and whether its folder is away. */
  evidence?: SourceEvidence | null;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const state = usePlayback(player);
  const key = `${active.source}:${active.id}:${active.revision ?? ''}`;
  const url = mediaUrl(active);
  const away = evidence?.away ?? null;
  const unreadable = active.availability !== 'available' || rootUnavailable || !!away;
  const moment = browse.moment?.id === active.id ? browse.moment : null;
  const mine = state.key === key;
  const index = recordings.findIndex(item => item.id === active.id);
  const moved = unreadable || (mine && state.failed);

  // Playback is begun here, not by the folder: the same recording keeps playing where it is, a moment seeks.
  useEffect(() => { if (url && !unreadable) player.load(key, url, moment?.at); }, [key, url, unreadable, moment?.token]); // eslint-disable-line react-hooks/exhaustive-deps
  // The element lives outside any screen; this screen only shows it, and leaves it playing when it goes.
  useEffect(() => {
    const host = stage.current;
    if (!host || active.kind !== 'video') return;
    const element = player.element;
    host.appendChild(element);
    return () => { if (element.parentNode === host) host.removeChild(element); };
  }, [player, active.kind, key, moved]);

  const time = mine ? state.time : 0;
  /** The moment a playlist or link keeps: where playback is, or the moment asked for until the recording is loaded. */
  const position = mine ? state.time : moment?.at ?? 0;
  const duration = mine && state.duration ? state.duration : active.duration ?? 0;

  const source = browse.text.text;
  const recorded = evidence?.read.state === 'ready' ? evidence.read.record.transcript : null;
  const body = source.state === 'ready' ? source.body : recorded?.text;
  const lines = useMemo(() => body ? parseTranscript(body) : [], [body]);
  const loading = source.state === 'idle' || source.state === 'loading' || evidence?.read.state === 'loading';
  const has = lines.length > 0;
  const now = has && mine ? currentLine(lines, time) : -1;
  const followed = useRef(-1);
  useEffect(() => {
    if (now < 0 || now === followed.current) return;
    followed.current = now;
    (list.current?.children[now] as HTMLElement | undefined)?.scrollIntoView?.({ block: 'nearest' });
  }, [now]);

  const toLine = (at: number | null) => { if (at !== null && url && !moved) player.seek(at); };
  function key_(event: React.KeyboardEvent) {
    if ((event.target as HTMLElement).closest('input,textarea,select,[role=dialog]') || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'Escape') { event.preventDefault(); browse.setMode('gallery'); }
  }

  return <AppWindow
    back={{ label: `Back to ${title}`, onBack: () => browse.setMode('gallery') }}
    location={<span className="rc-loc">{index >= 0 ? `Recording ${count(index + 1)} of ${count(recordings.length)}` : 'Recording'}</span>}
    bindings={shell.bindings} onPalette={shell.onPalette} onCheat={shell.onCheat} onSettings={shell.onSettings} status={status}>
    <div className="rc" role="group" aria-label="Recording" onKeyDown={key_}>
      {notices}
      <div className="rc-body">
        <section className="rc-main">
          <div className="rc-pl" data-part="player">
            <h2 className="rc-title" title={active.name}>{active.name}{duration > 0 && <>, <span className="rc-mut">{clock(duration)}</span></>}</h2>
            {away
              ? <div className="rc-vid moved" data-state="away"><SourceAway away={away} /></div>
              : moved
              ? <div className="rc-vid moved" data-state="moved"><div className="rc-moved" role="alert">
                  <span className="rc-big"><FileWarning size={34} aria-hidden="true" /></span>
                  <b>This recording has moved.</b>
                  {has && <span className="rc-mut">Its transcript is still here.</span>}
                  {browse.canOpen && <button type="button" className="rc-btn pri" onClick={() => void browse.openFolder()}><Replace size={15} aria-hidden="true" /><span>Find the file…</span></button>}
                </div></div>
              : <div className={`rc-vid ${active.kind}`} data-state="player">
                  <div className="rc-frame" ref={stage}>
                    {active.kind === 'audio' && <div className="rc-audio" aria-hidden="true"><AudioLines size={72} /></div>}
                    {!state.playing && <button type="button" className="rc-bigplay" aria-label="Play" onClick={() => player.toggle()} disabled={!mine}><Play size={28} aria-hidden="true" /></button>}
                  </div>
                </div>}
            <div className="rc-wave">
              <input type="range" aria-label="Position in the recording" min={0} max={duration || 1} step={0.1} value={Math.min(time, duration || 1)} disabled={moved || !mine || !duration}
                style={{ '--at': `${duration ? Math.min(100, (time / duration) * 100) : 0}%` } as React.CSSProperties} onChange={event => player.seek(Number(event.target.value))} />
            </div>
            <div className="rc-trans" role="group" aria-label="Playback">
              <button type="button" className="rc-ico" aria-label="Back 10 seconds" disabled={moved || !mine} onClick={() => player.skip(-10)}><RotateCcw size={18} aria-hidden="true" /></button>
              <button type="button" className="rc-pp" aria-label={state.playing ? 'Pause' : 'Play'} disabled={moved || !mine} onClick={() => player.toggle()}>{state.playing ? <Pause size={17} aria-hidden="true" /> : <Play size={17} aria-hidden="true" />}</button>
              <button type="button" className="rc-ico" aria-label="Forward 10 seconds" disabled={moved || !mine} onClick={() => player.skip(10)}><RotateCw size={18} aria-hidden="true" /></button>
              <span className="rc-time" data-part="time">{clock(time)} <span className="rc-mut">/ {clock(duration)}</span></span>
              <span className="rc-sp" />
              <label className="rc-vol"><Volume2 size={17} aria-hidden="true" /><input type="range" aria-label="Volume" min={0} max={1} step={0.05} value={state.volume} onChange={event => player.setVolume(Number(event.target.value))} /></label>
            </div>
          </div>
          <div className="rc-acts" data-part="actions">
            {/* Inside a vault: Add to playlist… and Link to… at the position now, in whole seconds (playlists.tsx). */}
            {!moved && evidence?.addSelection?.({ start: position, end: position }, { className: 'rc-btn pri', up: true, start: true }, true)}
            {evidence?.actions ? evidence.actions({ start: Math.floor(position), end: Math.floor(position) }, { className: 'rc-btn', up: true, start: true })
              : !evidence?.addSelection && <button type="button" className="rc-btn pri" disabled title="Selections require an open vault."><ListPlus size={15} aria-hidden="true" /><span>Add this moment to a selection</span></button>}
            <button type="button" className="rc-btn" disabled title="Answers arrive with the Answer screen."><Sparkles size={15} aria-hidden="true" /><span>Summarise this recording</span></button>
          </div>
        </section>
        <aside className="rc-tr" data-part="transcript" aria-label="Transcript">
          <div className="rc-secbar"><span>Transcript</span></div>
          {has
            ? <div className="rc-trl" ref={list} data-state="with">
                {lines.map((entry, i) => <button key={i} type="button" className={`rc-ln${i === now ? ' now' : ''}`} aria-current={i === now ? 'true' : undefined} disabled={entry.at === null || moved}
                  onClick={() => toLine(entry.at)}>
                  <time>{entry.at === null ? '' : clock(entry.at)}</time>
                  <span className="rc-tx">{entry.speaker && <i>{entry.speaker}</i>}{entry.text}</span>
                </button>)}
              </div>
            : loading
              ? <div className="rc-notr" role="status"><span className="rc-mut">Looking for a transcript…</span></div>
              : <div className="rc-notr" data-state="without">
                  <span className="rc-big"><MessageSquareText size={34} aria-hidden="true" /></span>
                  <b>No transcript yet.</b>
                  <span className="rc-mut">{source.state === 'refused' ? source.message : 'Add one you already have, or let MultiWell make one.'}</span>
                  <button type="button" className="rc-btn" disabled={!browse.linkable} onClick={browse.openLink}>Add one you already have…</button>
                  <button type="button" className="rc-btn pri" disabled title="Making a folder searchable arrives with the Searchable screen.">Make this folder searchable…</button>
                </div>}
          {has && <p className="rc-note"><MessageSquareText size={14} aria-hidden="true" /><span>Transcripts are made by a model and can contain mistakes.</span></p>}
        </aside>
        {evidence && <SourceRecord item={active} evidence={evidence} />}
      </div>
    </div>
  </AppWindow>;
}
