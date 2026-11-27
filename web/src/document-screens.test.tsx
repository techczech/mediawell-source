// Renderer fixture for the Document screen: the real folder screen and controller on a synthetic folder, never imported
// by the application entry. Run from the repo root with `~/.local/bin/agent-run -- npm run test:renderer`.
// Its browser driver serves a fake engine over HTTP under the app's page policy and drives `window.fixtureBrowse`.
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useBrowse, type BrowseController } from './mediawell-browse-controller';
import { FolderScreen } from './folder-screen';
import type { SourceRoutes } from './source-record';
import type { VaultFrame } from './vault-frame';
import './session-styles.css';
import './mediawell-views.css';

declare global {
  interface Window {
    fixtureBrowse?: BrowseController;
    fixtureOpenCitedPage?: (itemId: string, page: number) => void;
  }
}

const LOCATION = 'a'.repeat(32);
window.archiveDesktop = { browse: {
  openFolder: async () => ({ opened: true, location: { locationId: LOCATION, engineEpoch: 'epoch-1', name: 'Exhibition research', displayPath: '/made/up/Exhibition research', discovery: 'running', inventoryComplete: false, foundCount: 0, foundBytes: 0, skipped: 0, limitReached: false } }),
  close: async () => ({}),
} } as unknown as Window['archiveDesktop'];

function Harness() {
  const browse = useBrowse([]);
  window.fixtureBrowse = browse;
  const [anchor, setAnchor] = useState<SourceRoutes['readingAnchor']>(null);
  window.fixtureOpenCitedPage = (itemId, page) => {
    setAnchor({ itemId, page, revision: 'fixture-reading' });
    browse.openDocument(itemId, page);
  };
  useEffect(() => { if (browse.mode === 'gallery') setAnchor(null); }, [browse.mode]);
  const opened = useRef(false);
  useEffect(() => { if (!opened.current) { opened.current = true; void browse.openFolder(); } }, [browse]);
  const nothing = () => {};
  // A search result supplies evidence through the folder's vault frame. The
  // ordinary Files clicks still use the fixture's usual folder controller.
  const active = anchor && browse.mode === 'document' ? browse.active : null;
  const vault: VaultFrame | undefined = active ? {
    back: { label: 'Back', onBack: nothing }, location: null, tools: null, findLabel: 'Find',
    above: null, notices: null, status: null, empty: '',
    source: item => item.id === anchor?.itemId ? { read: { state: 'none' }, away: null, readingAnchor: anchor } : null,
  } : undefined;
  const folder = active ? { ...browse, group: { key: active.key, title: active.title, keys: [active.key], focus: null } } : browse;
  return <div className="mw-app mw-view-folder">
    <FolderScreen browse={folder} vault={vault} shell={{ bindings: { palette: '⌘⇧P', cheat: '⌘/' }, onPalette: nothing, onCheat: nothing, onSettings: nothing, heading: { current: null }, findInput: { current: null } }} onOpenSource={nothing} />
  </div>;
}
document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme') ?? 'light';
createRoot(document.getElementById('root')!).render(<Harness />);
