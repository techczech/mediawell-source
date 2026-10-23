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
  ['run', 'Find matching passages', 'Search', ''],
  ['ask', 'Answer from sources', 'Search', ''],
  ['clear', 'Clear recording filter', 'Search', ''],
  ['play', 'Play selected passage', 'Sources', ''],
  ['inspect', 'Inspect selected source', 'Sources', ''],
  ['copy', 'Copy source reference', 'Sources', ''],
  ['refresh', 'Refresh archive coverage', 'Sources', ''],
  ['desktop-archive', 'Manage archive and processing queue', 'Sources', ''],
  ['desktop-models', 'Manage models on this Mac', 'Models', ''],
  ['desktop-inference', 'Configure local or remote inference', 'Models', ''],
  ['desktop-import-confirm', 'Add reviewed media to library', 'Sources', ''],
  ['desktop-import-cancel', 'Cancel reviewed media import', 'Sources', ''],
  ['desktop-import-files', 'Import media files', 'Sources', ''],
  ['desktop-import-folder', 'Import a media folder', 'Sources', ''],
  ['desktop-import-zip', 'Import a standard ZIP archive', 'Sources', ''],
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
export const registry = defineRegistry(definitions.map(([id, label, group, key]) => ({
  id, label, group, key, icon: 'command', typing: true,
  ...(key ? { fixed: true } : {}),
  available: ctx => {
    if (['play', 'inspect', 'copy', 'context'].includes(id) && !ctx?.selected) return 'Choose a source passage first.';
    if (ctx?.disabled?.[id]) return ctx.disabled[id];
    if (!ctx?.available?.includes(id)) return 'This action is unavailable in the current window.';
    return null;
  },
})), { overlayIds: ['palette', 'settings', 'cheat', 'rebind-command'], rebindableEstateDefaults: true });
export const menus = [
  { label: 'View', groups: ['View'] }, { label: 'Search', groups: ['Search'] },
  { label: 'Sources', groups: ['Sources'] }, { label: 'Models', groups: ['Models'] },
];
export const commandAdapter = commandsAdapter(registry);
export const schema = defineSchema({ app: 'mediawell', sections: [
  { id: 'search', label: 'Search and answers', icon: 'search' },
  { id: 'inference', label: 'Inference', icon: 'server' },
], settings: [
  { key: 'dark', label: 'Dark appearance', section: 'appearance', type: 'toggle', default: false },
  { key: 'dimensions', label: 'Search dimensions', section: 'search', type: 'choice', default: 768, options: [768, 512, 256, 128].map(value => ({ value, label: String(value) })) },
  { key: 'includeFrames', label: 'Include source frames in answers', section: 'search', type: 'toggle', default: true },
  { key: 'inference_mode', label: 'Inference destination', section: 'inference', type: 'choice', default: 'local', importable: false, options: [{ value: 'local', label: 'This Mac' }, { value: 'remote', label: 'Another machine' }], help: 'No automatic fallback. Prepare the worker address, credential and transfer consent before choosing another machine.' },
  { key: 'remote_url', label: 'Worker address', section: 'inference', type: 'text', default: '', importable: false, validate: workerAddress, help: 'Your compatible Archive Search worker. Public addresses require HTTPS. Credentials go in Accounts and keys. Changing the address requires fresh transfer consent.' },
  { key: 'remote_consent', label: 'Allow transfers to this worker', section: 'inference', type: 'toggle', default: false, importable: false, help: 'Your worker may receive audio for transcription, sampled images, queries and retrieved passages. Originals and the index stay on this Mac. The worker has its own storage and privacy rules.' },
  { key: 'remote_token', label: 'Worker credential', section: 'accounts', type: 'secret', default: null, help: 'Encrypted by macOS. The credential is sent only to the configured worker and never returned to a window or exported.' },
] });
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
  return result;
}
export function settingsWriteRule({ before, next }) {
  const old = values(before), value = values(next);
  if (value.inference_mode === 'remote' && (!value.remote_url || !value.remote_consent)) return { reject: 'Enter the worker address and allow the disclosed transfers before selecting remote inference.' };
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
export const contentVerbs = { run: 'search', ask: 'ask', inspect: 'recordings/{id}/source', 'desktop-import-files': 'desktop/import/preview', 'desktop-import-folder': 'desktop/import/preview', 'desktop-import-zip': 'desktop/import/preview', 'desktop-import-confirm': 'desktop/import', 'desktop-import-cancel': 'desktop/import/cancel', 'desktop-process-start': 'desktop/process', 'desktop-process-pause': 'desktop/process', 'desktop-process-resume': 'desktop/process', 'desktop-process-retry': 'desktop/process', 'desktop-export': 'desktop/export' };
export const commandKinds = Object.fromEntries(registry.defs.map(d => [d.id, contentVerbs[d.id] ? { kind: 'content', verb: contentVerbs[d.id] } : { kind: d.group === 'App' ? 'settings' : 'view', reason: 'ui-navigation' }]));

export function makeCommandContext({ available, selected, query, busy, desktop }) {
  const disabled = {};
  const off = (ids, reason) => { for (const id of ids) disabled[id] = reason; };
  if (!query?.trim()) off(['run', 'ask'], 'Enter a search question first.');
  if (busy) off(['run', 'ask'], 'Wait for the current operation.');
  if (desktop) {
    const state = desktop.state;
    if (!state) off(available.filter(id => id.startsWith('desktop-') && !['desktop-models', 'desktop-inference', 'desktop-test', 'desktop-archive', 'desktop-refresh'].includes(id)), 'Wait for the engine connection.');
    const job = state?.job.state;
    const locked = !!desktop.pending || ['processing', 'importing', 'pausing'].includes(job);
    const downloading = state?.models.some(model => model.status === 'downloading');
    if (locked || !desktop.importPreview) off(['desktop-import-confirm', 'desktop-import-cancel'], 'Review an import first.');
    if (desktop.importPreview) off(['desktop-process-start', 'desktop-process-resume', 'desktop-process-retry'], 'Confirm or cancel the reviewed import first.');
    if (locked) off(['desktop-import-files', 'desktop-import-folder', 'desktop-import-zip', 'desktop-local'], 'Wait for the current job or pause it.');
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
