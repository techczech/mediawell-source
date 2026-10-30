// Isolated browser fixture: all API and native interactions are synthetic, never forwarded.
// Open /src/archive-desktop.test.html; ?demo=1 exercises the unbridged web UI.
import { createRoot } from 'react-dom/client';
import App from './session-app';
import { inferenceInput, type DesktopState } from './archive-desktop-api';
import type { Recording } from './session-types';
import './session-styles.css';
import './archive-desktop.css';

const fixture: DesktopState = {
  version: 'test-engine',
  models: [
    { id: 'embedding', name: 'Recording search', purpose: 'Search speech and sampled images', size_bytes: 1_500_000_000, status: 'absent', licence: 'Test licence' },
    { id: 'transcription', name: 'Speech transcription', purpose: 'Turn audio into text', size_bytes: 2_500_000_000, status: 'ready' },
    { id: 'generation', name: 'Grounded answers', purpose: 'Answer with source evidence', size_bytes: 3_000_000_000, status: 'ready' },
  ],
  settings: { inference_mode: 'local', remote_url: '', remote_token_set: true, remote_consent: false },
  job: { state: 'idle', phase: '', completed: 0, queued: 0 }, history: [],
};
const calls: { path: string; body: Record<string, unknown> }[] = [];
const native: string[] = [];
let recordings: Recording[] = [];
let failNext = '';
let failTest = false;
let releaseAnswer: (() => void) | null = null;
window.fetch = (async (input, options) => {
  const path = String(input).replace(/^\/api\//, '');
  const body = options?.body ? JSON.parse(String(options.body)) : {};
  calls.push({ path, body });
  const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  if (failNext === path) { failNext = ''; return response({ detail: 'Synthetic failure. Retry this action.' }, 503); }
  if (path.startsWith('status?')) return response({coverage:{total:recordings.length,searchable:0,omitted:recordings.length,pending:recordings.length,failed:0,ineligible:0}});
  if (path === 'status') return response({ recordings: recordings.length, indexed: 0, duration: 0, indexed_duration: 0, errors: 0, passages: 0, visual_passages: 0, silent_recordings: 0, progress: { state: 'idle' } });
  if (path === 'recordings') return response(recordings);
  if (path === 'ask') {
    await new Promise<void>(resolve => { releaseAnswer = resolve; });
    return response({ answer: 'Synthetic answer from synthetic evidence.', hits: [], citations: [], seconds: 0.1 });
  }
  if (path === 'desktop/state') return response({ ...fixture, import_report: fixture.import_report || {} });
  if (path === 'desktop/models/download' || path === 'desktop/models/cancel') {
    const model = fixture.models.find(item => item.id === body.id)!;
    model.status = path.endsWith('cancel') ? 'absent' : 'downloading';
    return response(fixture);
  }
  if (path === 'desktop/import/analyse') return response({counts:{audio:0,video:1,image:0},logical_bytes:80,staging_bytes:0,available_bytes:10000,unsupported:0,rejected:0,complete:true,can_review:true,issues:[],limits:{candidates:10000,zip_bytes:107374182400,member_bytes:34359738368}});
  if (path === 'desktop/import/cancel') return response({cancelled:true});
  if (path === 'desktop/import/preview') return response({ confirmation_id: 'synthetic-confirmation', imported: 1, duplicate: 1, repaired: 0, rejected: 1, errors: [{name:'damaged.zip',reason:'Unsupported ZIP.'}], items: [{ id:'still',name:'still.png',media_kind:'image',width:17,height:11,duration:null,size_bytes:80,action:'import' }] });
  if (path === 'recordings/still/passages') return response([]);
  if (path === 'recordings/still/source') return response({ id:'still',recording_id:'still',title:'Synthetic still',media_kind:'image',duration:null,start:null,end:null,text:'',has_frame:true,width:17,height:11,mime_type:'image/png',media_url:'/api/media/still',frame_url:'/api/media/still',transcript_source:null });
  if (path === 'search') return response({hits:[],seconds:0.01,coverage:{total:1,searchable:0,omitted:1,pending:1,failed:0,ineligible:0,mode:body.mode,media_kind:body.media_kind}});
  if (path === 'desktop/import') {
    assert(body.confirmation_id === 'synthetic-confirmation' && !body.paths, 'Import skipped its confirmation capability');
    fixture.import_report = { imported: 1, duplicate: 1, rejected: 1, errors: [{ name: 'damaged.zip', reason: 'Unsupported ZIP. Select a standard ZIP or recording file.' }] };
    fixture.job = { state: 'idle', phase: 'import', import_id: String(body.confirmation_id), completed: 0, queued: 1, import_report: fixture.import_report };
    recordings = [{ id: 'synthetic-recording', title: 'Synthetic recording', media_kind:'video',width:null,height:null,mime_type:'video/mp4',size_bytes:100,has_video:true,source_available:true,duration: 10, status: 'pending', passages: 0, transcript_source: null, has_audio: true }];
    return response(fixture);
  }
  if (path === 'desktop/process') {
    fixture.job.state = body.action === 'pause' ? 'paused' : 'processing';
    return response(fixture);
  }
  if (path === 'desktop/test-connection') return response({ ok: !failTest, detail: failTest ? 'Worker is unavailable.' : 'archive-search/1 · synthetic worker · compatible models' });
  if (path === 'desktop/settings') {
    if (body.inference_mode === 'remote' && (!body.remote_consent || !body.remote_url || !(body.remote_token === undefined ? fixture.settings.remote_token_set : body.remote_token))) return response({ detail: 'Provide the worker address and credential, and consent to the disclosed transfers.' }, 409);
    fixture.settings = { inference_mode: body.inference_mode, remote_url: body.remote_url, remote_consent: body.remote_consent, remote_token_set: body.remote_token !== undefined ? !!body.remote_token : fixture.settings.remote_token_set } as DesktopState['settings'];
    fixture.history.push({ time: Date.now() / 1000, inference_mode: fixture.settings.inference_mode });
    return response(fixture.settings);
  }
  return response({ detail: `Synthetic fixture has no handler for ${path}.` }, 404);
}) as typeof fetch;
const demo = new URLSearchParams(location.search).has('demo');
if (!demo) window.archiveDesktop = {
  version: 'test-desktop',
  chooseSources: async kind => { native.push(kind); return [`/synthetic/${kind === 'archive' ? 'recordings.zip' : 'recording.mp4'}`]; },
  saveExport: async () => { native.push('export'); return { saved: true }; },
};
// Keep test preferences separate from the human's saved preferences.
localStorage.removeItem('session-search-preferences');
localStorage.removeItem('session-search-preference-history');
createRoot(document.getElementById('root')!).render(<App/>);

// Wait for the same two paint frames used by focus recovery, including hidden Electron.
const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 90))));
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
const dialog = () => document.querySelector('[role="dialog"]');
function button(name: string, scope: ParentNode = document) {
  const found = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(item => (item.getAttribute('aria-label') || item.textContent?.trim()) === name);
  assert(found, `Missing button: ${name}`); return found;
}
async function key(key: string, options: KeyboardEventInit = {}) {
  (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key, code: key === '/' ? 'Slash' : key === ',' ? 'Comma' : `Key${key.toUpperCase()}`, bubbles: true, cancelable: true, ...options }));
  await settle();
}
async function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); await settle();
}
async function paletteCommand(label: string) {
  await key('p', { metaKey: true, shiftKey: true });
  button(label, dialog()!).click(); await settle();
}

async function runKeyboardTests() {
  const passed: string[] = [];
  await settle();
  if (demo) {
    assert(!document.querySelector('.desktop-header-actions'), 'Web demo leaked desktop controls');
    assert(!calls.some(call => call.path.startsWith('desktop/')), 'Web demo requested desktop API');
    await key(',', { metaKey: true });
    assert(dialog()?.textContent?.includes('Settings'), 'Settings keyboard path unavailable without recordings');
    await key('/', { metaKey: true });
    assert(dialog()?.textContent?.includes('Keyboard shortcuts'), 'Help does not work while typing');
    return ['Unbridged web demo has no desktop UI or API calls', 'Settings and keyboard help work with zero recordings'];
  }
  assert(!dialog(), 'First-run package or model setup must not block the Library');
  await key('f', { metaKey: true, shiftKey: true });
  assert(!dialog() && document.activeElement?.getAttribute('aria-label') === 'Search question', 'Desktop dialog trapped the global search command');
  await paletteCommand('Manage models on this Mac');
  assert(button('Download model').disabled, 'Licence was silently accepted');
  const licence = dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  licence.focus(); licence.click(); await settle();
  fixture.models[0].licence='Changed exact licence';
  await paletteCommand('Refresh model and processing status');
  assert(!dialog(), 'Palette refresh unexpectedly reopened model setup');
  await paletteCommand('Manage models on this Mac');
  assert(button('Download model').disabled,'Wrong licence acceptance admitted a download');
  fixture.models[0].licence=undefined;
  await paletteCommand('Refresh model and processing status');
  assert(!dialog(), 'Palette refresh unexpectedly reopened model setup');
  await paletteCommand('Manage models on this Mac');
  assert(button('Download model').disabled,'Missing licence admitted a download');
  fixture.models[0].licence='Test licence';
  await paletteCommand('Refresh model and processing status');
  await paletteCommand('Manage models on this Mac');
  assert(!button('Download model').disabled, 'Restored accepted exact licence did not enable download');
  failNext = 'desktop/models/download';
  button('Download model').focus(); await key('Enter'); button('Download model').click(); await settle();
  assert(dialog()?.textContent?.includes('Synthetic failure'), 'Download failure lost recovery details');
  button('Retry action').click(); await settle();
  assert(dialog()?.textContent?.includes('Downloading'), 'Download retry did not call the API');
  await paletteCommand('Cancel download · Search speech and sampled images');
  assert(calls.some(call => call.path === 'desktop/models/cancel' && call.body.id === 'embedding'), 'Palette cancellation did not call typed endpoint');
  passed.push('First-run model licence, download failure, retry and palette cancellation');
  fixture.models[0].status = 'ready';
  await paletteCommand('Refresh model and processing status');
  await paletteCommand('Manage archive and processing queue');
  for (const label of ['Choose files…','Choose folder…','Choose ZIP…']) {
    const before=calls.filter(call=>call.path==='desktop/import').length;
    button(label).click(); await settle();
    assert(dialog()?.textContent?.includes('Selected, not yet added'), 'Selection analysis was not shown');
    button('Review files').click(); await settle();
    assert(dialog()?.textContent?.includes('Review media import'), 'Import preview was not shown');
    assert(calls.filter(call=>call.path==='desktop/import').length===before, 'Selection wrote the catalogue before confirmation');
    assert(dialog()?.textContent?.includes('17 × 11'), 'Preview omitted true image dimensions');
    button('Add to library').click(); await settle();
  }
  button('Choose files…').click(); await settle();
  button('Review files').click(); await settle();
  const beforeCancel=calls.filter(call=>call.path==='desktop/import').length;
  button('Cancel import').click(); await settle();
  assert(calls.filter(call=>call.path==='desktop/import').length===beforeCancel, 'Cancel submitted an import');
  assert(['files', 'folder', 'archive'].every(kind => native.includes(kind)), 'Native source kinds differ from preload contract');
  assert(dialog()?.textContent?.includes('1 added to library · 1 duplicate · 1 rejected'), 'Import report missing aggregate counts');
  assert(dialog()?.textContent?.includes('damaged.zip'), 'Rejected source missing from aggregate report');
  button('Start processing').click(); await settle();
  button('Pause after recording').click(); await settle();
  button('Resume processing').click(); await settle();
  assert(['start', 'pause', 'resume'].every(action => calls.some(call => call.path === 'desktop/process' && call.body.action === action)), 'Queue actions did not reach API');
  button('Export catalogue and transcripts').click(); await settle();
  assert(native.includes('export'), 'Export did not call preload saveExport');
  fixture.job.state = 'idle';
  await paletteCommand('Refresh model and processing status');
  passed.push('Native files/folder/ZIP import, report, processing start/pause/resume and export');
  recordings.push({id:'still',title:'Synthetic still',media_kind:'image',width:17,height:11,mime_type:'image/png',size_bytes:80,has_video:false,source_available:true,duration:null,status:'pending',passages:0,transcript_source:null,has_audio:false});
  await key('Escape');
  await paletteCommand('Refresh archive coverage');
  document.querySelector<HTMLButtonElement>('.recording-row[title="Synthetic still"]')!.click(); await settle();
  assert(!!document.querySelector('.source-panel img[alt="Synthetic still"]'), 'Pending image could not be inspected before indexing');
  assert(!document.querySelector('.source-panel video'), 'Still image received a player');
  assert(!document.querySelector('.source-panel')?.textContent?.includes('00:00'), 'Still image received a fabricated time');
  assert(document.querySelector('.source-panel')?.textContent?.includes('17 × 11'), 'Image inspection omitted dimensions');
  const mediaFilter=document.querySelector<HTMLSelectElement>('[aria-label="Media type"]')!;
  mediaFilter.value='image'; mediaFilter.dispatchEvent(new Event('change',{bubbles:true})); await settle();
  await setInput(document.querySelector<HTMLInputElement>('[aria-label="Search question"]')!, 'Synthetic image');
  button('Search').click(); await settle();
  assert(calls.some(call=>call.path==='search' && call.body.media_kind==='image'), 'Selected media scope did not reach typed search');
  assert(document.querySelector('.search-coverage')?.textContent?.includes('1 omitted'), 'Search omitted count was hidden');
  passed.push('Import confirmation and cancellation, pending image inspection without time, media scope and omitted coverage');
  await paletteCommand('Configure local or remote inference');
  const select = dialog()!.querySelector<HTMLSelectElement>('select')!;
  select.value = 'remote'; select.dispatchEvent(new Event('change', { bubbles: true })); await settle();
  await setInput(dialog()!.querySelector<HTMLInputElement>('input[type="url"]')!, 'https://worker.example');
  assert(button('Save inference settings').disabled, 'Remote save did not require consent');
  const consent = dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  consent.click(); await settle();
  await setInput(dialog()!.querySelector<HTMLInputElement>('input[type="password"]')!, 'synthetic-test-credential');
  failTest = true; button('Test connection').click(); await settle();
  assert(dialog()?.textContent?.includes('Connection failed.'), 'Remote test failure lacks recovery');
  failTest = false; button('Test connection').click(); await settle();
  assert(dialog()?.textContent?.includes('archive-search/1'), 'Worker identity result is absent');
  button('Save inference settings').click(); await settle();
  assert(document.querySelector('.local-badge')?.textContent?.includes('Inference on your worker'), 'Remote inference badge is untruthful');
  assert(!Object.values(localStorage).some(value => String(value).includes('synthetic-test-credential')), 'Credential leaked to localStorage');
  assert(!dialog()!.querySelector<HTMLInputElement>('input[type="password"]')!.value, 'Credential draft was retained after save');
  button('Save inference settings').click(); await settle();
  const saved = calls.filter(call => call.path === 'desktop/settings');
  assert(!('remote_token' in saved.at(-1)!.body), 'Blank credential overwrote saved token');
  await key('Escape');
  await setInput(document.querySelector<HTMLInputElement>('[aria-label="Search question"]')!, 'Synthetic question');
  button('Answer from sources').click(); await settle();
  await paletteCommand('Configure local or remote inference');
  assert(button('Save inference settings').disabled, 'A running answer allowed its inference destination to change');
  assert(releaseAnswer, 'Synthetic answer did not reach the API');
  releaseAnswer(); await settle();
  assert(document.querySelector('.answer-note')?.textContent?.includes('Generated on your inference worker'), 'Answer provenance did not reflect the request destination');
  await key('Escape');
  button('Answer from sources').click(); await settle();
  document.querySelector<HTMLButtonElement>('.all-recordings')!.click(); await settle();
  await paletteCommand('Configure local or remote inference');
  assert(button('Save inference settings').disabled, 'Browsing unlocked settings while inference was outstanding');
  releaseAnswer(); await settle();
  assert(!button('Save inference settings').disabled, 'Completed stale inference left settings locked');
  assert(!document.querySelector('.answer-note'), 'Stale answer replaced the browsed view');
  await setInput(dialog()!.querySelector<HTMLInputElement>('input[type="url"]')!, 'https://other-worker.example');
  assert(!dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked, 'Changing worker preserved old transfer consent');
  button('Clear saved credential on save').click(); await settle();
  const localSelect = dialog()!.querySelector<HTMLSelectElement>('select')!;
  localSelect.value = 'local'; localSelect.dispatchEvent(new Event('change', { bubbles: true })); await settle();
  button('Save inference settings').click(); await settle();
  const cleared = calls.filter(call => call.path === 'desktop/settings').at(-1)!.body;
  assert(cleared.remote_token === '' && cleared.remote_url === '', 'Explicit clear/local recovery failed');
  assert(!Object.values(localStorage).some(value => String(value).includes('worker.example')), 'Inference destination leaked to browser preference history');
  passed.push('Explicit remote consent, failed/recovered worker test, truthful destination, credential omission and clearing');
  await key(',', { metaKey: true });
  assert(dialog()?.textContent?.includes('test-desktop'), 'Settings omitted running desktop version');
  assert(dialog()?.textContent?.includes('Inference setting history'), 'Inference changes missing from settings history');
  await key('/', { metaKey: true });
  assert(dialog()?.textContent?.includes('Keyboard shortcuts'), 'Help shortcut failed from focused settings input');
  const rows = [...dialog()!.querySelectorAll('.command-row')];
  const chords = rows.map(row => row.querySelector('.key-button')!.textContent).filter(value => value !== 'Unassigned');
  assert(new Set(chords).size === chords.length, 'Effective shortcut collisions');
  const archiveRow = rows.find(row => row.textContent?.includes('Manage archive and processing queue'))!;
  (archiveRow.querySelector('.key-button') as HTMLButtonElement).click(); await settle();
  await key('m', { metaKey: true, altKey: true });
  await key('Escape');
  const searchInput = document.querySelector<HTMLInputElement>('[aria-label="Search question"]')!;
  searchInput.focus();
  await key('m', { metaKey: true, altKey: true });
  assert(dialog()?.textContent?.includes('Manage recordings'), 'Rebound command failed through real keydown listener');
  await key('p', { metaKey: true, shiftKey: true });
  const reboundRow = [...dialog()!.querySelectorAll('.command-row')].find(row => row.textContent?.includes('Manage archive and processing queue'))!;
  assert(reboundRow.querySelector('.key-button')!.textContent === '⌘⌥M', 'Help/palette ignored effective rebind');
  await key('Escape');
  await key('f', { metaKey: true, shiftKey: true });
  assert(document.activeElement?.getAttribute('aria-label') === 'Search question', 'Global search shortcut did not focus search');
  await key('k', { metaKey: true, shiftKey: true });
  assert(document.activeElement?.getAttribute('aria-label') === 'Find a recording', 'Navigation shortcut did not focus library');
  await key('k', { metaKey: true });
  assert(dialog()?.textContent?.includes('Source actions'), 'Context shortcut did not open source actions');
  await key('Escape');
  const beforeInspector = !!document.querySelector('.source-panel');
  await key('p', { metaKey: true });
  assert(!!document.querySelector('.source-panel') !== beforeInspector, 'Inspector shortcut did not toggle source player');
  searchInput.focus();
  const navigation = new KeyboardEvent('keydown', { key: 'ArrowLeft', metaKey: true, shiftKey: true, bubbles: true, cancelable: true });
  searchInput.dispatchEvent(navigation);
  assert(!navigation.defaultPrevented, 'Standard text editing chord was intercepted');
  passed.push('Reserved settings/help/palette shortcuts, no collisions, rebind and focused-input dispatch');
  const keep = inferenceInput('remote', 'https://worker.example', '', false, true);
  const clear = inferenceInput('local', '', '', true, false);
  assert(!('remote_token' in keep) && clear.remote_token === '', 'Token preservation contract regressed');
  let rejected = false;
  try { inferenceInput('remote', 'https://credential@worker.example', '', false, true); } catch { rejected = true; }
  assert(rejected, 'Credential-bearing URL accepted');
  return passed;
}
declare global { interface Window { archiveUITest: { run: typeof runKeyboardTests } } }
window.archiveUITest = { run: runKeyboardTests };
