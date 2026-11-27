// What the window knows of a vault, and the words it uses for it. The verbs are `archiveDesktop.vaults`
// (desktop/mediawell-vaults.mjs): they carry ids, one-use pick tokens and display text, never a path.
import type { BrowseLocationState } from './mediawell-browse-types';

export type AwayReason = 'not-connected' | 'moved' | 'replaced' | 'no-access' | 'try-again';
type Place = { name: string; displayPath: string; disk: string | null };
export type Standing = { state: 'available' } | { state: 'away'; reason: AwayReason };
export type VaultFolder = Place & Standing & { folderId: string; keptAt?: string; copiedFrom?: { vaultId: string; folderId: string } };
export type VaultRecord = Place & Standing;
export type VaultView = {
  vaultId: string; name: string; createdAt: string; lastOpenedAt: string | null; localOnly: boolean; localOnlyLocked?: true;
  folders: VaultFolder[]; record: VaultRecord; durabilityUnconfirmed?: true;
};
export type VaultOpened = { opened: true; released: string[]; searchable: boolean; copyFallback?: { folderId: string; disk: string | null }; vault: Omit<VaultView, 'folders'> & { folders: (VaultFolder & { location: BrowseLocationState | null })[] } };
export type Pick = Place & { pick: string };
export type Suggestion = { suggestion: Pick | null; existing: Place | null };
type Saved = { durabilityUnconfirmed?: true };

export type CopyProgress =
  | { state: 'copying'; total: number; files: number; bytes: number; needed: number }
  | { state: 'failed'; detail: string }
  | { state: 'complete'; vaultId: string; keptAside?: string[]; checkMode?: 'quick' | 'every-file' };

export type VaultBridge = {
  list(): Promise<{ vaults: VaultView[] }>;
  keepCopyPlan?(vault: string, folder: string): Promise<{ total: number; needed: number; free: number }>;
  keepCopyStart?(vault: string, folder: string, target: string | null): Promise<{ id: string }>;
  keepCopyStatus?(id: string): Promise<CopyProgress>;
  keepCopyPause?(id: string): Promise<void>;
  keepCopyUpdatePlan?(vault: string, folder: string): Promise<{ total: number; needed: number; free: number; keptBytes: number; needsReceiptRepair?: true }>;
  keepCopyCancelPlan?(vault: string, folder: string): Promise<boolean>;
  keepCopyUpdate?(vault: string, folder: string, checkEveryFile?: boolean): Promise<{ id: string }>;
  keepCopyRemove?(vault: string, folder: string): Promise<{ removed: false } | ({ removed: true; cleanupPending?: true; detachedOnly?: true } & Saved)>;
  chooseFolders(): Promise<{ chosen: boolean; picks: Pick[] }>;
  chooseRecordFolder(): Promise<{ chosen: false } | ({ chosen: true } & Pick)>;
  suggestRecordFolder(name: string, picks: string[]): Promise<Suggestion>;
  create(name: string, picks: string[], record: string): Promise<VaultView>;
  rename(vault: string, name: string): Promise<{ vaultId: string; name: string } & Saved>;
  addFolders(vault: string, picks: string[]): Promise<VaultView>;
  relocateFolder(vault: string, folder: string): Promise<{ relocated: false } | ({ relocated: true; accessReleased: boolean; vault: VaultView } & Saved)>;
  removeFolder(vault: string, folder: string): Promise<{ removed: true; accessReleased: boolean } & Saved>;
  remove(vault: string): Promise<{ removed: true; accessReleased: boolean } & Saved>;
  setRecordFolder(vault: string, pick: string): Promise<VaultView>;
  /** Turning it off is main's own native question: the page cannot answer it. `localOnly` in the answer is what was saved. */
  setLocalOnly(vault: string, value: boolean): Promise<{ vaultId: string; localOnly: boolean; stopFailed?: true } & Saved>;
  open(vault: string): Promise<VaultOpened>;
  close(vault: string): Promise<{ closed: true; accessReleased: boolean }>;
};

export const vaultBridge = () => (typeof window === 'undefined' ? undefined : window.archiveDesktop?.vaults);

/** The fixed refusal text from main, without Electron's "Error invoking remote method" wrapper. */
/** rag_worker/task_runner.RUN_GONE: the run is not this vault's, or is gone. It will not come back, so nothing asks for it again. */
export const RUN_GONE = 'This run no longer exists.';
export const runGone = (error: unknown) => vaultRefusal(error, '') === RUN_GONE;

export function vaultRefusal(error: unknown, fallback = 'MultiWell could not do that. Try again.'): string {
  const text = error instanceof Error ? error.message : '';
  const fixed = text.split('BrowseRefused: ').pop();
  return fixed && fixed !== text && fixed.length <= 300 ? fixed : fallback;
}

const count = (value: number) => value.toLocaleString('en-GB');
export const plural = (value: number, one: string, many = `${one}s`) => `${count(value)} ${value === 1 ? one : many}`;
export const foldersLine = (vault: Pick2<VaultView, 'folders'>) => plural(vault.folders.length, 'folder');
type Pick2<T, K extends keyof T> = { [P in K]: T[P] };

/** An item's path in its vault, as records and the index name it: the folder's id, then where it is inside that folder.
 *  Null for an item of no folder of this vault (the imported library, or a folder that is not listed now). */
export function vaultPath(view: { folders: ({ folderId: string } & { location?: { locationId: string } | null })[] }, item: { locationId: string | null; folder: string; name: string }): string | null {
  const folder = item.locationId ? view.folders.find(entry => entry.location?.locationId === item.locationId) : undefined;
  return folder ? pathIn(folder.folderId, item) : null;
}
/** The same rule for an item already known to be in the folder `folderId`. */
export const pathIn = (folderId: string, item: { folder: string; name: string }) => `${folderId}/${item.folder ? `${item.folder}/` : ''}${item.name}`;

/** Stored use, as the cards say it: today, yesterday, N days ago, N weeks ago. */
export function usedWords(stamp: string | null, now = new Date()): string {
  if (!stamp) return 'Not opened yet';
  const days = Math.floor((startOfDay(now) - startOfDay(new Date(stamp))) / 86_400_000);
  if (days <= 0) return 'Used today';
  if (days === 1) return 'Used yesterday';
  if (days < 14) return `Used ${days} days ago`;
  if (days < 60) return `Used ${Math.floor(days / 7)} weeks ago`;
  return `Used ${Math.floor(days / 30)} months ago`;
}
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** Why a place cannot be reached, in plain words. `subject` is how the sentence names it. */
export function awayWords(subject: string, place: Place & { reason: AwayReason }): string {
  switch (place.reason) {
    case 'not-connected': return place.disk ? `${subject} is on ${place.disk}, which is not connected.` : `${subject} is not connected.`;
    case 'moved': return `${subject} has moved or been renamed.`;
    case 'replaced': return `${subject} is no longer the folder that was chosen.`;
    case 'try-again': return `MultiWell was busy and could not open ${subject}. Try again.`;
    case 'no-access': return `MultiWell cannot open ${subject}. Check that it exists and that MultiWell may read it.`;
  }
}

const awayOf = (vault: Pick2<VaultView, 'folders' | 'record'>) => [...vault.folders, vault.record].filter((place): place is typeof place & { state: 'away'; reason: AwayReason } => place.state === 'away');

/** The one line a vault card or switcher row gives when something of it is away, or null when nothing is. */
export function vaultAwayLine(vault: Pick2<VaultView, 'folders' | 'record'>): string | null {
  const away = awayOf(vault);
  if (!away.length) return null;
  const disks = [...new Set(away.filter(place => place.reason === 'not-connected' && place.disk).map(place => place.disk!))];
  if (away.every(place => place.reason === 'try-again')) return 'MultiWell was busy. Open the vault again.';
  if (disks.length && away.every(place => place.reason === 'not-connected')) return `Disk not connected: ${disks.join(', ')}. Connect it or choose where it moved.`;
  if (disks.length) return `Disk not connected: ${disks.join(', ')}. Some folders also need choosing again.`;
  return 'A folder is not where it was. Open the vault to choose where it moved.';
}

/** The short form for the switcher, where the row has little room. */
export const vaultAwayShort = (vault: Pick2<VaultView, 'folders' | 'record'>) => {
  const line = vaultAwayLine(vault);
  return line && line.startsWith('Disk not connected') ? line.split('.')[0] : line ? line.split('.')[0] + '.' : null;
};

/** Shown beside a result that was saved but whose directory flush could not be confirmed. */
export const UNCONFIRMED = 'MultiWell saved this, but could not confirm that it reached the disk. Check that the disk has room.';
export const NOT_RELEASED = 'MultiWell could not confirm that it let go of the folder access. Quit MultiWell and open it again to be sure.';
