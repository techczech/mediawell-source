import { useEffect, useRef, useState } from 'react';
import { AudioLines, Pause, Play } from 'lucide-react';
import { SelectionDocument, isReadableDocument } from './document-screen';
import { browseApi } from './mediawell-browse-api';
import { refOf } from './mediawell-browse-text';
import type { CollectionItem } from './mediawell-browse-state';
import type { PreviewQueue } from './mediawell-browse-previews';
import { Picture } from './mediawell-picture-strip';
import { Playback, mediaUrl, usePlayback } from './recording-player';
import { stamp } from './session-types';
import type { OrganisationItem } from './tasks-api';

export const isRecordingItem = (item: CollectionItem) => item.kind === 'audio' || item.kind === 'video';

export async function checkSelectionSource(item: CollectionItem, stamp: string | undefined, signal?: AbortSignal) {
  const ref = refOf(item);
  if (!ref || !stamp || item.availability !== 'available') return false;
  try {
    const checked = await browseApi.inspect(ref, signal);
    return checked.availability === 'available' && checked.sourceStamp === stamp;
  }
  catch { return false; }
}

export function useCheckedSelectionSource(item: CollectionItem | null, stamp: string | undefined, onLost?: () => void) {
  const [checked, setChecked] = useState<string | null>(null);
  const lost = useRef(onLost);
  lost.current = onLost;
  const key = item?.availability === 'available' && stamp ? JSON.stringify([item.locationId, item.id, item.revision, stamp]) : null;
  useEffect(() => {
    setChecked(null);
    if (!item || !key) return;
    const stop = new AbortController();
    void checkSelectionSource(item, stamp, stop.signal).then(ok => {
      if (!stop.signal.aborted) {
        if (ok) setChecked(key);
        else lost.current?.();
      }
    });
    return () => stop.abort();
  }, [key]);
  return key !== null && checked === key;
}

function RecordingMoment({ item, anchor, playing, onFinished, onLost }: {
  item: CollectionItem; anchor: OrganisationItem; playing: boolean; onFinished: () => void; onLost: () => void;
}) {
  const [player] = useState(() => new Playback());
  const host = useRef<HTMLDivElement>(null);
  const state = usePlayback(player);
  const range = anchor.place && 'start' in anchor.place ? anchor.place : null;
  const stoppedAt = useRef<number | null>(null);
  const [started, setStarted] = useState(false);
  const advance = useRef(onFinished);
  advance.current = onFinished;

  useEffect(() => {
    const element = player.element;
    const container = host.current;
    if (container && item.kind === 'video') container.appendChild(element);
    const url = mediaUrl(item);
    if (url) player.load(item.id, url, range?.start ?? 0);
    else onLost();
    const ended = () => { if (playing) advance.current(); };
    element.addEventListener('ended', ended);
    return () => {
      element.removeEventListener('ended', ended);
      element.remove();
      player.stop();
    };
  }, [item.id, item.revision, range?.start]); // The keyed parent owns a single source and starting place.

  useEffect(() => {
    if (state.failed) { onLost(); return; }
    if (playing && state.ready && !started && Math.abs(state.time - (range?.start ?? 0)) < 0.25) {
      setStarted(true);
      void player.element.play().catch(() => {});
    }
  }, [state.ready, state.failed, state.time, playing, started, range?.start, player, onLost]);

  useEffect(() => {
    if (!state.playing || !range || range.end <= range.start || state.time < range.end || stoppedAt.current === range.end) return;
    stoppedAt.current = range.end;
    player.element.pause();
    if (playing) advance.current();
  }, [playing, state.playing, state.time, range, player]);

  return <div className="se-media se-recording" data-part="selection-recording">
    <div ref={host} className="se-recording-frame">
      {item.kind === 'audio' && <AudioLines size={70} aria-hidden="true" />}
      {!state.playing && <button type="button" className="se-bigplay" aria-label="Play" disabled={!state.ready}
        onClick={() => { if (stoppedAt.current !== null) { stoppedAt.current = null; player.seek(range?.start ?? 0); } player.toggle(); }}>
        <Play size={25} aria-hidden="true" />
      </button>}
    </div>
    <div className="se-transport">
      <button type="button" className="se-media-button" disabled={!state.ready} aria-label={state.playing ? 'Pause' : 'Play'}
        onClick={() => player.toggle()}>{state.playing ? <Pause size={15} /> : <Play size={15} />}</button>
      <input type="range" aria-label="Playback position" disabled={!state.ready} min={0} max={state.duration || 0}
        step="any" value={state.time} onChange={event => { stoppedAt.current = null; player.seek(Number(event.target.value)); }} />
      <span>{stamp(state.time)} / {stamp(state.duration)}</span>
    </div>
  </div>;
}

export function SelectionMedia({ item, anchor, queue, playing = false, onFinished, onLost }: {
  item: CollectionItem; anchor: OrganisationItem; queue: PreviewQueue;
  playing?: boolean; onFinished: () => void; onLost: () => void;
}) {
  const checked = useCheckedSelectionSource(item, anchor.source_stamp, onLost);
  if (!checked) return <div className="se-media se-message" role="status">Opening…</div>;
  if (item.kind === 'image') return <div className="se-media se-picture"><Picture item={item} queue={queue} rootUnavailable={false} /></div>;
  if (isRecordingItem(item)) return <RecordingMoment item={item} anchor={anchor} playing={playing} onFinished={onFinished} onLost={onLost} />;
  if (isReadableDocument(item)) return <div className="se-media se-document"><SelectionDocument item={item} place={anchor.place} onLost={onLost} /></div>;
  return <div className="se-media se-message">Open original to view this file.</div>;
}
