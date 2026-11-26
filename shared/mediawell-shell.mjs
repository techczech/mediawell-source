import { defineRegistry, chordFromEvent } from '@app-patterns/commands';
import { defineSchema, commandsAdapter, valueOf } from '@app-patterns/settings';

// This table is shared by the main process, the library and Settings. Run functions
// stay in their owning process; an absent handler is unavailable, never a no-op.
const definitions = [
  ['palette', 'Open command palette', 'View', '⌘⇧P'],
  ['search', 'Search all recordings', 'Search', '⌘⇧F'],
  ['find', 'Find in displayed text', 'Search', '⌘F'],
  ['library', 'Find a recording', 'Search', '⌘⇧K'],
  ['context', 'Show source actions', 'View', '⌘K'],
  ['inspector', 'Show or hide source player', 'View', '⌘P'],
  ['rebind-command', 'Rebind highlighted command', 'View', '⌘⇧,'],
  ...[['view-folder', 'Show folder', 'View'], ['view-browse', 'Show Browse view', 'View'], ['view-library', 'Show Library view', 'View'], ['view-research', 'Show Research Desk view', 'View'], ['view-media', 'Show Media view', 'View'], ['get-started', 'Get started', 'Help'], ['how-it-works', 'How this app works', 'Help'], ['return-to-work', 'Return to library work', 'Help'], ['hide-get-started', 'Hide Get started button', 'Help'], ['show-get-started', 'Show Get started button again', 'Help'], ['example-open', 'Open example', 'Help'], ['example-remove', 'Remove example', 'Help']].map(([id, label, group]) => [id, label, group, '']),
  // The three places of an open vault. Keyless by default; each can be given a shortcut by rebinding.
  ['place-files', 'Show Files', 'View', ''],
  ['place-process', 'Show Process and triage', 'View', ''],
  ['place-explore', 'Show Explore', 'View', ''],
  // Triage: the current proposal of the review queue. Keyless by default; each can be given a shortcut by rebinding.
  ['triage-accept', 'Accept this proposal', 'Sources', ''],
  ['triage-reject', 'Reject this proposal', 'Sources', ''],
  ['triage-next', 'Show next proposal', 'Sources', '', { noMenu: true, noMenuReason: 'Movement within the triage queue: in the palette and rebindable, not the menu bar.' }],
  ['read-text-try-sample', 'Try Read text on a sample', 'Sources', ''],
  ['read-text-use-model-a', 'Use the model of Reading A', 'Sources', ''],
  ['read-text-use-model-b', 'Use the model of Reading B', 'Sources', ''],
  ['read-text-run-page', 'Run on this page', 'Sources', ''],
  ['read-text-review', 'Review readings', 'Sources', ''],
  ['page-xml-import', 'Import PAGE XML…', 'Sources', ''],
  ['page-xml-accept', 'Accept imported reading', 'Sources', ''],
  ['page-xml-discard', 'Discard imported reading', 'Sources', ''],
  ['page-xml-lines', 'Show or hide reading lines', 'View', ''],
  ['browse-register', 'Add selected to library…', 'Sources', ''],
  ['browse-remember', 'Remember workspace', 'Sources', ''],
  ['browse-save-view', 'Save workspace view', 'Sources', ''],
  ['browse-reconnect', 'Reconnect saved workspace', 'Sources', ''],
  ['browse-open', 'Open folder', 'Sources', ''],
  ['browse-stop', 'Stop looking for files', 'Sources', ''],
  ['browse-resume', 'Resume looking for files', 'Sources', ''],
  // Gallery, Picture and strip and the inspector: unassigned by default so no reserved or text
  // chord is taken; each can be given a shortcut by rebinding.
  ['browse-gallery', 'Show gallery', 'View', ''],
  ['browse-picture', 'Show picture and strip', 'View', ''],
  ['browse-previous', 'Show previous source', 'View', ''],
  ['browse-next', 'Show next source', 'View', ''],
  ['browse-details', 'Show source details', 'View', ''],
  ['browse-text', 'Show source text', 'View', ''],
  ['browse-clear-selection', 'Clear selection', 'Sources', ''],
  ['browse-link-text', 'Link accompanying text…', 'Sources', ''],
  ['browse-unlink-text', 'Remove linked text', 'Sources', ''],
  ['run', 'Find matching passages', 'Search', ''],
  ['ask', 'Answer from sources', 'Search', ''],
  ['summarise-source', 'Summarise whole source', 'Search', ''],
  ['summarise-selected', 'Summarise selected sources', 'Search', ''],
  ['summary-select', 'Select current source for summary', 'Sources', ''],
  ['research-refresh', 'Refresh research', 'Search', ''],
  ['research-export', 'Save research as Markdown', 'Search', ''],
  ['research-cancel', 'Cancel research', 'Search', ''],
  ['research-resume', 'Resume research', 'Search', ''],
  ['clear', 'Clear recording filter', 'Search', ''],
  ['play', 'Play selected passage', 'Sources', ''],
  ['inspect', 'Inspect selected source', 'Sources', ''],
  ['copy', 'Copy source reference', 'Sources', ''],
  ['refresh', 'Refresh archive coverage', 'Sources', ''],
  ['desktop-archive', 'Manage archive and processing queue', 'Sources', ''],
  ['desktop-processing-setup', 'Processing setup', 'Models', ''],
  ['desktop-models', 'Manage models on this Mac', 'Models', ''],
  ['desktop-add-recognition-api', 'Add recognition API…', 'Models', ''],
  ['desktop-add-engine-server', 'Add engine server…', 'Models', ''],
  ['desktop-inference', 'Configure local or remote inference', 'Models', ''],
  ['desktop-import-review', 'Review selected media files', 'Sources', ''],
  ['desktop-import-confirm', 'Add reviewed media to library', 'Sources', ''],
  ['desktop-import-cancel', 'Cancel reviewed media import', 'Sources', ''],
  ['desktop-import-files', 'Import media files', 'Sources', ''],
  ['desktop-import-folder', 'Import a media folder', 'Sources', ''],
  ['desktop-import-zip', 'Import a standard ZIP archive', 'Sources', ''],
  ['desktop-reindex', 'Reindex the library with the selected embedding contract', 'Sources', ''],
  ['desktop-process-start', 'Start processing queued recordings', 'Sources', ''],
  ['desktop-process-pause', 'Pause processing after the current recording', 'Sources', ''],
  ['desktop-process-resume', 'Resume processing recordings', 'Sources', ''],
  ['desktop-process-retry', 'Retry failed recording processing', 'Sources', ''],
  ['desktop-export', 'Export catalogue and transcripts', 'Sources', ''],
  ['desktop-refresh', 'Refresh model and processing status', 'Models', ''],
  ['desktop-retry', 'Retry the last failed archive action', 'Sources', ''],
  ['desktop-test', 'Test inference worker connection', 'Models', ''],
  ['desktop-local', 'Choose inference on this Mac', 'Models', ''],
  ...['embedding', 'transcription', 'generation'].flatMap(id => [
    [`desktop-download-${id}`, `Download ${id} model`, 'Models', ''],
    [`desktop-cancel-${id}`, `Cancel ${id} model download`, 'Models', ''],
    [`desktop-licence-${id}`, `Review ${id} model licence`, 'Models', ''],
  ]),
];
export const registry = defineRegistry(definitions.map(([id, label, group, key, extra]) => ({
  id, label, group, key, icon: 'command', typing: true,
  ...(key ? { fixed: true } : {}), ...extra,
  available: ctx => {
    if (['play', 'inspect', 'copy', 'context'].includes(id) && !ctx?.selected) return 'Choose a source passage first.';
    if (ctx?.disabled?.[id]) return ctx.disabled[id];
    if (!ctx?.available?.includes(id)) return 'This action is unavailable in the current window.';
    return null;
  },
})), { overlayIds: ['palette', 'settings', 'cheat', 'rebind-command'], rebindableEstateDefaults: true });
export const menus = [
  { label: 'View', groups: ['View'] }, { label: 'Search', groups: ['Search'] },
  { label: 'Sources', groups: ['Sources'] }, { label: 'Models', groups: ['Models'] }, { label: 'Help', groups: ['Help'] },
];
export const commandAdapter = commandsAdapter(registry);
export const schema = defineSchema({ app: 'mediawell', sections: [
  // 'onboarding' keeps the stored Get started button value; the Settings window leaves it out (windowSchema).
  { id: 'onboarding', label: 'Get started', icon: 'help' },
  { id: 'models', label: 'Models', icon: 'cpu' },
  // Every setting that decides where a task runs stays in this one section, so "Choose
  // inference on this Mac" can still reset them together in one write.
  { id: 'inference', label: 'Another computer', icon: 'monitor' },
], settings: [
  { key: 'getStartedVisible', label: 'Show Get started button again', section: 'onboarding', type: 'toggle', default: true, help: 'Help and the command palette always reopen Get started. Removing the teaching example hides this button until you turn it back on here.' },
  { key: 'dark', label: 'Dark appearance', section: 'general', type: 'toggle', default: false, help: 'Light is the default.' },
  { key: 'dimensions', label: 'Search dimensions', section: 'models', group: 'Search and answers', type: 'choice', default: 768, options: [768, 512, 256, 128].map(value => ({ value, label: String(value) })) },
  { key: 'includeFrames', label: 'Include source frames in answers', section: 'models', group: 'Search and answers', type: 'toggle', default: true },
  { key: 'inference_mode', label: 'Where tasks run', section: 'inference', group: 'Another computer', type: 'choice', default: 'local', importable: false, options: [{ value: 'local', label: 'This Mac' }, { value: 'remote', label: 'Another computer' }], help: 'No automatic fallback. Prepare the worker address, credential and transfer consent before choosing another machine.' },
  { key: 'remote_url', label: 'Worker address', section: 'inference', group: 'Another computer', type: 'text', default: '', importable: false, validate: workerAddress, help: 'Your compatible MultiWell worker. Public addresses require HTTPS. Credentials go in Accounts and keys. Changing the address requires fresh transfer consent.' },
  { key: 'remote_consent', label: 'Allow transfers to this worker', section: 'inference', group: 'Another computer', type: 'toggle', default: false, importable: false, help: 'Roles inheriting the worker destination send normalised mono 16 kHz PCM audio segments (up to 120 seconds), transcript text and titles, search queries, sampled frames, normalised still images, and generation prompts with selected evidence. Original recording containers and the index stay on this Mac. The worker has its own storage and privacy rules.' },
  ...['transcription', 'embedding', 'generation'].flatMap(role => [
    { key: role + '_route', label: ({transcription:'Speech transcription',embedding:'Search embeddings',generation:'Answers and generation'})[role] + ' destination', section: 'inference', group: 'Each task', type: 'choice', default: 'inherit', importable: false,
      options: [{value:'inherit',label:'Use shared inference destination'}, {value:'local',label:'Managed models on this Mac'}, {value:'worker',label:'Matching archive worker'}, {value:'ollama',label:role === 'generation' ? 'Ollama server' : 'Ollama (unsupported in this preview)'}],
      help: 'Each role is independent. Ollama supports generation only in this preview. No automatic fallback.' },
    { key: role + '_consent', label: 'Allow ' + role + ' transfers to the selected server', section: 'inference', group: 'Each task', type: 'toggle', default: false, importable: false,
      help: ({transcription:'Sends normalised mono 16 kHz PCM audio segments, at most 120 seconds each. No original recording container is uploaded.',
        embedding:'Sends transcript text and source titles, search query text, sampled video frames and normalised still images. No audio or original media container is uploaded.',
        generation:'Sends the generation prompt, search query, selected transcript evidence and titles, plus selected sampled frames and normalised still images when included. No original recording container is uploaded.'})[role] + ' Applies to the explicit role destination. Inherited routes use the shared worker consent. This Mac sends no content to a server.' },
  ]),
  { key: 'ollama_url', label: 'Ollama server address', section: 'inference', group: 'Ollama server', type: 'text', default: '', importable: false, validate: workerAddress, help: 'Explicitly chosen user-controlled Ollama server. Public addresses require HTTPS. Probes send model metadata and optional authentication, never library content.' },
  { key: 'ollama_model', label: 'Installed Ollama generation model', section: 'inference', group: 'Ollama server', type: 'text', default: '', importable: false, validate: value => value.length <= 256 && !/\s/.test(value) ? null : 'Use an installed model name without whitespace.', help: 'Use the exact installed model name and tag. Test the connection to discover generation, vision and context support. Cloud and delegated models are refused.' },
  { key: 'ollama_digest', label: 'Tested Ollama model identity', section: 'inference', group: 'Ollama server', type: 'text', default: '', importable: false, validate: value => !value || /^[a-f0-9]{64}$/.test(value) ? null : 'Test the connection to pin the SHA-256 model identity.', help: 'Connection testing pins the installed model manifest. Turn off generation consent before testing a replacement. Changing the generation model does not invalidate search embeddings.' },
  { key: 'ollama_token', label: 'Ollama server credential (optional)', section: 'accounts', type: 'secret', default: null, help: 'For authentication on your server. Encrypted by macOS and bound to this server and selected model identity. Never shown, exported or included in history.' },
  { key: 'transkribus_account', label: 'Transkribus account', section: 'accounts', type: 'secret', default: null },
  { key: 'remote_token', label: 'Worker credential', section: 'accounts', type: 'secret', default: null, help: 'Encrypted by macOS. The credential is sent only to the configured worker and never returned to a window or exported.' },
] });
// What the Settings window shows: the full schema without the Get started button value.
// The stored value, its history and the CLI are unchanged; only the window leaves it out.
const hiddenFromWindow = new Set(['getStartedVisible', 'transkribus_account']);
export const windowSchema = defineSchema({ app: schema.app,
  sections: schema.sections.filter(s => !s.shared && s.id !== 'onboarding').map(({ id, label, icon }) => ({ id, label, icon })),
  settings: schema.settings.filter(d => !hiddenFromWindow.has(d.key)) });
export function workerAddress(value) {
  if (value === '') return null;
  try {
    if (!/^https?:\/\/[^/?#\s]+\/?$/i.test(value)) throw new Error();
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/' || value.length > 2048) throw new Error();
    return null;
  } catch { return 'Use an HTTP or HTTPS worker address without credentials, paths, query or fragment.'; }
}
export function normaliseWorkerAddress(value) {
  if (value === '') return '';
  if (workerAddress(value)) throw new TypeError('Invalid worker address.');
  return new URL(value).origin;
}
export function values(state) {
  const result = Object.fromEntries(schema.settings.filter(d => d.type !== 'secret').map(d => [d.key, valueOf(state, schema, d.key)]));
  result.remote_url = normaliseWorkerAddress(result.remote_url);
  result.ollama_url = normaliseWorkerAddress(result.ollama_url);
  return result;
}
export const inferenceKeys = ['inference_mode', 'remote_url', 'remote_consent', 'ollama_url', 'ollama_model', 'ollama_digest', ...['transcription','embedding','generation'].flatMap(role => [role + '_route', role + '_consent'])];
export function settingsWriteRule({ before, next }) {
  const old = values(before), value = values(next);
  if (value.inference_mode === 'remote' && ['transcription','embedding','generation'].some(role => value[role + '_route'] === 'inherit') && (!value.remote_url || !value.remote_consent)) return { reject: 'Enter the worker address and allow the disclosed transfers before selecting remote inference.' };
  for (const role of ['transcription','embedding','generation']) {
    if (old[role + '_route'] !== value[role + '_route'] && value[role + '_route'] === 'inherit' &&
        value.inference_mode === 'remote' && old.remote_consent && value.remote_consent)
      return { reject: 'Turn off shared worker consent before assigning a role to inherit it, then consent to the updated roles.' };
    if (old[role + '_consent'] && value[role + '_consent'] &&
        (old[role + '_route'] !== value[role + '_route'] ||
         value[role + '_route'] === 'worker' && old.remote_url !== value.remote_url ||
         value[role + '_route'] === 'ollama' && ['ollama_url','ollama_model','ollama_digest'].some(key => old[key] !== value[key])))
      return { reject: 'Turn off this role transfer consent before changing its destination or model, then consent to the new recipient.' };
    if (value[role + '_consent'] && (value[role + '_route'] === 'worker' && !value.remote_url ||
        value[role + '_route'] === 'ollama' && (role !== 'generation' || !value.ollama_url || !value.ollama_model || !value.ollama_digest)))
      return { reject: 'Prepare and test this role destination before allowing its transfers.' };
  }
  if (old.remote_url !== value.remote_url && old.remote_consent && value.remote_consent) return { reject: 'Turn off transfer consent before changing the worker address, then consent to the new address.' };
}
export function legacyChord(text) {
  if (!text) return '';
  if (!text.includes('+')) return text;
  const parts = text.split('+'); const key = parts.pop();
  const codes = { '/': 'Slash', ',': 'Comma', enter: 'Enter', escape: 'Escape', tab: 'Tab', backspace: 'Backspace', delete: 'Delete', arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight' };
  const code = codes[key] || (/^[a-z]$/.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : key?.toUpperCase());
  return chordFromEvent({ code, metaKey: parts.includes('Meta'), ctrlKey: parts.includes('Control'), altKey: parts.includes('Alt'), shiftKey: parts.includes('Shift') }) || text;
}
// Content operations keep the imported engine's typed API. Later builders extend
// this inventory alongside the registry, never by inventing a second key table.
export const contentVerbs = { run: 'research/search', ask: 'research/operations', 'summarise-source':'research/operations', 'summarise-selected':'research/operations', 'research-refresh':'research/results/{id}', 'research-export':'research/results/{id}/markdown', 'research-cancel':'research/results/{id}/control', 'research-resume':'research/results/{id}/control', inspect: 'recordings/{id}/source', 'desktop-import-review': 'desktop/import/preview', 'desktop-import-files': 'desktop/import/analyse', 'desktop-import-folder': 'desktop/import/analyse', 'desktop-import-zip': 'desktop/import/analyse', 'desktop-import-confirm': 'desktop/import', 'desktop-import-cancel': 'desktop/import/cancel', 'desktop-reindex': 'desktop/process', 'desktop-process-start': 'desktop/process', 'desktop-process-pause': 'desktop/process', 'desktop-process-resume': 'desktop/process', 'desktop-process-retry': 'desktop/process', 'desktop-export': 'desktop/export', 'browse-link-text': 'browse/associations', 'browse-unlink-text': 'browse/associations/remove' };
export const commandKinds = Object.fromEntries(registry.defs.map(d => [d.id, contentVerbs[d.id] ? { kind: 'content', verb: contentVerbs[d.id] } : { kind: d.group === 'App' ? 'settings' : 'view', reason: 'ui-navigation' }]));

export function makeCommandContext({ available, selected, query, busy, desktop, extraDisabled }) {
  // `extraDisabled`: reasons the active view gives for actions its current selection cannot take.
  const disabled = { ...extraDisabled };
  const off = (ids, reason) => { for (const id of ids) disabled[id] = reason; };
  if (!query?.trim()) off(['run', 'ask'], 'Enter a search question first.');
  if (busy) off(['run', 'ask','summarise-source','summarise-selected','summary-select','research-export','research-resume'], 'Wait for the current operation.');
  if (desktop) {
    const state = desktop.state;
    if (!state) off(available.filter(id => id.startsWith('desktop-') && !['desktop-models', 'desktop-inference', 'desktop-test', 'desktop-archive', 'desktop-refresh'].includes(id)), 'Wait for the engine connection.');
    const job = state?.job.state;
    const locked = !!desktop.pending || ['processing', 'importing', 'pausing'].includes(job);
    const downloading = state?.models.some(model => model.status === 'downloading');
    if (locked || !desktop.analysis?.can_review || desktop.importPreview) off(['desktop-import-review'], 'Select readable media and check its analysis first.');
    if (locked || !desktop.importPreview) off(['desktop-import-confirm'], 'Review an import first.');
    if (desktop.pending && desktop.pending !== 'Checking selection metadata' || !desktop.importPreview && !desktop.analysis && desktop.pending !== 'Checking selection metadata') off(['desktop-import-cancel'], 'There is no selection to discard.');
    if (desktop.importPreview) off(['desktop-process-start', 'desktop-process-resume', 'desktop-process-retry'], 'Confirm or cancel the reviewed import first.');
    if (locked) off(['desktop-reindex', 'desktop-import-files', 'desktop-import-folder', 'desktop-import-zip', 'desktop-local'], 'Wait for the current job or pause it.');
    if (locked || downloading || !desktop.readiness || !state?.pending_recordings) off(['desktop-process-start'], 'Prepare models and queued recordings, then start processing.');
    if (job !== 'processing' || desktop.pending) off(['desktop-process-pause'], 'There is no running processing job to pause.');
    if (locked || downloading || !desktop.readiness || job !== 'paused') off(['desktop-process-resume'], 'There is no paused job ready to resume.');
    if (locked || downloading || !desktop.readiness || job !== 'error') off(['desktop-process-retry'], 'There is no failed job ready to retry.');
    if (!desktop.hasRetry || desktop.pending) off(['desktop-retry'], 'There is no failed action to retry.');
    if (desktop.pending) off(['desktop-export'], 'Wait for the current operation.');
    for (const model of state?.models || []) {
      if (locked || downloading || ['ready', 'downloading'].includes(model.status) || model.licence && !desktop.licences[model.id]) off([`desktop-download-${model.id}`], model.licence && !desktop.licences[model.id] ? 'Read and accept this model licence first.' : 'This model is ready or another operation is running.');
      if (model.status !== 'downloading' || desktop.pending) off([`desktop-cancel-${model.id}`], 'This model is not downloading.');
      if (!model.licence_url) off([`desktop-licence-${model.id}`], 'This model has no separate licence page.');
    }
  }
  return { selected, available, disabled };
}
