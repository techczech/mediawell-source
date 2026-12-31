// Viewport-demand preview loading: at most four requests at once, each cancellable, with
// retained results bounded in both count and bytes. Object URLs are revoked on eviction and
// on dispose, and a response that arrives after its request was cancelled is dropped.
export const PREVIEW_CONCURRENCY = 4;
export const PREVIEW_RETAINED = { entries: 300, bytes: 64 * 1024 * 1024 } as const;

/** The engine refused a checked preview. `detail` is its fixed, path-free text (moved, changed,
 *  replaced or unreadable source), safe to show as recovery guidance. */
export class PreviewRefused extends Error {
  constructor(readonly status: number, readonly detail: string | null) { super('preview refused'); this.name = 'PreviewRefused'; }
}

export type PreviewResult = { state: 'ready'; url: string } | { state: 'failed'; refusal?: string };
export type PreviewPriority = 'normal' | 'selected';
type Waiter = (result: PreviewResult) => void;
type LoadPreview = (signal: AbortSignal) => Promise<Blob>;
type Job = { key: string; load: LoadPreview; waiters: Set<Waiter>; controller: AbortController | null };

export type PreviewDeps = {
  fetchImage: (url: string, signal: AbortSignal) => Promise<Blob>;
  createURL: (blob: Blob) => string;
  revokeURL: (url: string) => void;
};

export const browserPreviewDeps: PreviewDeps = {
  fetchImage: async (url, signal) => {
    const response = await fetch(url, { signal });
    if (!response.ok) {
      let detail: string | null = null;
      try { const body = await response.json(); if (typeof body?.detail === 'string' && body.detail.length <= 300) detail = body.detail; } catch { /* keep the generic text */ }
      throw new PreviewRefused(response.status, detail);
    }
    const mime = response.headers.get('content-type');
    if (url.startsWith('/api/browse/') && mime !== 'image/jpeg') throw new PreviewRefused(415, 'Preview type is unavailable.');
    if (!url.startsWith('/api/browse/')) return response.blob();
    const reader = response.body?.getReader();
    if (!reader) throw new PreviewRefused(409, 'Preview is unavailable.');
    const chunks: Uint8Array[] = []; let bytes = 0;
    try {
      for (;;) {
        const part = await reader.read(); if (part.done) break;
        bytes += part.value.length;
        if (bytes > 512 * 1024) throw new PreviewRefused(413, 'Preview exceeds its size limit.');
        chunks.push(part.value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    const blob = new Blob(chunks as BlobPart[], { type: 'image/jpeg' });
    const signature = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    if (signature[0] !== 255 || signature[1] !== 216) throw new PreviewRefused(409, 'Preview is unavailable.');
    return blob;
  },
  createURL: blob => URL.createObjectURL(blob),
  revokeURL: url => URL.revokeObjectURL(url),
};

export class PreviewQueue {
  private jobs = new Map<string, Job>();
  private pending: Job[] = [];
  // Leave thumbnails in FIFO order. Only the current selection can jump ahead when a slot opens.
  private selected: { job: Job; waiters: Set<Waiter> } | null = null;
  private kept = new Map<string, { url: string; bytes: number }>();
  private keptBytes = 0;
  private active = 0;
  private disposed = false;
  /** Highest number of simultaneous requests seen; for the bounded-concurrency check. */
  peak = 0;
  /** Called when the engine refuses a preview of a source (moved, changed, replaced): the caller rechecks the folder. */
  onRefused: ((status: number) => void) | null = null;
  constructor(private deps: PreviewDeps = browserPreviewDeps, private concurrency = PREVIEW_CONCURRENCY) {}

  get retained() { return { entries: this.kept.size, bytes: this.keptBytes }; }
  get inFlight() { return this.active; }
  get queued() { return this.pending.length; }

  peek(key: string): PreviewResult | null {
    const hit = this.kept.get(key);
    if (!hit) return null;
    this.kept.delete(key); this.kept.set(key, hit); // most recently used last
    return { state: 'ready', url: hit.url };
  }

  /** Ask for a preview; returns a cancel function. Repeated requests for one key share one job. */
  request(key: string, source: string | LoadPreview, onResult: Waiter, priority: PreviewPriority = 'normal'): () => void {
    if (this.disposed) return () => {};
    if (priority === 'selected' && this.selected?.job.key !== key) this.selected = null;
    const hit = this.peek(key);
    if (hit) { onResult(hit); return () => {}; }
    let job = this.jobs.get(key);
    if (!job) {
      const load = typeof source === 'string' ? (signal: AbortSignal) => this.deps.fetchImage(source, signal) : source;
      job = { key, load, waiters: new Set(), controller: null };
      this.jobs.set(key, job);
      this.pending.push(job);
    }
    job.waiters.add(onResult);
    if (priority === 'selected' && !job.controller) {
      this.selected ??= { job, waiters: new Set() };
      this.selected.waiters.add(onResult);
    }
    this.pump();
    return () => this.cancel(key, onResult);
  }

  private cancel(key: string, waiter: Waiter) {
    const job = this.jobs.get(key);
    if (!job) return;
    job.waiters.delete(waiter);
    if (this.selected?.job === job) {
      this.selected.waiters.delete(waiter);
      if (!this.selected.waiters.size) this.selected = null;
    }
    if (job.waiters.size) return;
    // Nobody wants it any more: abandon it, aborting the request if it already started.
    this.jobs.delete(key);
    this.pending = this.pending.filter(other => other !== job);
    job.controller?.abort();
  }

  private pump() {
    while (!this.disposed && this.active < this.concurrency && this.pending.length) {
      const job = this.selected
        ? this.pending.splice(this.pending.indexOf(this.selected.job), 1)[0]
        : this.pending.shift()!;
      this.selected = null;
      job.controller = new AbortController();
      this.active++;
      this.peak = Math.max(this.peak, this.active);
      void this.run(job);
    }
  }

  private async run(job: Job) {
    let result: PreviewResult;
    try {
      const blob = await job.load(job.controller!.signal);
      if (this.jobs.get(job.key) !== job || job.controller!.signal.aborted || this.disposed) result = { state: 'failed' }; // stale: dropped
      else { result = { state: 'ready', url: this.keep(job.key, blob) }; }
    } catch (error) {
      result = error instanceof PreviewRefused && error.detail ? { state: 'failed', refusal: error.detail } : { state: 'failed' };
      if (error instanceof PreviewRefused && this.jobs.get(job.key) === job && !this.disposed) this.onRefused?.(error.status);
    }
    finally { this.active--; }
    if (this.jobs.get(job.key) === job) {
      this.jobs.delete(job.key);
      for (const waiter of job.waiters) waiter(result);
    }
    this.pump();
  }

  forget(key: string) {
    const old = this.kept.get(key);
    if (!old) return;
    this.kept.delete(key);
    this.keptBytes -= old.bytes;
    this.deps.revokeURL(old.url);
  }

  private keep(key: string, blob: Blob): string {
    const url = this.deps.createURL(blob);
    this.forget(key);
    this.kept.set(key, { url, bytes: blob.size });
    this.keptBytes += blob.size;
    while (this.kept.size > 1 && (this.kept.size > PREVIEW_RETAINED.entries || this.keptBytes > PREVIEW_RETAINED.bytes)) {
      this.forget(this.kept.keys().next().value!);
    }
    return url;
  }

  /** Cancels all work and revokes every retained URL. */
  dispose() {
    this.disposed = true;
    for (const job of this.jobs.values()) job.controller?.abort();
    this.jobs.clear(); this.pending = []; this.selected = null;
    for (const value of this.kept.values()) this.deps.revokeURL(value.url);
    this.kept.clear(); this.keptBytes = 0;
  }
}
