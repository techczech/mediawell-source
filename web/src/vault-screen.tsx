// The vault screen (contracts: vault): the folder screen with the vault's name, switcher, menu, record bar and
// folder chips around it. The grid, the filters, search by name and the item screens are the folder screen's.
import type { ComponentProps } from 'react';
import { FolderScreen } from './folder-screen';
import { useVaultFrame } from './vault-frame';
import type { VaultSession } from './vault-session';
import type { FilesWork } from './files-record';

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
};

export function VaultScreen({ session, onVaults, onNew, onSwitch, onModels, onFind, files, ...screen }: Props) {
  const frame = useVaultFrame({ session, browse: screen.browse, onVaults, onNew, onSwitch, onModels, onFind, heading: screen.shell.heading, files });
  return <FolderScreen {...screen} vault={frame} />;
}
