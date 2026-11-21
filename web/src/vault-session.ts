// The vaults the window shows and the one it is inside. Every call goes through `archiveDesktop.vaults`;
// the folders of an opened vault are handed to the folder browsing controller as one group, so the vault
// screen is the existing folder browsing over several folders. Nothing is cached beyond this window's page.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { BrowseController } from './mediawell-browse-controller';
import { NOT_RELEASED, UNCONFIRMED, vaultBridge, vaultRefusal, type VaultOpened, type VaultView } from './vault-api';

export type OpenVault = { view: VaultOpened['vault']; searchable: boolean };
export type Note = { id: number; text: string };
/** An away folder that comes back by itself (a disk reconnected) is picked up without being asked. */
const RECHECK_MS = 6000;
const COMES_BACK = new Set(['not-connected', 'moved']);

export function useVaultSession(browse: BrowseController) {
  const bridge = vaultBridge();
  const [vaults, setVaults] = useState<VaultView[] | null>(null);
  const [listError, setListError] = useState('');
  const [current, setCurrent] = useState<OpenVault | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notes, setNotes] = useState<Note[]>([]);
  const alive = useRef(true);
  const busy = useRef(false);
  const known = useRef<VaultView[]>([]);
  const noteId = useRef(0);
  const currentRef = useRef(current);
  currentRef.current = current;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const say = useCallback((...texts: (string | false | undefined)[]) => {
    const fresh = texts.filter((text): text is string => !!text).map(text => ({ id: ++noteId.current, text }));
    if (fresh.length) setNotes(held => [...held, ...fresh]);
  }, []);
  const dismiss = useCallback((id: number) => setNotes(held => held.filter(note => note.id !== id)), []);

  const reload = useCallback(async (): Promise<VaultView[] | null> => {
    if (!bridge) return null;
    try {
      const { vaults: next } = await bridge.list();
      if (!alive.current) return null;
      known.current = next;
      setVaults(next);
      setListError('');
      return next;
    } catch (failure) {
      if (alive.current) setListError(vaultRefusal(failure, 'MultiWell could not read your vaults.'));
      return null;
    }
  }, [bridge]);

  /** Runs one change at a time: a second tap on a card while one is opening does nothing. */
  const exclusive = useCallback(async <T,>(work: () => Promise<T>, fallback: string, label: string | null = null): Promise<T | null> => {
    if (!bridge || busy.current) return null;
    busy.current = true;
    setOpening(label);
    setError('');
    try { return await work(); }
    catch (failure) { if (alive.current) setError(vaultRefusal(failure, fallback)); return null; }
    finally { busy.current = false; if (alive.current) setOpening(null); }
  }, [bridge]);

  const enter = useCallback(async (id: string): Promise<boolean> => {
    const result = await exclusive(async () => {
      const opened = await bridge!.open(id);
      if (!alive.current) return null;
      setNotes([]); // what was said about the last screen is not said again on this one
      browse.leaveGroup();
      browse.openGroup(`vault:${opened.vault.vaultId}`, opened.vault.name, opened.vault.folders.flatMap(folder => folder.location ? [folder.location] : []));
      setCurrent({ view: opened.vault, searchable: opened.searchable });
      if (opened.copyFallback) {
        const { folderId, disk } = opened.copyFallback;
        const copy = opened.vault.folders.find(folder => folder.folderId === folderId);
        if (copy?.location) browse.focusGroup(copy.location.locationId);
        say(`Disk not connected${disk ? `: ${disk}` : ''}. Opened from the kept copy. Connect it or choose where it moved.`);
      }
      const names = opened.released.map(other => known.current.find(entry => entry.vaultId === other)?.name).filter(Boolean);
      say(opened.released.length > 0 && `To make room, MultiWell let go of the folder access of ${names.length ? names.join(', ') : 'another vault'}. Opening it again asks for nothing.`);
      return opened;
    }, 'MultiWell could not open this vault.', id);
    return !!result;
  }, [bridge, browse.leaveGroup, browse.openGroup, exclusive, say]); // eslint-disable-line react-hooks/exhaustive-deps

  const leave = useCallback(() => { browse.leaveGroup(); setCurrent(null); void reload(); }, [browse.leaveGroup, reload]); // eslint-disable-line react-hooks/exhaustive-deps

  /** After a change to the vault's folders: the grants are made again by opening it. */
  const reopen = useCallback(async () => { const id = currentRef.current?.view.vaultId; return id ? enter(id) : false; }, [enter]);

  const addFolder = useCallback(async () => {
    const id = currentRef.current?.view.vaultId;
    if (!id) return;
    const added = await exclusive(async () => {
      const chosen = await bridge!.chooseFolders();
      if (!chosen.chosen) return null;
      return bridge!.addFolders(id, chosen.picks.map(pick => pick.pick));
    }, 'MultiWell could not add that folder.');
    if (added) { await reopen(); say(added.durabilityUnconfirmed && UNCONFIRMED); }
  }, [bridge, exclusive, reopen, say]);

  const relocate = useCallback(async (folderId: string) => {
    const id = currentRef.current?.view.vaultId;
    if (!id) return;
    const moved = await exclusive(() => bridge!.relocateFolder(id, folderId), 'MultiWell could not use that folder.');
    if (moved && moved.relocated) { await reopen(); say(moved.durabilityUnconfirmed && UNCONFIRMED, !moved.accessReleased && NOT_RELEASED); }
  }, [bridge, exclusive, reopen, say]);

  const chooseRecord = useCallback(async () => {
    const id = currentRef.current?.view.vaultId;
    if (!id) return;
    const done = await exclusive(async () => {
      const chosen = await bridge!.chooseRecordFolder();
      return chosen.chosen ? bridge!.setRecordFolder(id, chosen.pick) : null;
    }, 'MultiWell could not use that record folder.');
    if (done) { await reopen(); say(done.durabilityUnconfirmed && UNCONFIRMED); }
  }, [bridge, exclusive, reopen, say]);

  const rename = useCallback(async (name: string): Promise<boolean> => {
    const id = currentRef.current?.view.vaultId;
    if (!id) return false;
    const done = await exclusive(() => bridge!.rename(id, name), 'MultiWell could not rename the vault.');
    if (!done) return false;
    setCurrent(held => held && { ...held, view: { ...held.view, name: done.name } });
    say(done.durabilityUnconfirmed && UNCONFIRMED);
    void reload();
    return true;
  }, [bridge, exclusive, reload, say]);

  /** Local only is one setting of this vault. Turning it off is answered in main's own dialog; what comes back is what was saved. */
  const setLocalOnly = useCallback(async (value: boolean): Promise<boolean | null> => {
    const id = currentRef.current?.view.vaultId;
    if (!id) return null;
    const done = await exclusive(() => bridge!.setLocalOnly(id, value), 'MultiWell could not change Local only.');
    if (!done) return null;
    setCurrent(held => held && held.view.vaultId === id ? { ...held, view: { ...held.view, localOnly: done.localOnly } } : held);
    say(done.durabilityUnconfirmed && UNCONFIRMED, done.stopFailed && 'Local only is on, but MultiWell could not confirm that the work already running has stopped.');
    return done.localOnly;
  }, [bridge, exclusive, say]);

  const removeVault = useCallback(async (): Promise<boolean> => {
    const id = currentRef.current?.view.vaultId;
    if (!id) return false;
    const done = await exclusive(() => bridge!.remove(id), 'MultiWell could not remove the vault.');
    if (!done) return false;
    browse.leaveGroup();
    setCurrent(null);
    say(done.durabilityUnconfirmed && UNCONFIRMED, !done.accessReleased && NOT_RELEASED);
    void reload();
    return true;
  }, [bridge, browse.leaveGroup, exclusive, reload, say]); // eslint-disable-line react-hooks/exhaustive-deps

  // A disk that was away and is back, or a folder that was put back where it was, opens without being asked.
  const places = (view: Pick<VaultView, 'folders' | 'record'>) => [...view.folders.map(folder => [folder.folderId, folder] as const), ['record', view.record] as const];
  const waiting = !!current && !opening && places(current.view).some(([, place]) => place.state === 'away' && COMES_BACK.has(place.reason));
  const id = current?.view.vaultId;
  useEffect(() => {
    if (!bridge || !waiting || !id) return;
    const timer = setInterval(async () => {
      const latest = (await reload())?.find(entry => entry.vaultId === id);
      const held = currentRef.current;
      if (!latest || !held || busy.current || held.view.vaultId !== id) return;
      const now = new Map(places(latest));
      const back = places(held.view).some(([key, place]) => place.state === 'away' && COMES_BACK.has(place.reason) && now.get(key)?.state === 'available');
      if (back) void enter(id);
    }, RECHECK_MS);
    return () => clearInterval(timer);
  }, [bridge, waiting, id, reload, enter]);

  return { available: !!bridge, vaults, listError, reload, current, opening, error, clearError: () => setError(''), notes, say, dismiss, enter, reopen, leave, addFolder, relocate, chooseRecord, rename, removeVault, setLocalOnly };
}
export type VaultSession = ReturnType<typeof useVaultSession>;
