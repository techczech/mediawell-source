// Browse DTOs shared by the window and headless operations (rag_worker/browse_locations.py,
// desktop/mediawell-browse.mjs). Identifiers are issued by the running engine: 32 lowercase
// hexadecimal characters for locations and items, 64 for observed revisions. They are
// revoked when the engine restarts or switches library; they are never paths.

export type BrowseItemRef = { locationId: string; itemId: string; revision: string };

export type BrowseItem = BrowseItemRef & {
  name: string;
  /** Folder below the opened location, for display only ('' at its top level). */
  folder: string;
  kind: 'image' | 'audio' | 'video' | 'document' | 'text' | 'unsupported';
  availability: 'available' | 'changed' | 'missing' | 'unreadable';
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  catalogueId: string | null;
  previewState: 'available' | 'not-prepared' | 'unsupported' | 'failed';
};

export type BrowseDiscovery = 'running' | 'stopping' | 'stopped' | 'complete' | 'failed';

export type BrowseLocationState = {
  locationId: string;
  engineEpoch: string;
  name: string;
  displayPath: string;
  discovery: BrowseDiscovery;
  inventoryComplete: boolean;
  /** Found so far; final only when inventoryComplete. */
  foundCount: number;
  foundBytes: number;
  skipped: number;
  /** Discovery paused after one bounded batch (100,000 new items); not a total limit. Paging to
   *  the end of the found items, or resume, continues it. False after a person's stop. */
  limitReached: boolean;
};

export type BrowsePage = {
  locationId: string;
  engineEpoch: string;
  items: BrowseItem[];
  cursor: string | null;
  foundCount: number;
  discovery: BrowseDiscovery;
  inventoryComplete: boolean;
};

/** The engine's checked answer to "does the granted path still name the bound folder". It is not
 *  derived from discovery metadata and reads directory names only, never a file. */
export type BrowseAvailability = { locationId: string; engineEpoch: string; root: 'available' | 'unavailable' };

export type BrowseOpenResult = { opened: false } | { opened: true; location: BrowseLocationState };

/** A person-confirmed link from a source to an accompanying plain-text file (browse_associations.py).
 *  It lives only as long as this engine and both folders' grants: `remembered` is always false. */
export type TextLink = {
  target: BrowseItemRef;
  text: BrowseItemRef & { name: string | null; folder: string | null; locationName: string | null };
  origin: 'associated-source-text';
  confirmedBy: 'person';
  remembered: false;
  linkedAt: string;
  availability: 'available' | 'changed' | 'missing' | 'unreadable';
};
export type TextLinkState = { target: BrowseItemRef; association: TextLink | null };
export type LinkedText = { association: TextLink; mime: 'text/plain'; text: string };
export type BrowseText = BrowseItemRef & { mime: 'text/plain'; text: string };

/** Size ceilings shared with the engine and the content socket. */
export const BROWSE_LIMITS = { page: 250, read: 1024 * 1024, preview: 512 * 1024, text: 512 * 1024, response: 4 * 1024 * 1024 } as const;

export type BrowseBridge = {
  openFolder(): Promise<BrowseOpenResult>;
  close(locationId: string): Promise<{ locationId: string; revoked: boolean }>;
};
