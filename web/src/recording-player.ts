// The one player behind the Recording screen. It owns a single media element that is not part of any screen,
// so playback goes on when the person goes back to the folder (the element keeps playing while detached);
// the Recording screen only places the element in its stage and drives it. Media bytes come from the checked
// read-only content route for a folder source (/api/browse/items/.../content, single byte ranges answered by the
// engine) or the library's own media route for an imported one; nothing here builds or accepts a path.
import { useSyncExternalStore } from 'react';
import type { CollectionItem } from './mediawell-browse-state';

export type PlaybackState = { key: string | null; time: number; duration: number; playing: boolean; volume: number; failed: boolean; ready: boolean };
const IDLE: PlaybackState = { key: null, time: 0, duration: 0, playing: false, volume: 1, failed: false, ready: false };

/** The address of a recording's bytes: the engine's checked range route, never a file path. */
export function mediaUrl(item: CollectionItem): string | null {
  if (item.source === 'catalogue') return item.catalogueId || item.id ? `/api/media/${encodeURIComponent(item.catalogueId ?? item.id)}` : null;
  return item.locationId && item.revision ? `/api/browse/items/${item.locationId}/${item.id}/content?revision=${item.revision}` : null;
}

export class Playback {
  private el: HTMLVideoElement | null = null;
  private pending: number | null = null;
  private listeners = new Set<() => void>();
  private snapshot: PlaybackState = IDLE;

  /** The media element; created on first use. The Recording screen appends it to its stage. */
  get element(): HTMLVideoElement {
    if (!this.el) {
      const el = document.createElement('video');
      el.preload = 'metadata';
      el.playsInline = true;
      el.controls = false;
      el.setAttribute('aria-label', 'Recording');
      for (const type of ['timeupdate', 'seeked', 'play', 'pause', 'ended', 'durationchange', 'volumechange', 'loadedmetadata', 'error', 'emptied']) el.addEventListener(type, () => this.sync(type));
      this.el = el;
    }
    return this.el;
  }

  private sync(type?: string) {
    const el = this.el!;
    if (type === 'loadedmetadata' && this.pending !== null) { el.currentTime = this.clamp(this.pending); this.pending = null; }
    const failed = this.snapshot.key !== null && !!el.error;
    this.snapshot = { key: this.snapshot.key, time: el.currentTime || 0, duration: Number.isFinite(el.duration) ? el.duration : 0, playing: !el.paused && !el.ended && !failed,
      volume: el.volume, failed, ready: el.readyState >= 1 };
    this.listeners.forEach(listener => listener());
  }

  private clamp(seconds: number) { const d = this.el!.duration; return Math.max(0, Number.isFinite(d) ? Math.min(seconds, d) : seconds); }

  /** Makes `key` the playing recording. Opening the one already loaded keeps it playing where it is,
   *  unless a moment is given. A moment seeks there and leaves playback paused until Play. */
  load(key: string, url: string, at?: number) {
    const el = this.element;
    if (this.snapshot.key === key) { if (at !== undefined) this.seek(at); return; }
    el.pause();
    this.pending = at ?? null;
    this.snapshot = { ...IDLE, key, volume: el.volume };
    el.src = url;
    this.sync();
  }

  seek(seconds: number) {
    const el = this.element;
    if (el.readyState >= 1) el.currentTime = this.clamp(seconds); else this.pending = seconds;
    this.sync();
  }
  skip(delta: number) { this.seek((this.el?.currentTime ?? 0) + delta); }
  toggle() { const el = this.element; if (el.paused || el.ended) void el.play().catch(() => this.sync('error')); else el.pause(); }
  setVolume(volume: number) { this.element.volume = Math.min(1, Math.max(0, volume)); }

  /** Stops and forgets the recording: the folder screen is gone. */
  stop() {
    if (!this.el) return;
    this.el.pause();
    this.el.removeAttribute('src');
    this.el.load();
    this.pending = null;
    this.snapshot = { ...IDLE, volume: this.el.volume };
    this.listeners.forEach(listener => listener());
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getState = () => this.snapshot;
}

/** The app's one player. */
export const playback = new Playback();
export const usePlayback = (player: Playback = playback) => useSyncExternalStore(player.subscribe, player.getState);
