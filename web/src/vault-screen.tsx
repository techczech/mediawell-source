// The vault screen (contracts: vault): the folder screen with the vault's name, switcher, menu, record bar and
// folder chips around it. The grid, the filters, search by name and the item screens are the folder screen's.
import { useState, type ComponentProps } from 'react';
import { KeepCopyScreen } from './keep-copy-screen';
import type { CopyProgress, VaultFolder } from './vault-api';
import { FolderScreen } from './folder-screen';
import { useVaultFrame } from './vault-frame';
import type { VaultSession } from './vault-session';
import type { FilesWork } from './files-record';
import type { SourceRoutes } from './source-record';

type Props = Omit<ComponentProps<typeof FolderScreen>, 'vault' | 'onStart' | 'earlier'> & {
  session: VaultSession;
  onVaults: () => void;
  onNew: () => void;
  onSwitch: (id: string) => void;
  /** Opens the Models place of this vault, beside Files. */
  onModels?: () => void;
  /** Enter in the Find box opens Find in this vault with those words. */
  onFind?: (query: string) => void;
  /** Files: where the inspector hands over to work, and the job running now. */
  files?: FilesWork;
  /** An open item's record panel: where Review proposal and the way back lead. */
  routes?: SourceRoutes;
};

export function VaultScreen({ session, onVaults, onNew, onSwitch, onModels, onFind, files, routes, ...screen }: Props) {
  const [copy, setCopy] = useState<{ folder: VaultFolder; source: string } | null>(null);
  const [showCopy, setShowCopy] = useState(false);
  const [progress, setProgress] = useState<CopyProgress | null>(null);
  const current = session.current!.view;
  const openCopy = (folder: VaultFolder) => {
    if (progress?.state !== 'copying') {
      setProgress(null);
      setCopy({ folder, source: current.vaultId });
    }
    setShowCopy(true);
  };
  const back = () => {
    setShowCopy(false);
    if (!progress) setCopy(null);
  };
  const finish = () => { setCopy(null); setShowCopy(false); setProgress(null); };
  const removed = ({ cleanupPending, detachedOnly }: { cleanupPending?: true; detachedOnly?: true }) => {
    finish();
    void session.reopen().then(() => {
      void session.reload();
      if (detachedOnly) session.say('The copy was removed from the vault. No files were deleted.');
      if (cleanupPending) session.say('The copy was removed from the vault, but MultiWell could not confirm cleanup of its files.');
    });
  };
  const frame = useVaultFrame({ session, browse: screen.browse, onVaults, onNew, onSwitch, onModels, onFind, heading: screen.shell.heading, files, routes, onKeepCopy: openCopy });
  if (copy && !showCopy && progress) {
    const label = progress.state === 'copying' ? `Copying ${copy.folder.name} · ${progress.files} of ${progress.total} files verified`
      : progress.state === 'complete' ? `Copy of ${copy.folder.name} kept` : `Copy of ${copy.folder.name} needs attention`;
    frame.status = <>{frame.status}<button type="button" className="fo-textbtn" onClick={() => setShowCopy(true)}>{label}</button></>;
  }
  return <>
    {!showCopy && <FolderScreen {...screen} vault={frame} />}
    {copy && <KeepCopyScreen key={`${copy.source}/${copy.folder.folderId}`} source={copy.source} folder={copy.folder} vaults={session.vaults ?? []} shell={screen.shell} hidden={!showCopy}
      onBack={back} onProgress={setProgress} onOpen={id => { finish(); onSwitch(id); }} onRemoved={removed} />}
  </>;
}
