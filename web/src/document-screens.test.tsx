// Renderer fixture for the Document screen: the real folder screen and controller on a synthetic folder, never imported
// by the application entry. desktop/tests/document-screen.browser.cjs builds and serves it with a fake engine that
// answers over HTTP under the app's page policy, and drives it. `window.fixtureBrowse` is how a test asks for a page.
import { useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { useBrowse, type BrowseController } from './mediawell-browse-controller';
import { FolderScreen } from './folder-screen';
import './session-styles.css';
import './mediawell-views.css';

declare global { interface Window { fixtureBrowse?: BrowseController } }

const LOCATION = 'a'.repeat(32);
window.archiveDesktop = { browse: {
  openFolder: async () => ({ opened: true, location: { locationId: LOCATION, engineEpoch: 'epoch-1', name: 'Exhibition research', displayPath: '/made/up/Exhibition research', discovery: 'running', inventoryComplete: false, foundCount: 0, foundBytes: 0, skipped: 0, limitReached: false } }),
  close: async () => ({}),
} } as unknown as Window['archiveDesktop'];

function Harness() {
  const browse = useBrowse([]);
  window.fixtureBrowse = browse;
  const opened = useRef(false);
  useEffect(() => { if (!opened.current) { opened.current = true; void browse.openFolder(); } }, [browse]);
  const nothing = () => {};
  return <div className="mw-app mw-view-folder">
    <FolderScreen browse={browse} shell={{ bindings: { palette: '⌘⇧P', cheat: '⌘/' }, onPalette: nothing, onCheat: nothing, onSettings: nothing, heading: { current: null }, findInput: { current: null } }} onOpenSource={nothing} />
  </div>;
}
document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme') ?? 'light';
createRoot(document.getElementById('root')!).render(<Harness />);
