// Remembering a folder is not done on a screen: a folder opened through the earlier pages is remembered through the
// workspace verbs as soon as its listing has settled. Start itself is replaced by Your vaults (vaults-screen.tsx).
import { useEffect, useRef } from 'react';
import type { BrowseController } from './mediawell-browse-controller';

/** Remembers each folder the person opens, once its listing has settled, by the existing "remember" verb.
 *  A folder already remembered under the same name and size is not remembered again. It is silent on success: no
 *  progress or "remembered" message appears over the folder; a failure still shows its message. */
export function useRememberOpenedFolders(browse: BrowseController) {
  const done = useRef(new Set<string>());
  const { active, workspaces } = browse;
  const key = active?.key, discovery = active?.discovery;
  useEffect(() => {
    if (!active || active.source !== 'folder' || !active.locationId || key!.startsWith('saved:') || active.disconnected) return;
    if (discovery !== 'complete' && discovery !== 'stopped') return;
    if (done.current.has(key!) || workspaces.busy) return;
    done.current.add(key!);
    const same = workspaces.saved.some(row => row.root.name === active.title && row.root.inventoryComplete === active.inventoryComplete && row.root.foundCount === active.foundCount);
    if (!same) void workspaces.remember({ silent: true });
  }, [key, discovery, workspaces.busy, workspaces.saved.length]); // eslint-disable-line react-hooks/exhaustive-deps
}
