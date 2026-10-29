import { createRoot } from 'react-dom/client';
import { useBrowse } from './mediawell-browse-controller';
import { MediaBrowser } from './mediawell-browser';
const rows: never[] = [];
function Fixture() { const browse = useBrowse(rows); (window as any).registrationBrowse = browse; return <MediaBrowser browse={browse} onOpenSource={() => {}} onManageLibrary={() => {}} />; }
createRoot(document.getElementById('root')!).render(<Fixture />);
