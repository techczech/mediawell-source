import { registrationReview, registrationOutcome } from '../../shared/mediawell-registration.mjs';
// Typed client for the engine's fixed /api/browse routes and the imported-library adapter.
// Folder grants come only from the native dialog (window.archiveDesktop.browse); these calls
// take issued references, never a path. The window's session supplies engine authentication.
import type { BrowseAvailability, BrowseItem, BrowseItemRef, BrowseLocationState, BrowseConvert, BrowsePage, BrowsePrepared, BrowseRead, BrowseText, LinkedText, TextLink, TextLinkState } from './mediawell-browse-types';
import { CATALOGUE_KEY, type CollectionItem } from './mediawell-browse-state';
import { imagePreviewUrl, type Recording } from './session-types';

export class BrowseRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = 'BrowseRequestError'; }
}

async function call<T>(path: string, post: boolean | object = false, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/browse/${path}`, post ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: post === true ? '{}' : JSON.stringify(post), signal } : { signal });
  } catch { throw new BrowseRequestError(signal?.aborted ? 'The request was cancelled.' : 'MultiWell could not be reached.', signal?.aborted ? -1 : 0); }
  if (!response.ok) {
    let message = 'MultiWell could not complete this folder request.';
    try { const body = await response.json(); if (typeof body?.detail === 'string') message = body.detail; } catch { /* keep the fixed text */ }
    throw new BrowseRequestError(message, response.status);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new BrowseRequestError('MultiWell returned an empty response.', 503);
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read(); if (part.done) break;
      bytes += part.value.length;
      if (bytes > 4 * 1024 * 1024) throw new BrowseRequestError('The response exceeds its 4 MiB page budget.', 413);
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return JSON.parse(await new Blob(chunks as BlobPart[]).text()) as T;
}

export const browseApi = {
  workspaces: (offset = 0, signal?: AbortSignal) => call<{ workspaces: import('./mediawell-browse-types').SavedWorkspace[]; nextOffset: number | null }>(`workspaces?offset=${offset}&limit=10`, false, signal),
  workspace: (id: string, offset = 0, generation?: string, signal?: AbortSignal) => call<import('./mediawell-browse-types').WorkspacePage>(`workspaces/${id}?limit=250&offset=${offset}${generation ? `&generation=${generation}` : ''}`, false, signal),
  remember: (locationId: string, view: import('./mediawell-browse-types').WorkspaceView, workspace?: string) => call<{ workspaceId: string; inventoryNextOffset: number | null }>(workspace ? `workspaces/${workspace}/append` : 'remember', { locationId, view }),
  saveView: (id: string, view: import('./mediawell-browse-types').WorkspaceView) => call(`workspaces/${id}/view`, { view }),
  state: (location: string, signal?: AbortSignal) => call<BrowseLocationState>(`locations/${location}`, false, signal),
  availability: (location: string, signal?: AbortSignal) => call<BrowseAvailability>(`locations/${location}/availability`, false, signal),
  page: (location: string, cursor: string | null, limit = 100, signal?: AbortSignal) =>
    call<BrowsePage>(`locations/${location}/items?limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`, false, signal),
  stop: (location: string, signal?: AbortSignal) => call<BrowseLocationState>(`locations/${location}/stop`, true, signal),
  resume: (location: string, signal?: AbortSignal) => call<BrowseLocationState>(`locations/${location}/resume`, true, signal),
  /** Checks the issued source revision without reading its contents. */
  inspect: (ref: BrowseItemRef, signal?: AbortSignal) =>
    call<BrowseItem & { sourceStamp?: string }>(`${item(ref)}?revision=${ref.revision}`, false, signal),
  /** A text item's own content: strict UTF-8, at most 512 KiB, shown as plain text. */
  text: (ref: BrowseItemRef, signal?: AbortSignal) => call<BrowseText>(`${item(ref)}/text?revision=${ref.revision}`, false, signal),
  /** One byte range of a source through the checked reader, at most 1 MiB. */
  read: (ref: BrowseItemRef, offset: number, length: number, signal?: AbortSignal) => call<BrowseRead>(`${item(ref)}/read?revision=${ref.revision}&offset=${offset}&length=${length}`, false, signal),
  /** A Word, RTF or ODT file as HTML from macOS textutil in the engine (untrusted), at most 1.5 MiB of it. */
  convert: (ref: BrowseItemRef, signal?: AbortSignal) => call<BrowseConvert>(`${item(ref)}/convert?revision=${ref.revision}`, false, signal),
  /** Asks the engine to make this file's PDF or text, and says where that stands. Never waits for the conversion. */
  prepare: (ref: BrowseItemRef, signal?: AbortSignal) => call<BrowsePrepared>(`${item(ref)}/prepare?revision=${ref.revision}`, true, signal),
  /** One byte range of what was made, at most 1 MiB, in the shape of `read`. */
  derived: (ref: BrowseItemRef, output: 'pdf' | 'text', offset: number, length: number, signal?: AbortSignal) => call<BrowseRead>(`${item(ref)}/derived?revision=${ref.revision}&output=${output}&offset=${offset}&length=${length}`, false, signal),
  association: (ref: BrowseItemRef, signal?: AbortSignal) => call<TextLinkState>(`${item(ref)}/association?revision=${ref.revision}`, false, signal),
  linkedText: (ref: BrowseItemRef, signal?: AbortSignal) => call<LinkedText>(`${item(ref)}/associated-text?revision=${ref.revision}`, false, signal),
  /** Only after the person confirmed this exact pair; the engine refuses anything else. */
  link: (target: BrowseItemRef, text: BrowseItemRef) => call<TextLink>('associations', { target: refOf(target), text: refOf(text), confirmed: true }),
  unlink: (target: BrowseItemRef) => call<{ target: BrowseItemRef; removed: boolean }>('associations/remove', { target: refOf(target) }),
};

function item(ref: BrowseItemRef) { return `items/${ref.locationId}/${ref.itemId}`; }
const refOf = (ref: BrowseItemRef): BrowseItemRef => ({ locationId: ref.locationId, itemId: ref.itemId, revision: ref.revision });

/** An engine that restarted or revoked the grant no longer knows the location: reconnect, not empty. */
export const isCancelled = (error: unknown) => error instanceof BrowseRequestError && error.status === -1;
export const isDisconnected = (error: unknown) => error instanceof BrowseRequestError && (error.status === 0 || error.status === 404 || error.status === 409 || error.status === 503);

/** The imported library through the same collection interface. Canonical source ids, strict
 *  media routes (`/api/images/<id>`), pending state and counts are carried over unchanged; no
 *  row is added or copied and nothing is started. */
export function catalogueItems(rows: Recording[]): CollectionItem[] {
  return rows.map(row => ({
    id: row.id, source: 'catalogue', locationId: null, revision: null, name: row.title, folder: '',
    kind: row.media_kind, availability: row.source_available === false ? 'missing' : 'available',
    sizeBytes: row.size_bytes ?? null, width: row.width, height: row.height, duration: row.duration, catalogueId: row.id,
    previewState: row.media_kind === 'image' && row.source_available !== false ? 'available' : 'unsupported',
    previewUrl: row.media_kind === 'image' && row.source_available !== false ? imagePreviewUrl(row, row.id) : null,
    status: row.status,
  }));
}

export { CATALOGUE_KEY };

/** Same fixed registration routes used by the native content broker. */
export const registrationApi: import('./mediawell-browse-types').RegistrationOperations = {
  review: async selection => registrationReview(await call('registration/review', { selection: selection.map(refOf) })),
  confirm: async authority => registrationOutcome(await call('registration/confirm', authority)),
  cancel: async authority => registrationOutcome(await call('registration/cancel', authority)),
  outcome: async operationId => registrationOutcome(await call(`registration/${encodeURIComponent(operationId)}`)),
};

export const selectedTaskApi: import('./mediawell-browse-types').SelectedTaskOperations = {
  plan: async catalogueIds => {
    const bridge = window.archiveDesktop?.browse;
    if (!bridge?.taskPlan) throw new Error('Selected processing needs the desktop app.');
    return bridge.taskPlan([...catalogueIds]);
  },
  action: async (operationId, action) => {
    const bridge = window.archiveDesktop?.browse;
    if (!bridge?.taskAction) throw new Error('Selected processing needs the desktop app.');
    return bridge.taskAction(operationId,action);
  },
};
