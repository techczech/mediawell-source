import { taskOutcome } from '../shared/mediawell-tasks.mjs';
import { registrationReview, registrationOutcome } from '../shared/mediawell-registration.mjs';
import { WORKSPACE_ACTIONS, workspaceInput, workspaceRead } from './mediawell-workspaces.mjs';
// Native folder-browsing authority (main process only).
//
// A folder grant comes from exactly two places: the native folder dialog the window asks
// for (no path crosses the bridge) and the CLI's explicit `content browse open --path`.
// Both run the same checks here and reach the engine only through the runtime's enumerated
// browseControl() request, which carries the per-engine control capability. Every other
// operation takes issued opaque references, calls one fixed engine route and returns an
// explicit field projection within fixed size ceilings. There is no path-based reader.
// Accompanying-text links join two issued references on an explicit confirmation; the
// window and the CLI reach the same engine routes (rag_worker/browse_associations.py).
import fs from 'node:fs/promises';
import path from 'node:path';

export const BROWSE_ACTIONS = [...WORKSPACE_ACTIONS, 'browse-task-plan', 'browse-task-action', 'browse-registration-review', 'browse-registration-confirm', 'browse-registration-cancel', 'browse-registration-outcome', 'browse-open', 'browse-state', 'browse-list', 'browse-inspect', 'browse-preview', 'browse-read', 'browse-convert', 'browse-prepare', 'browse-derived', 'browse-text', 'browse-stop', 'browse-resume', 'browse-close',
  'browse-associate-text', 'browse-association', 'browse-associated-text', 'browse-unlink-text'];
export const BROWSE_LIMITS = Object.freeze({ page: 250, read: 1024 * 1024, convert: 2 * 1024 * 1024, preview: 512 * 1024, request: 128 * 1024, response: 4 * 1024 * 1024, pathBytes: 1023 });
const ID = /^[0-9a-f]{32}$/, REVISION = /^[0-9a-f]{64}$/, CURSOR = /^[0-9a-f]{40}$/;
export const LOCATION_FIELDS = ['locationId', 'engineEpoch', 'name', 'displayPath', 'discovery', 'inventoryComplete', 'foundCount', 'foundBytes', 'skipped', 'limitReached'];
const ITEM_FIELDS = ['locationId', 'itemId', 'revision', 'name', 'folder', 'kind', 'availability', 'sizeBytes', 'width', 'height', 'duration', 'catalogueId', 'previewState'];
const PAGE_FIELDS = ['locationId', 'engineEpoch', 'cursor', 'foundCount', 'discovery', 'inventoryComplete'];
const READ_FIELDS = ['locationId', 'itemId', 'revision', 'mime', 'offset', 'length', 'sizeBytes', 'eof', 'data'];
const CONVERT_FIELDS = ['locationId', 'itemId', 'revision', 'format', 'mime', 'html', 'truncated'];
const PREPARE_FIELDS = ['locationId', 'itemId', 'revision', 'format', 'state', 'pdfBytes', 'textBytes', 'tools', 'truncated', 'missing', 'message', 'sheets'];
const DERIVED_FIELDS = ['locationId', 'itemId', 'revision', 'output', 'mime', 'offset', 'length', 'sizeBytes', 'eof', 'data'];
const TEXT_FIELDS = ['locationId', 'itemId', 'revision', 'mime', 'text'];
const REF_FIELDS = ['locationId', 'itemId', 'revision'];
const LINK_FIELDS = ['origin', 'confirmedBy', 'remembered', 'linkedAt', 'availability'];
const LINKED_TEXT_FIELDS = [...REF_FIELDS, 'name', 'folder', 'locationName'];
// Inputs each operation accepts; anything else is refused before the engine is asked.
const INPUTS = {
  'browse-task-plan': [['catalogueIds'], []],
  'browse-task-action': [['operationId','action'], []],
  'browse-registration-review': [['selection'], []],
  'browse-registration-confirm': [['operationId', 'confirmation'], []],
  'browse-registration-cancel': [['operationId', 'confirmation'], []],
  'browse-registration-outcome': [['operationId'], []],
  'browse-open': [['path'], []], 'browse-state': [['location'], []], 'browse-list': [['location'], ['cursor', 'limit']],
  'browse-inspect': [['location', 'item', 'revision'], []], 'browse-preview': [['location', 'item', 'revision'], []],
  'browse-text': [['location', 'item', 'revision'], []], 'browse-read': [['location', 'item', 'revision', 'offset', 'length'], []],
  'browse-convert': [['location', 'item', 'revision'], []], 'browse-prepare': [['location', 'item', 'revision'], []],
  'browse-derived': [['location', 'item', 'revision', 'output', 'offset', 'length'], []],
  'browse-stop': [['location'], []], 'browse-resume': [['location'], []], 'browse-close': [['location'], []],
  'browse-associate-text': [['location', 'item', 'revision', 'textLocation', 'textItem', 'textRevision', 'confirm'], []],
  'browse-association': [['location', 'item', 'revision'], []], 'browse-associated-text': [['location', 'item', 'revision'], []],
  'browse-unlink-text': [['location', 'item', 'revision'], []],
};
const ROOT_REFUSED = 'Choose an existing folder without links in its path.';

// A refusal whose fixed text may be shown to the person or CLI (no paths, no detail).
export class BrowseRefused extends Error {
  constructor(message) { super(message); this.name = 'BrowseRefused'; }
}

export const pick = (value, fields) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BrowseRefused('MultiWell returned an unexpected browse response.');
  return Object.fromEntries(fields.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
};

// The folder named by the CLI or the native dialog: absolute, normalised, at most 1,023
// bytes, an existing directory that is its own real path with no link anywhere in it.
export async function checkedBrowseRoot(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0') || value === '/' || value.endsWith('/') ||
      Buffer.byteLength(value) > BROWSE_LIMITS.pathBytes || path.normalize(value) !== value) throw new BrowseRefused(ROOT_REFUSED);
  try {
    let current = '/';
    for (const part of value.split('/').slice(1)) {
      current = path.join(current, part);
      if ((await fs.lstat(current)).isSymbolicLink()) throw new BrowseRefused(ROOT_REFUSED);
    }
    const stat = await fs.stat(value, { bigint: true });
    if (!stat.isDirectory() || await fs.realpath(value) !== value) throw new BrowseRefused(ROOT_REFUSED);
    return { path: value, device: String(stat.dev), inode: String(stat.ino) };
  } catch (error) {
    throw error instanceof BrowseRefused ? error : new BrowseRefused(ROOT_REFUSED);
  }
}

// Reads at most `limit` bytes of a response body; a larger body is refused, not truncated.
async function bounded(response, limit) {
  const reader = response.body?.getReader();
  const chunks = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) throw new BrowseRefused('The browse response exceeds its size limit.');
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
  }
  return Buffer.concat(chunks);
}

export async function engineJson(response) {
  const body = await bounded(response, BROWSE_LIMITS.response);
  let value;
  try { value = JSON.parse(body.toString('utf8')); } catch { throw new BrowseRefused('MultiWell returned an unexpected browse response.'); }
  if (!response.ok) {
    // Engine browse refusals are fixed, path-free text; anything else stays generic.
    const detail = typeof value?.detail === 'string' && value.detail.length <= 300 ? value.detail : 'MultiWell could not complete the browse operation.';
    throw new BrowseRefused(detail);
  }
  return value;
}

function checkedInput(action, input) {
  const spec = INPUTS[action];
  if (!spec) throw new BrowseRefused('Unknown browse operation.');
  const [required, optional] = spec;
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !required.includes(key) && !optional.includes(key)) ||
      required.some(key => input[key] === undefined)) throw new BrowseRefused('Invalid browse request.');
  if (Buffer.byteLength(JSON.stringify(input)) > BROWSE_LIMITS.request) throw new BrowseRefused('The browse request exceeds its size limit.');
  if(action==='browse-task-plan' && (!Array.isArray(input.catalogueIds)||!input.catalogueIds.length||input.catalogueIds.length>512||input.catalogueIds.some(x=>typeof x!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(x))||new Set(input.catalogueIds).size!==input.catalogueIds.length)) throw new BrowseRefused('Choose distinct canonical sources.');
  if(action==='browse-task-action' && (typeof input.operationId!=='string'||!ID.test(input.operationId)||!['start','resume','pause','cancel','status'].includes(input.action))) throw new BrowseRefused('Choose an issued task and action.');
  if (action.startsWith('browse-registration-')) {
    if (action === 'browse-registration-review') {
      if (!Array.isArray(input.selection) || input.selection.length < 1 || input.selection.length > 512) throw new BrowseRefused('Select between 1 and 512 sources.');
      for (const ref of input.selection) {
        if (!ref || typeof ref !== 'object' || Array.isArray(ref) || Object.keys(ref).length !== 3 || !ID.test(ref.locationId) || !ID.test(ref.itemId) || !REVISION.test(ref.revision) || Object.values(ref).some(v => typeof v !== 'string')) throw new BrowseRefused('Use exact issued source references.');
      }
    } else if (typeof input.operationId !== 'string' || !ID.test(input.operationId) || (action !== 'browse-registration-outcome' && (typeof input.confirmation !== 'string' || !REVISION.test(input.confirmation)))) throw new BrowseRefused('Use the issued registration authority.');
  }
  const { location, item, revision, cursor, limit, offset, length, textLocation, textItem, textRevision, confirm } = input;
  for (const value of [location, textLocation]) if (value !== undefined && (typeof value !== 'string' || !ID.test(value))) throw new BrowseRefused('Use a folder identifier issued by MultiWell.');
  for (const value of [item, textItem]) if (value !== undefined && (typeof value !== 'string' || !ID.test(value))) throw new BrowseRefused('Use an item identifier issued by MultiWell.');
  for (const value of [revision, textRevision]) if (value !== undefined && (typeof value !== 'string' || !REVISION.test(value))) throw new BrowseRefused('Use the item revision issued by MultiWell.');
  if (confirm !== undefined && confirm !== true) throw new BrowseRefused('Confirm the link between these two files first.');
  if (cursor !== undefined && (typeof cursor !== 'string' || !CURSOR.test(cursor))) throw new BrowseRefused('Use a list position issued by MultiWell.');
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > BROWSE_LIMITS.page)) throw new BrowseRefused('Ask for between 1 and 250 items.');
  if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) throw new BrowseRefused('Ask for a byte range within the file.');
  if (length !== undefined && (!Number.isInteger(length) || length < 1 || length > BROWSE_LIMITS.read)) throw new BrowseRefused('Ask for at most 1 MiB at a time.');
  return input;
}

// A link as the engine reports it, field by field; nothing else from the engine passes.
function linkProjection(value) {
  const link = pick(value, LINK_FIELDS);
  if (typeof link.remembered !== 'boolean') throw new BrowseRefused('MultiWell returned an unexpected browse response.');
  return { target: pick(value.target, REF_FIELDS), text: pick(value.text, LINKED_TEXT_FIELDS), ...link };
}

export function createBrowseAuthority({ runtime, dialog = null, window = null, leased = work => work(), beforeRestart = () => {} }) {
  const ready = () => { if (runtime.state?.status !== 'ready') throw new BrowseRefused('Start MultiWell and prepare its engine before browsing a folder.'); };
  // Owner binding for the window's unsaved grants. A grant opened by the window's dialog lives
  // only as long as the renderer page that holds its list: when that page goes away (reload,
  // crash, close) nothing is left to close it, and the engine caps grants at eight. Grants made
  // through the CLI's explicit folder are never owned here and are never released by it.
  const owned = new Set();
  // Revocations of grants whose page has gone that did not land, as in the vault authority: they keep
  // being owed, and are retried before the next grant and at the next release.
  const owed = new Set();
  let ownerEpoch = 0, ownedBy = runtime.token, draining = Promise.resolve();
  const revoke = locationId => runtime.browseControl('revoke', { locationId });
  // Grants belong to one engine: once it has gone, nothing is held and nothing is owed.
  const adopt = () => { if (ownedBy !== runtime.token) { owned.clear(); owed.clear(); ownedBy = runtime.token; } };

  // Whether a revocation took effect. A 503 is a normal answer here: the folder's conversion has not
  // stopped. Twice against the engine, then a restart, whose stop is proven before it resolves; it is
  // refused while another engine operation runs, or when the old engine cannot be proven gone.
  async function landed(locationId) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await revoke(locationId);
        if (response.ok || response.status === 404) return true;
      } catch { /* judged below */ }
      if (!runtime.engineRunning()) return true;
    }
    if (runtime.operation) return false;
    try {
      await Promise.resolve().then(beforeRestart).catch(() => {});
      await runtime.switchProject(runtime.project);
    } catch { return false; }
    adopt();
    return true;
  }

  // One at a time, however many of a page's events ask. Resolves with how many revocations landed.
  const drain = () => {
    const turn = draining.then(async () => {
      adopt();
      let revoked = 0;
      for (const locationId of [...owed]) {
        if (!owed.has(locationId)) continue;
        if (!await landed(locationId)) break;
        owed.delete(locationId);
        revoked++;
      }
      return revoked;
    });
    draining = turn.catch(() => {});
    return turn;
  };
  const letGo = locationId => { owed.add(locationId); return drain(); };

  async function grant(value) {
    const root = await checkedBrowseRoot(value);
    ready();
    await drain();
    return pick(await engineJson(await runtime.browseControl('grant', root)), LOCATION_FIELDS);
  }

  async function read(action, input) {
    const item = input.item && `/api/browse/items/${input.location}/${input.item}`;
    const query = values => new URLSearchParams(values).toString();
    switch (action) {
      case 'browse-task-plan':
      case 'browse-task-action': {
        const instance = runtime.token, epoch = runtime.epoch;
        const dto=taskOutcome(await engineJson(await runtime.request(`/api/desktop/tasks/${action==='browse-task-plan'?'plan':'action'}`,{method:'POST',body:input})));
        if (runtime.token !== instance || runtime.epoch !== epoch) throw new BrowseRefused('The engine restarted. Review the same sources and destination again.');
        if(action==='browse-task-action' ? dto.operationId!==input.operationId : JSON.stringify(dto.catalogueIds)!==JSON.stringify(input.catalogueIds)) throw new BrowseRefused('MultiWell returned a mismatched task scope.');
        return dto;
      }
      case 'browse-registration-review':
      case 'browse-registration-confirm':
      case 'browse-registration-cancel':
      case 'browse-registration-outcome': {
        const verb = action.slice('browse-registration-'.length);
        const result = await engineJson(await runtime.request(`/api/browse/registration/${verb === 'outcome' ? input.operationId : verb}`, verb === 'outcome' ? undefined : { method: 'POST', body: input }));
        const dto = verb === 'review' ? registrationReview(result) : registrationOutcome(result);
        if (verb === 'review' ? JSON.stringify(dto.selection) !== JSON.stringify(input.selection) : dto.operationId !== input.operationId) throw new BrowseRefused('MultiWell returned mismatched registration authority.');
        return dto;
      }
      case 'browse-state': return pick(await engineJson(await runtime.request(`/api/browse/locations/${input.location}`)), LOCATION_FIELDS);
      case 'browse-list': {
        const params = { ...(input.cursor ? { cursor: input.cursor } : {}), limit: String(input.limit ?? 100) };
        const page = await engineJson(await runtime.request(`/api/browse/locations/${input.location}/items?${query(params)}`));
        if (!Array.isArray(page?.items) || page.items.length > BROWSE_LIMITS.page) throw new BrowseRefused('MultiWell returned an unexpected browse response.');
        return { ...pick(page, PAGE_FIELDS), items: page.items.map(row => pick(row, ITEM_FIELDS)) };
      }
      case 'browse-inspect': return pick(await engineJson(await runtime.request(`${item}?${query({ revision: input.revision })}`)), ITEM_FIELDS);
      case 'browse-preview': {
        const response = await runtime.request(`${item}/preview?${query({ revision: input.revision })}`);
        if (!response.ok) await engineJson(response);
        const type = response.headers.get('content-type');
        const data = await bounded(response, BROWSE_LIMITS.preview);
        if (type !== 'image/jpeg' || data.length < 2 || data[0] !== 0xff || data[1] !== 0xd8) throw new BrowseRefused('MultiWell returned an unexpected preview.');
        return { locationId: input.location, itemId: input.item, revision: input.revision, mime: 'image/jpeg', bytes: data.length, data: data.toString('base64') };
      }
      case 'browse-read': {
        const chunk = pick(await engineJson(await runtime.request(`${item}/read?${query({ revision: input.revision, offset: String(input.offset), length: String(input.length) })}`)), READ_FIELDS);
        if (typeof chunk.data !== 'string' || Buffer.from(chunk.data, 'base64').length > BROWSE_LIMITS.read) throw new BrowseRefused('MultiWell returned an unexpected browse response.');
        return chunk;
      }
      case 'browse-convert': {
        const answer = pick(await engineJson(await runtime.request(`${item}/convert?${query({ revision: input.revision })}`)), CONVERT_FIELDS);
        if (typeof answer.html !== 'string' || answer.html.length > BROWSE_LIMITS.convert || typeof answer.truncated !== 'boolean') throw new BrowseRefused('MultiWell returned an unexpected browse response.');
        return answer;
      }
      case 'browse-prepare': return pick(await engineJson(await runtime.request(`${item}/prepare?${query({ revision: input.revision })}`, { method: 'POST', body: {} })), PREPARE_FIELDS);
      case 'browse-derived': {
        if (input.output !== 'pdf' && input.output !== 'text') throw new BrowseRefused('Ask for the PDF or the text.');
        const chunk = pick(await engineJson(await runtime.request(`${item}/derived?${query({ revision: input.revision, output: input.output, offset: String(input.offset), length: String(input.length) })}`)), DERIVED_FIELDS);
        if (typeof chunk.data !== 'string' || Buffer.from(chunk.data, 'base64').length > BROWSE_LIMITS.read) throw new BrowseRefused('MultiWell returned an unexpected browse response.');
        return chunk;
      }
      case 'browse-text': return pick(await engineJson(await runtime.request(`${item}/text?${query({ revision: input.revision })}`)), TEXT_FIELDS);
      case 'browse-associate-text': {
        const body = { target: { locationId: input.location, itemId: input.item, revision: input.revision },
          text: { locationId: input.textLocation, itemId: input.textItem, revision: input.textRevision }, confirmed: true };
        return linkProjection(await engineJson(await runtime.request('/api/browse/associations', { method: 'POST', body })));
      }
      case 'browse-association': {
        const value = await engineJson(await runtime.request(`${item}/association?${query({ revision: input.revision })}`));
        return { target: pick(value?.target, REF_FIELDS), association: value?.association === null ? null : linkProjection(value?.association) };
      }
      case 'browse-associated-text': {
        const value = await engineJson(await runtime.request(`${item}/associated-text?${query({ revision: input.revision })}`));
        if (typeof value?.text !== 'string' || value.mime !== 'text/plain') throw new BrowseRefused('MultiWell returned an unexpected browse response.');
        return { association: linkProjection(value.association), mime: 'text/plain', text: value.text };
      }
      case 'browse-unlink-text': {
        const body = { target: { locationId: input.location, itemId: input.item, revision: input.revision } };
        const value = await engineJson(await runtime.request('/api/browse/associations/remove', { method: 'POST', body }));
        if (typeof value?.removed !== 'boolean') throw new BrowseRefused('MultiWell returned an unexpected browse response.');
        return { target: pick(value.target, REF_FIELDS), removed: value.removed };
      }
      case 'browse-stop': case 'browse-resume':
        return pick(await engineJson(await runtime.request(`/api/browse/locations/${input.location}/${action.slice(7)}`, { method: 'POST', body: {} })), LOCATION_FIELDS);
    }
    throw new BrowseRefused('Unknown browse operation.');
  }

  const workspaceId = value => {
    if (typeof value !== 'string' || !ID.test(value)) throw new BrowseRefused('Use a saved workspace identifier issued by MultiWell.');
    return value;
  };
  async function recoverPage(workspace, location, offset = 0) {
    workspaceId(workspace);
    if (!owned.has(location) || !Number.isSafeInteger(offset) || offset < 0) throw new BrowseRefused('Choose the workspace folder again.');
    const epoch = ownerEpoch;
    let value;
    try {
      value = await engineJson(await runtime.browseControl('workspace-recover', { workspaceId: workspace, locationId: location, offset, limit: 250 }));
      if (epoch !== ownerEpoch || !owned.has(location)) throw new BrowseRefused('The workspace request ended. Choose its folder again.');
    } catch (error) {
      owned.delete(location);
      await letGo(location);
      throw error;
    }
    if (!Array.isArray(value.bindings) || value.bindings.length > 250) throw new BrowseRefused('Unexpected recovery page.');
    return { ...pick(value, ['workspaceId', 'locationId', 'nextOffset', 'associationsRestored', 'availability']),
      bindings: value.bindings.map(binding => ({ saved: pick(binding.saved, REF_FIELDS), fresh: pick(binding.fresh, REF_FIELDS) })) };
  }

  return {
    recoverWorkspace: workspace => leased(async () => {
      workspaceId(workspace); ready();
      if (!dialog) throw new BrowseRefused('Folder browsing is unavailable.');
      const epoch = ownerEpoch;
      const choice = await dialog.showOpenDialog(window, { title: 'Reconnect saved workspace', buttonLabel: 'Use this folder', properties: ['openDirectory', 'dontAddToRecent'] });
      if (choice.canceled || !choice.filePaths?.length) return { opened: false };
      if (choice.filePaths.length !== 1) throw new BrowseRefused(ROOT_REFUSED);
      const location = await grant(choice.filePaths[0]);
      try {
        if (epoch !== ownerEpoch) { await letGo(location.locationId); return { opened: false }; }
        owned.add(location.locationId);
        const recovery = await recoverPage(workspace, location.locationId);
        if (epoch !== ownerEpoch) { owned.delete(location.locationId); await letGo(location.locationId); return { opened: false }; }
        return { opened: true, location, recovery };
      } catch (error) {
        if (owned.delete(location.locationId)) await letGo(location.locationId);
        throw error;
      }
    }),
    recoverPage: (workspace, location, offset) => leased(() => recoverPage(workspace, location, offset)),
    // The window's Open folder: a native dialog under the active-project lease.
    openFolder: () => leased(async () => {
      ready();
      if (!dialog) throw new BrowseRefused('Folder browsing is unavailable.');
      const epoch = ownerEpoch;
      const choice = await dialog.showOpenDialog(window, { title: 'Open folder', buttonLabel: 'Open', properties: ['openDirectory', 'dontAddToRecent'] });
      if (choice.canceled || !choice.filePaths?.length) return { opened: false };
      if (choice.filePaths.length !== 1) throw new BrowseRefused(ROOT_REFUSED);
      const location = await grant(choice.filePaths[0]);
      if (epoch !== ownerEpoch) {
        // The page that asked has gone away while the dialog was open: nothing could ever close this grant.
        await letGo(location.locationId);
        return { opened: false };
      }
      owned.add(location.locationId);
      return { opened: true, location };
    }),
    close: locationId => leased(async () => {
      if (typeof locationId !== 'string' || !ID.test(locationId)) throw new BrowseRefused('Use a folder identifier issued by MultiWell.');
      ready();
      const result = pick(await engineJson(await revoke(locationId)), ['locationId', 'revoked']);
      owned.delete(locationId);
      return result;
    }),
    // The window's page is gone (reload, crash, close): revoke the grants it opened and any
    // opened by a dialog still on screen. CLI grants are not in `owned` and stay.
    async releaseOwned() {
      ownerEpoch++;
      adopt();
      for (const locationId of owned) owed.add(locationId);
      owned.clear();
      // A status short of ready can still have a running engine: an unproven stop is one.
      if (!runtime.engineRunning()) { owed.clear(); return 0; }
      return drain();
    },
    // Headless operations; the content broker already holds the active-project lease.
    task(request) { return leased(() => this.dispatch(request)); },
    async dispatch({ action, input }) {
      if (WORKSPACE_ACTIONS.includes(action)) {
        ready();
        const value = workspaceInput(action, input);
        if (action === 'browse-recover') return pick(await engineJson(await runtime.browseControl('workspace-recover', { workspaceId: value.workspace, locationId: value.location, offset: value.offset ?? 0, limit: value.limit ?? 250 })), ['workspaceId', 'locationId', 'bindings', 'nextOffset', 'associationsRestored', 'availability']);
        if (action !== 'browse-relink') return workspaceRead(runtime, action, value, engineJson, bounded);
        const location = await grant(value.path);
        try {
          const result = await engineJson(await runtime.browseControl('workspace-recover', { workspaceId: value.workspace, locationId: location.locationId, offset: value.offset ?? 0, limit: value.limit ?? 250 }));
          return { location, ...pick(result, ['workspaceId', 'locationId', 'bindings', 'nextOffset', 'associationsRestored', 'availability']) };
        } catch (error) { await letGo(location.locationId); throw error; }
      }
      const value = checkedInput(action, input);
      if (action === 'browse-open') return grant(value.path);
      ready();
      if (action === 'browse-close') return pick(await engineJson(await revoke(value.location)), ['locationId', 'revoked']);
      return read(action, value);
    },
  };
}

// The window's two browse channels. Each call is validated as coming from the trusted
// main frame before anything else happens; Open folder takes no argument at all.
export function installBrowseIpc({ ipcMain, validateMain, authority }) {
  ipcMain.handle('mediawell:task', (event, ...args) => {
    validateMain(event);
    if (args.length !== 1 || !args[0] || Object.keys(args[0]).some(key => !['action','input'].includes(key)) || !['browse-task-plan','browse-task-action'].includes(args[0]?.action)) throw new TypeError('Choose a selected task operation.');
    return leasedTask(args[0]);
  });
  const leasedTask = request => authority.task(request);
  ipcMain.handle('mediawell:browse-open', (event, ...args) => {
    validateMain(event);
    if (args.length) throw new TypeError('This action takes no arguments.');
    return authority.openFolder();
  });
  ipcMain.handle('mediawell:browse-close', (event, ...args) => {
    validateMain(event);
    if (args.length !== 1) throw new TypeError('Close one browsed folder.');
    return authority.close(args[0]);
  });
  ipcMain.handle('mediawell:workspace-reconnect', (event, ...args) => {
    validateMain(event);
    if (args.length !== 1) throw new TypeError('Choose one saved workspace.');
    return authority.recoverWorkspace(args[0]);
  });
  ipcMain.handle('mediawell:workspace-recover-page', (event, ...args) => {
    validateMain(event);
    if (args.length !== 3) throw new TypeError('Recover one bounded workspace page.');
    return authority.recoverPage(...args);
  });
  return ['mediawell:task', 'mediawell:browse-open', 'mediawell:browse-close', 'mediawell:workspace-reconnect', 'mediawell:workspace-recover-page'];
}

// Binds the window's unsaved grants to the page that holds them: a main-frame navigation
// (reload), a crashed renderer or a destroyed window revokes them. Same-document navigation
// (hash changes) and sub-frames leave them alone.
export function bindBrowseOwner({ contents, authority }) {
  const release = () => { void authority.releaseOwned().catch(() => {}); };
  if (!contents?.on) return release;
  contents.on('did-start-navigation', details => { if (details?.isMainFrame && !details.isSameDocument) release(); });
  contents.on('render-process-gone', release);
  contents.on('destroyed', release);
  return release;
}
