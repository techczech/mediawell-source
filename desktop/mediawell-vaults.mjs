// Vaults and their remembered folder access (main process only).
//
// A vault is a name, one or more folders, a record-folder location and a Local only setting,
// kept in the app's own support folder. macOS security-scoped bookmarks do not apply to this
// app (docs/adr/decision-mediawell-browse-authority.md), so what is remembered is MultiWell's
// own authority: each folder's resolved path, device and inode, plus its volume's UUID.
//
// The rules this module exists to hold:
// - Only a native folder choice by the person adds a location. The window receives opaque,
//   one-use pick tokens and display text; no path ever crosses the bridge towards main.
// - Stored authority is re-checked every time, and only ever reaches the same folder: a link
//   anywhere in the path, or a different directory at the path, is refused and shown as away,
//   not re-granted. The engine then binds the folder itself and compares its identity, so
//   a swap after this check is refused too.
// - Nothing here reaches the headless content broker or the engine: the CLI and engine routes
//   cannot list, add or open a vault. Turning Local only off takes a native question.
// - Turning Local only on stops the vault's worker before it reports on, so that once the setting
//   says on nothing more leaves. If the stop fails the setting is still saved, the person is told in a
//   native warning, the stop is retried on every later request, and the vault gets no key until it lands.
// - A vault's Local only can be locked on, by vault id, for good (the CARE archive's rule). Only a
//   person's command sets a lock, with the app closed (`lockLocalOnly`), no verb lifts it, and a
//   store where a locked vault is not Local only is refused whole.
// - Removing a vault or a folder forgets it and revokes its grants. It touches no file.
//
// Grants made here use the engine's own vault pool, so a vault's folders never compete with
// the eight folders the window can hold open. Grants last as long as the window's page and the
// engine; opening the vault again re-establishes them without asking.
//
// Access that should be gone is only reported gone when it is. A revocation that fails while
// the engine is up is retried once, then the engine is restarted, since grants die with it. A
// grant whose answer never arrived is cancelled by its one-use operation id, the same way. A vault's
// index goes with its access on every path, and is owed the same way: while its close is owed, the
// vault's access is not reported gone.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { BrowseRefused, LOCATION_FIELDS, checkedBrowseRoot, engineJson, pick } from './mediawell-browse.mjs';
import { keptCopies, keptPath } from './mediawell-kept-copies.mjs';

// `folders` is both the most one vault holds and the engine's vault pool
// (MAX_VAULT_LOCATIONS in rag_worker/browse_locations.py), so any one vault can always open.
export const VAULT_LIMITS = Object.freeze({ vaults: 256, folders: 64, nameChars: 120, picks: 128, storeBytes: 8 * 1024 * 1024 });
const SCHEMA_VERSION = 1;
const CHECK_MS = 5000;
// A volume lookup answers inside the check above, so its failure still reaches the identity check.
const VOLUME_MS = 3000;
const ID = /^[0-9a-f]{32}$/, DIGITS = /^[0-9]{1,20}$/, UUID = /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UNREADABLE = 'Your saved vaults could not be read. MultiWell has not changed them.';
const UNSAVED = 'The vault could not be saved. Check available disk space.';
const NO_VAULT = 'This vault no longer exists.';
const NO_FOLDER = 'This folder is no longer in the vault.';
const CHANGED = 'This folder changed since it was chosen. Choose it again.';
const RECORD_INSIDE = 'The record folder cannot be inside one of your folders. Choose another place.';
const RECORD_UNAVAILABLE = 'MultiWell could not use that record folder. Choose another place.';
const ONE_FOLDER = 'A vault keeps at least one folder. Remove the vault instead.';
const TOO_MANY = `A vault can hold up to ${VAULT_LIMITS.folders} folders.`;
const NO_DIALOG = 'Choosing a folder is unavailable.';
const NO_ROOM = 'MultiWell could not free room for this vault. Quit MultiWell and open it again.';
const NOT_RELEASED = 'MultiWell could not release a folder it no longer trusts, so this vault did not open. Quit MultiWell and open it again.';
const RESTARTED = 'MultiWell restarted its engine to release folder access. Open the vault again.';
const NOT_STOPPED = name => ({ type: 'warning', noLink: true, buttons: ['OK'], message: `MultiWell could not stop the work running in ${name}.`,
  detail: 'Local only is on, and this vault gets no key, so no new item can be sent. Work already running may carry on until MultiWell stops it, and it keeps trying. Quit MultiWell to be sure. A request already on its way to a company cannot be recalled.' });
const LOCKED = 'This vault stays Local only. Its archive does not allow sending anything to hosted services.';

const object = (value, keys) => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const validPath = value => typeof value === 'string' && value.startsWith('/') && value !== '/' && !value.endsWith('/') && !value.includes('\0') &&
  Buffer.byteLength(value) <= 1023 && path.normalize(value) === value;
// RegExp.prototype.test coerces its argument (123 and ['123'] both pass), so the type comes first.
const text = (pattern, value) => typeof value === 'string' && pattern.test(value);
const validLocation = value => validPath(value.path) && text(DIGITS, value.device) && text(DIGITS, value.inode) && (value.volume === null || text(UUID, value.volume));
const LOCATION_KEYS = ['path', 'device', 'inode', 'volume'];
const validStamp = value => text(STAMP, value);

// The lock is written only on a vault that has one, so a store without locks is the same as before.
function validLock(value) {
  return !Object.hasOwn(value, 'localOnlyLocked') || (value.localOnlyLocked === true && value.localOnly === true);
}

function validFolder(folder, support) {
  const plain = ['id', ...LOCATION_KEYS];
  if (!text(ID, folder?.id) || !validLocation(folder)) return false;
  if (!Object.hasOwn(folder, 'placement')) return object(folder, plain);
  return object(folder, [...plain, 'placement', 'keptFrom', 'keptAt', 'keptName']) && folder.placement === 'beside' &&
    folder.path === keptPath(support, folder.id) && validStamp(folder.keptAt) && cleanName(folder.keptName) === folder.keptName &&
    object(folder.keptFrom, ['vaultId', 'folderId']) && text(ID, folder.keptFrom.vaultId) && text(ID, folder.keptFrom.folderId);
}

function validVault(value, support) {
  const keys = ['id', 'name', 'createdAt', 'lastOpenedAt', 'localOnly', 'folders', 'record'];
  if (Object.hasOwn(value ?? {}, 'localOnlyLocked')) keys.push('localOnlyLocked');
  if (Object.hasOwn(value ?? {}, 'emptyAfterRemovingCopy')) keys.push('emptyAfterRemovingCopy');
  return object(value, keys) && validLock(value) && text(ID, value.id) &&
    typeof value.name === 'string' && cleanName(value.name) === value.name && validStamp(value.createdAt) && (value.lastOpenedAt === null || validStamp(value.lastOpenedAt)) &&
    typeof value.localOnly === 'boolean' && Array.isArray(value.folders) && value.folders.length <= VAULT_LIMITS.folders &&
    (value.folders.length ? !Object.hasOwn(value, 'emptyAfterRemovingCopy') : value.emptyAfterRemovingCopy === true) &&
    value.folders.every(folder => validFolder(folder, support)) &&
    new Set(value.folders.map(folder => folder.id)).size === value.folders.length &&
    object(value.record, LOCATION_KEYS) && validLocation(value.record);
}

function validStore(value, support) {
  return object(value, ['schemaVersion', 'vaults']) && value.schemaVersion === SCHEMA_VERSION && Array.isArray(value.vaults) &&
    value.vaults.length <= VAULT_LIMITS.vaults && value.vaults.every(vault => validVault(vault, support)) && new Set(value.vaults.map(vault => vault.id)).size === value.vaults.length;
}

// A person's vault name; null when it cannot be one.
function cleanName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name && [...name].length <= VAULT_LIMITS.nameChars && !/\p{C}/u.test(name) ? name : null;
}

const missing = error => error?.code === 'ENOENT';

// The durable file. A file that fails any check is refused and never overwritten: a damaged or
// hand-edited store must not silently lose vaults, or silently admit a value (Local only off).
class VaultFile {
  constructor(support) {
    this.support = support;
    this.directory = path.join(support, 'vaults');
    this.filename = path.join(this.directory, 'vaults.json');
  }

  async #directory() {
    const seen = await fs.lstat(this.directory);
    if (!seen.isDirectory() || seen.isSymbolicLink() || seen.uid !== process.getuid() || (seen.mode & 0o022)) throw new BrowseRefused(UNREADABLE);
  }

  async read({ requireStore = false } = {}) {
    let file;
    try {
      await this.#directory();
      file = await fs.open(this.filename, constants.O_RDONLY | constants.O_NOFOLLOW);
      const seen = await file.stat();
      if (!seen.isFile() || seen.uid !== process.getuid() || seen.size > VAULT_LIMITS.storeBytes) throw new Error('storage');
      const value = JSON.parse(await file.readFile('utf8'));
      if (!validStore(value, this.support)) throw new Error('schema');
      return value;
    } catch (error) {
      if (missing(error)) return requireStore ? null : { schemaVersion: SCHEMA_VERSION, vaults: [] };
      throw new BrowseRefused(UNREADABLE);
    } finally { await file?.close(); }
  }

  // Temporary file, flushed, renamed over the old one, directory flushed: a crash leaves the
  // old store or the finished new one. The rename is the commit. A failure before it throws and
  // nothing changed; a failure after it cannot be undone, so the caller goes on as committed
  // and `durable: false` says the directory flush is unconfirmed.
  async write(value) {
    const bytes = JSON.stringify(value);
    if (!validStore(value, this.support) || Buffer.byteLength(bytes) > VAULT_LIMITS.storeBytes) throw new BrowseRefused(UNSAVED);
    await fs.mkdir(this.directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw new BrowseRefused(UNSAVED); });
    await this.#directory();
    const temporary = path.join(this.directory, `.vaults-${randomBytes(12).toString('hex')}.tmp`);
    let file, folder, durable = true, ownedStage = false;
    try {
      file = await fs.open(temporary, 'wx', 0o600);
      ownedStage = true;
      await file.writeFile(bytes);
      await file.sync();
      await file.close();
      file = null;
      await fs.rename(temporary, this.filename);
    } catch {
      await file?.close().catch(() => {});
      if (ownedStage) await fs.rm(temporary, { force: true }).catch(() => {});
      throw new BrowseRefused(UNSAVED);
    }
    try {
      folder = await fs.open(this.directory, constants.O_RDONLY);
      await folder.sync();
    } catch { durable = false; }
    finally { await folder?.close().catch(() => {}); }
    return { durable };
  }
}

const run = (file, args) => new Promise(resolve => {
  execFile(file, args, { timeout: CHECK_MS, maxBuffer: 256 * 1024, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C' } }, (error, stdout) => resolve(error ? null : stdout));
});

// The UUID of the volume holding a folder, or null where it has none (network shares). A device
// number is assigned at mount and may differ after a reconnect or restart; this does not.
export async function volumeIdentity(folder) {
  const device = (await run('/usr/bin/stat', ['-f', '%Sd', folder]))?.trim();
  if (!device || !/^disk[0-9]+(?:s[0-9]+)*$/.test(device)) return null;
  const found = (await run('/usr/sbin/diskutil', ['info', '-plist', device]))?.match(/<key>VolumeUUID<\/key>\s*<string>([0-9A-Fa-f-]{36})<\/string>/)?.[1].toUpperCase();
  return found && UUID.test(found) ? found : null;
}

const away = reason => ({ state: 'away', reason });
const within = (work, fallback, ms = CHECK_MS) => {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); timer.unref?.(); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

const inside = (child, parent) => child === parent || child.startsWith(`${parent}/`);
const sameIdentity = (one, other) => one.device === other.device && one.inode === other.inode;
const unconfirmed = saved => saved.durable ? {} : { durabilityUnconfirmed: true };

// My library: a vault kept in MultiWell's own storage. Its folder and record folder are ordinary
// private folders in the app's data (made by the caller), so it needs no special case in the store
// and gets the same re-checks as any vault. Only the library migration calls this, with the app
// proven closed. Repeating a call with the same id changes nothing, so a resumed migration is safe.
export async function registerKeptVault(support, { id, name, folder, record, volumeOf = volumeIdentity, now = () => new Date() }) {
  const file = new VaultFile(support);
  const store = await file.read();
  if (store.vaults.some(vault => vault.id === id)) return;
  if (store.vaults.some(vault => vault.name.toLowerCase() === name.toLowerCase())) throw new BrowseRefused(`You already have a vault called ${name}.`);
  const location = async where => {
    const root = await checkedBrowseRoot(where);
    return { path: root.path, device: root.device, inode: root.inode, volume: await volumeOf(root.path).catch(() => null) };
  };
  store.vaults.push({ id, name, createdAt: now().toISOString(), lastOpenedAt: null, localOnly: true,
    folders: [{ id: randomBytes(16).toString('hex'), ...await location(folder) }], record: await location(record) });
  await file.write(store);
}

export async function keptVaultExists(support, id) {
  return (await new VaultFile(support).read()).vaults.some(vault => vault.id === id);
}

// Holds Local only on for this vault for good. For the person's `mediawell vault lock-local-only`
// command alone, with the app proven closed. Keyed on the id, one way, and in no verb.
export async function lockLocalOnly(support, id) {
  if (!text(ID, id)) throw new BrowseRefused('Use a vault identifier issued by MultiWell.');
  const file = new VaultFile(support);
  const store = await file.read();
  const vault = store.vaults.find(entry => entry.id === id);
  if (!vault) throw new BrowseRefused(NO_VAULT);
  Object.assign(vault, { localOnly: true, localOnlyLocked: true });
  return { vaultId: id, name: vault.name, localOnly: true, localOnlyLocked: true, ...unconfirmed(await file.write(store)) };
}

export function createVaultAuthority({ runtime, support, dialog = null, window = null, leased = work => work(), volumeOf = volumeIdentity, volumes = '/Volumes', beforeRestart = () => {} }) {
  const file = new VaultFile(support);
  const picks = new Map();
  // vault id -> (folder id -> location id), least recently opened vault first.
  const grants = new Map();
  // Control calls that did not land and could not be settled by a restart, by location, operation
  // id or index key: { operation, body, vault, folder }. Each revocation or cancellation may hold a
  // pool slot, and each is retried before the next operation.
  const stranded = new Map();
  // Counts changes to what a task may reach. A place carries the count it was looked up at, and
  // the engine refuses one older than the last change it was told of.
  let workEpoch = 1;
  // The count at each vault's last change of access: a search looked up before it answers for nothing.
  const accessChanged = new Map();
  let grantsOf = null, ownerEpoch = 0, queue = Promise.resolve(), restarts = 0;

  // Vaults whose worker was told to stop and has not been proved gone, with the attempt under way.
  const stopsOwed = new Map();
  const serial = work => { retryStops(); const result = queue.then(work, work); queue = result.catch(() => {}); return result; };
  const ready = () => { if (runtime.state?.status !== 'ready') throw new BrowseRefused('Start MultiWell and prepare its engine before opening a vault.'); };
  const checkedId = (value, message) => { if (typeof value !== 'string' || !ID.test(value)) throw new BrowseRefused(message); return value; };
  const vaultId = value => checkedId(value, 'Use a vault identifier issued by MultiWell.');
  const folderId = value => checkedId(value, 'Use a folder identifier issued by MultiWell.');
  const vaultIn = (store, id) => { const vault = store.vaults.find(entry => entry.id === id); if (!vault) throw new BrowseRefused(NO_VAULT); return vault; };
  const disk = location => { const rest = path.relative(volumes, location); return rest && !rest.startsWith('..') ? rest.split('/')[0] : null; };
  const display = location => { const home = os.homedir(); return location === home || location.startsWith(`${home}/`) ? `~${location.slice(home.length)}` : location; };
  const described = location => ({ name: path.basename(location), displayPath: display(location), disk: disk(location) });

  function lookFailed(error, current) {
    if (missing(error)) return away(path.dirname(current) === volumes ? 'not-connected' : 'moved');
    if (error?.code === 'ENOTDIR' || error?.code === 'ELOOP') return away('replaced');
    return away('no-access');
  }

  async function look(entry, probe) {
    let current = '';
    for (const part of entry.path.split('/').slice(1)) {
      current += `/${part}`;
      let seen;
      try { seen = await fs.lstat(current); } catch (error) { return lookFailed(error, current); }
      if (seen.isSymbolicLink() || !seen.isDirectory()) return away('replaced');
    }
    let seen, real;
    try { [seen, real] = await Promise.all([fs.lstat(entry.path, { bigint: true }), fs.realpath(entry.path)]); }
    catch (error) { return lookFailed(error, entry.path); }
    if (real !== entry.path || String(seen.ino) !== entry.inode) return away('replaced');
    const device = String(seen.dev);
    if (entry.volume && (probe || device !== entry.device)) {
      // A stored UUID is compared on every open, and for the metadata-only list when the device
      // number changed. A different UUID is another volume whatever its numbers say. Only a
      // lookup that gives no answer falls back to the device and inode.
      const volume = await within(Promise.resolve().then(() => volumeOf(entry.path)).catch(() => null), null, VOLUME_MS);
      if (volume ? volume !== entry.volume : device !== entry.device) return away('replaced');
    } else if (device !== entry.device) return away('replaced');
    if (probe) {
      // macOS asks for or refuses its own file-access consent here, not at a later read.
      try { await (await fs.opendir(entry.path)).close(); } catch (error) { return lookFailed(error, entry.path); }
    }
    return { state: 'available', device };
  }

  // Whether a stored location is still the folder the person chose. A folder that does not
  // answer in time counts as away, so one dead disk cannot hold up the rest of the vault.
  const inspect = (entry, { probe = false } = {}) => within(look(entry, probe).catch(() => away('no-access')), away('not-connected'));

  const stateOf = check => check.state === 'available' ? { state: 'available' } : { state: 'away', reason: check.reason };
  const folderView = (folder, check) => ({ folderId: folder.id, ...described(folder.path), ...stateOf(check),
    ...(folder.placement ? { name: folder.keptName, keptAt: folder.keptAt, copiedFrom: folder.keptFrom } : {}) });
  const vaultView = (vault, checks) => ({
    vaultId: vault.id, name: vault.name, createdAt: vault.createdAt, lastOpenedAt: vault.lastOpenedAt, localOnly: vault.localOnly, ...(vault.localOnlyLocked ? { localOnlyLocked: true } : {}),
    folders: vault.folders.map((folder, index) => folderView(folder, checks[index])),
    record: { ...described(vault.record.path), ...stateOf(checks[vault.folders.length]) },
  });
  const stored = vault => [...vault.folders, vault.record];
  // An open vault's checked record folder, the folders that are here now (possibly none) and the ids of all its stored folders, or null.
  const placeOf = async (id, keptReads = false) => {
    const vault = vaultIn(await file.read(), vaultId(id));
    if (!grants.has(id)) return null;
    const checks = await Promise.all(stored(vault).map(entry => inspect(entry, { probe: true })));
    const place = (entry, check) => ({ path: entry.path, device: check.device, inode: entry.inode });
    const record = checks[vault.folders.length];
    const folders = vault.folders.flatMap((folder, index) => checks[index].state === 'available' ? [{ id: folder.id, ...place(folder, checks[index]), ...(folder.placement ? { placement: folder.placement } : {}) }] : []);
    const members = vault.folders.map(folder => folder.id);
    if (record.state === 'available') return { epoch: workEpoch, record: place(vault.record, record), folders, members };
    if (!keptReads) return null;
    const copies = folders.filter(folder => folder.placement === 'beside' && grants.get(id)?.has(folder.id));
    return copies.length ? { epoch: workEpoch, record: null, folders: copies, members } : null;
  };

  // A device number found stale (same volume, same inode) replaces the stored one.
  function refreshed(vault, checks) {
    let changed = false;
    stored(vault).forEach((entry, index) => {
      if (checks[index].state === 'available' && checks[index].device !== entry.device) { entry.device = checks[index].device; changed = true; }
    });
    return changed;
  }

  // Grants belong to one engine: once it has gone, nothing is held and nothing is owed.
  function adopt() { grants.clear(); stranded.clear(); grantsOf = runtime.token; }

  // Whether one revoke or cancel took effect. Twice against the engine, then a restart: the
  // restart's stop is proven before it resolves, whether or not the next engine comes up. It is
  // refused while another engine operation runs or when the old engine cannot be proven gone;
  // that returns false. Status alone proves nothing: an engine whose stop failed is not 'ready'.
  async function landed({ operation, body }) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await runtime.browseControl(operation, body);
        if (response.ok || response.status === 404) return true;
      } catch { /* judged below */ }
      if (!runtime.engineRunning()) return true;
    }
    // Refused anyway, so the window is not taken down for nothing.
    if (runtime.operation) return false;
    try {
      await Promise.resolve().then(beforeRestart).catch(() => {});
      await runtime.switchProject(runtime.project);
    } catch { return false; }
    adopt();
    restarts++;
    return true;
  }

  async function attempt(key, request) {
    const done = await landed(request);
    if (done) stranded.delete(key); else stranded.set(key, request);
    return done;
  }

  const indexKey = id => `index-${id}`;
  const revocation = (location, vault, folder) => ({ operation: 'revoke', body: { locationId: location }, vault, folder });
  const release = (location, vault, folder) => attempt(location, revocation(location, vault, folder));
  // True only when nothing of this vault, or of this one folder, is still owed a revocation.
  const accessClear = (vault, folder) => ![...stranded.values()].some(entry => entry.vault === vault && (folder === undefined || entry.folder === folder));

  // Grants belong to one engine; a restart or project switch has already dropped them.
  async function settle() {
    if (grantsOf !== runtime.token) adopt();
    for (const [key, request] of [...stranded]) if (stranded.has(key) && !await attempt(key, request)) break;
  }

  // A task must not outlive what it read through: this returns once the engine has fenced the
  // vault and any worker on it has gone, and is owed like a revocation otherwise. The vault's own
  // release does the same through `index-close`.
  const fenceTasks = (id, folder) => {
    accessChanged.set(id, ++workEpoch);
    return attempt(`tasks-${id}-${folder}`, { operation: 'task-revoke', body: { vaultId: id, epoch: workEpoch }, vault: id, folder });
  };

  // One attempt at a time for a vault. True once its worker is proved gone.
  function stopWorker(id) {
    const under = stopsOwed.get(id);
    if (under) return under;
    const attempted = fenceTasks(id, 'local-only').catch(() => false).then(stopped => {
      if (stopped) stopsOwed.delete(id); else stopsOwed.set(id, null);
      return stopped;
    });
    stopsOwed.set(id, attempted);
    return attempted;
  }

  // Not awaited: the engine may be waiting on the very request that got here.
  function retryStops() { for (const [id, under] of stopsOwed) if (!under) void stopWorker(id); }

  const updatePlans = new Map();
  function cancelPlans(id, folder) {
    let cancelled = false;
    for (const plan of updatePlans.values()) {
      if ((id === undefined || plan.id === id) && (folder === undefined || plan.folder === folder)) {
        plan.controller.abort();
        cancelled = true;
      }
    }
    return cancelled;
  }

  async function releaseVault(id) {
    cancelPlans(id);
    const held = grants.get(id);
    grants.delete(id);
    accessChanged.set(id, ++workEpoch);
    // The index first: nothing may stay readable through it once the folders have gone.
    let reachable = await attempt(indexKey(id), { operation: 'index-close', body: { vaultId: id }, vault: id });
    for (const [folder, location] of held ?? []) {
      if (reachable) reachable = await release(location, id, folder);
      else stranded.set(location, revocation(location, id, folder));
    }
    return accessClear(id);
  }

  async function releaseFolder(id, folder) {
    cancelPlans(id, folder);
    await fenceTasks(id, folder);
    const held = grants.get(id), location = held?.get(folder);
    held?.delete(folder);
    if (location) await release(location, id, folder);
    return accessClear(id, folder);
  }

  // The pool holds what is open and what could not be released. Another vault's grants go,
  // least recently opened first, when this vault needs the room; opening that vault again asks
  // nothing. `released` names only vaults whose access went, and no room means no open.
  async function makeRoom(id, wanted) {
    const released = [];
    const others = () => [...grants].filter(([other]) => other !== id);
    const taken = () => others().reduce((sum, [, held]) => sum + held.size, 0) + [...stranded.values()].filter(entry => !['index-close', 'task-revoke'].includes(entry.operation)).length;
    for (const [other] of others()) {
      if (taken() + wanted <= VAULT_LIMITS.folders) break;
      if (!await releaseVault(other)) break;
      released.push(other);
    }
    if (taken() + wanted > VAULT_LIMITS.folders) throw new BrowseRefused(NO_ROOM);
    return released;
  }

  // A vault's index opens beside the others. It is the app's own data, not folder access, so a
  // failure here is not a failed open: the folders still work and a search says the vault is closed.
  // Opening it answers a close still owed from an earlier release: the vault is in use again.
  const indexOpen = async id => {
    stranded.delete(indexKey(id));
    try { return (await runtime.browseControl('index-open', { vaultId: id })).ok === true; } catch { return false; }
  };

  async function stillBound(location) {
    try { return (await engineJson(await runtime.request(`/api/browse/locations/${location}/availability`))).root === 'available'; }
    catch { return false; }
  }

  // A grant carries a one-use operation id. An engine refusal (4xx) is an answer: nothing was
  // admitted. Anything else may have been admitted unseen, so the id is cancelled: the engine
  // refuses a late admission or revokes one already made.
  // `record` is the record folder as just checked, or null when it is away: what the engine makes
  // of this folder's files goes under the record only if it knows where that is.
  async function grantFolder(id, folder, device, record) {
    const operationId = randomBytes(16).toString('hex');
    const root = { path: folder.path, device, inode: folder.inode, pool: 'vault', operationId, ...(folder.placement ? { sidecars: true } : {}), ...(record ? { vault: { id, folder: folder.id, record } } : {}) };
    let response;
    try {
      response = await runtime.browseControl('grant', root);
      const location = pick(await engineJson(response), LOCATION_FIELDS);
      if (!text(ID, location.locationId)) throw new BrowseRefused('MultiWell returned an unexpected browse response.');
      return location;
    } catch (error) {
      if (!(response?.status >= 400 && response.status < 500)) await attempt(operationId, { operation: 'cancel', body: { operationId }, vault: id, folder: folder.id });
      if (response?.status === 429 && error && typeof error === 'object') error.busy = true;
      throw error;
    }
  }

  async function letGo(id, folder, location, held) {
    held.delete(folder.id);
    if (!await release(location, id, folder.id)) throw new BrowseRefused(NOT_RELEASED);
  }

  // `steady` throws once the engine this open began on has gone. A release can restart it, and a
  // restart detaches `held`, so the check stands between the last release and the grant: a grant
  // made past that point would be live on the new engine and tracked by nothing.
  async function openFolder(id, folder, check, held, steady, record) {
    const existing = held.get(folder.id);
    if (check.state !== 'available') {
      if (existing) await letGo(id, folder, existing, held);
      return { check, location: null };
    }
    if (existing && await stillBound(existing)) {
      try { return { check, location: pick(await engineJson(await runtime.request(`/api/browse/locations/${existing}`)), LOCATION_FIELDS) }; }
      catch { /* granted again below */ }
    }
    if (existing) await letGo(id, folder, existing, held);
    steady();
    try {
      const location = await grantFolder(id, folder, check.device, record);
      held.set(folder.id, location.locationId);
      return { check, location };
    } catch (error) {
      // The engine was busy (429): nothing is wrong with the folder, so the person is told to try again.
      if (error?.busy === true) return { check: away('try-again'), location: null };
      // The engine's own identity check refused it: whatever is there now is not granted.
      const again = await inspect(folder);
      return { check: again.state === 'available' ? away('no-access') : again, location: null };
    }
  }

  // Tokens name what a native dialog returned; nothing else can enter the store.
  // A folder pick names at most one outstanding suggestion, which goes when the pick goes.
  const drop = token => {
    const entry = picks.get(token);
    picks.delete(token);
    if (entry?.suggestion) picks.delete(entry.suggestion);
  };

  function issue(kind, location, volume, identity, parent = null) {
    while (picks.size >= VAULT_LIMITS.picks) drop(picks.keys().next().value);
    const token = randomBytes(16).toString('hex');
    picks.set(token, { kind, path: location, volume, identity, parent, suggestion: null });
    return { pick: token, ...described(location) };
  }

  const pickOf = (token, kind) => {
    const entry = typeof token === 'string' && ID.test(token) ? picks.get(token) : null;
    if (!entry || entry.kind !== kind) throw new BrowseRefused('Choose the folder again.');
    return entry;
  };
  const folderPicks = tokens => {
    if (!Array.isArray(tokens) || tokens.length < 1 || tokens.length > VAULT_LIMITS.folders || new Set(tokens).size !== tokens.length) throw new BrowseRefused('Choose between 1 and 64 folders.');
    return tokens.map(token => pickOf(token, 'folder'));
  };
  const locationOf = ({ path: where, volume, identity }) => ({ path: where, device: identity.device, inode: identity.inode, volume });

  async function chosenFolders(entries, existing, record) {
    const folders = [...existing];
    const added = [];
    for (const entry of entries) {
      const location = locationOf(entry);
      if ((await inspect(location, { probe: true })).state !== 'available') throw new BrowseRefused(CHANGED);
      if (folders.some(folder => folder.inode === location.inode && folder.device === location.device)) throw new BrowseRefused('This folder is already in the vault.');
      if (inside(record, location.path)) throw new BrowseRefused(RECORD_INSIDE);
      const folder = { id: randomBytes(16).toString('hex'), ...location };
      folders.push(folder);
      added.push(folder);
    }
    if (folders.length > VAULT_LIMITS.folders) throw new BrowseRefused(TOO_MANY);
    return added;
  }

  // Removes a record folder this call made, once the path is still that directory. rmdir also
  // refuses anything with content in it.
  async function unmake({ path: where, device, inode }) {
    try {
      const seen = await fs.lstat(where, { bigint: true });
      if (seen.isDirectory() && !seen.isSymbolicLink() && sameIdentity({ device: String(seen.dev), inode: String(seen.ino) }, { device, inode })) await fs.rmdir(where);
    } catch { /* left in place: an empty folder, and never someone else's */ }
  }

  // The record folder is made when the vault takes it, so its identity can be stored and
  // re-checked like a folder's. Its contents are ticket 20's and later; it stays empty here.
  // A chosen pick names a folder the native dialog returned. A suggestion authorises only
  // creating an absent folder in the parent it verified: an existing target fails the mkdir.
  async function recordFolder(entry, folders) {
    if (folders.some(folder => inside(entry.path, folder.path))) throw new BrowseRefused(RECORD_INSIDE);
    if (entry.identity) {
      const location = locationOf(entry);
      if ((await inspect(location)).state !== 'available') throw new BrowseRefused(CHANGED);
      return { location, made: null };
    }
    const parent = path.dirname(entry.path);
    let made;
    try {
      if (!sameIdentity(await checkedBrowseRoot(parent), entry.parent)) throw new BrowseRefused(RECORD_UNAVAILABLE);
      await fs.mkdir(entry.path);
      const seen = await fs.lstat(entry.path, { bigint: true });
      made = { path: entry.path, device: String(seen.dev), inode: String(seen.ino) };
    } catch { throw new BrowseRefused(RECORD_UNAVAILABLE); }
    try {
      const root = await checkedBrowseRoot(entry.path);
      if (!sameIdentity(root, made) || !sameIdentity(await checkedBrowseRoot(parent), entry.parent)) throw new BrowseRefused(RECORD_UNAVAILABLE);
      return { location: { path: root.path, device: root.device, inode: root.inode, volume: entry.volume }, made };
    } catch {
      await unmake(made);
      throw new BrowseRefused(RECORD_UNAVAILABLE);
    }
  }

  async function chosen(value) {
    const root = await checkedBrowseRoot(value);
    return { root, volume: await volumeOf(root.path).catch(() => null) };
  }

  // A native folder dialog; null when the person cancelled or the page that asked has gone.
  async function ask(options) {
    if (!dialog) throw new BrowseRefused(NO_DIALOG);
    const epoch = ownerEpoch;
    const choice = await dialog.showOpenDialog(window, options);
    if (choice.canceled || !choice.filePaths?.length || epoch !== ownerEpoch) return null;
    const found = [];
    for (const value of choice.filePaths) found.push(await chosen(value));
    return epoch === ownerEpoch ? found : null;
  }

  // The nearest place beside the first folder, on its disk and outside every chosen folder:
  // { candidate, parent } when it is free, { candidate, exists } when something is there, or
  // null. Whatever is there stays unnamed by any token.
  async function suggestedPlace(name, entries) {
    const leaf = [...`${name} record`.replace(/[/:\\]/g, '-').replace(/^\.+/, '')];
    while (Buffer.byteLength(leaf.join('')) > 255) leaf.splice(leaf.length - 8, 1);
    let parent = path.dirname(entries[0].path);
    while (entries.some(entry => inside(parent, entry.path))) parent = path.dirname(parent);
    if (parent === '/' || !leaf.length) return null;
    const candidate = path.join(parent, leaf.join(''));
    if (!validPath(candidate) || entries.some(entry => inside(candidate, entry.path))) return null;
    let base;
    try {
      base = await checkedBrowseRoot(parent);
      if (base.device !== (await fs.stat(entries[0].path, { bigint: true })).dev.toString()) return null;
    } catch { return null; }
    try {
      await fs.lstat(candidate);
      return { candidate, exists: true };
    } catch (error) {
      return missing(error) ? { candidate, parent: { device: base.device, inode: base.inode } } : null;
    }
  }

  const defaultLibrary = 'My library';
  const copyTarget = (snapshot, id) => id === null
    ? snapshot.vaults.find(vault => vault.name.toLowerCase() === defaultLibrary.toLowerCase()) ?? null
    : vaultIn(snapshot, vaultId(id));
  function allowCopy(source, target, snapshot) {
    if (source.localOnlyLocked && !target?.localOnlyLocked) throw new BrowseRefused('Choose a vault that also stays Local only.');
    if (target && target.folders.length >= VAULT_LIMITS.folders) throw new BrowseRefused(TOO_MANY);
    if (!target && snapshot.vaults.length >= VAULT_LIMITS.vaults) throw new BrowseRefused('You have reached the most vaults MultiWell can hold.');
  }

  async function copySource(id, folder) {
    vaultId(id); folderId(folder);
    ready();
    if (runtime.project?.importRoot || !grants.get(id)?.has(folder)) throw new BrowseRefused('Open the source folder in its vault first.');
    const snapshot = await file.read(), vault = vaultIn(snapshot, id);
    const entry = vault.folders.find(candidate => candidate.id === folder);
    if (!entry || entry.placement) throw new BrowseRefused('Choose a folder in its original location.');
    const check = await inspect(entry, { probe: true });
    if (check.state !== 'available') throw new BrowseRefused('The source folder is not connected.');
    return { vault, entry, source: { path: entry.path, device: check.device, inode: entry.inode } };
  }

  function keptRegistration(id, folder, snapshot) {
    vaultId(id); folderId(folder);
    ready();
    if (runtime.project?.importRoot || !grants.has(id)) throw new BrowseRefused('Open the vault that holds the kept copy first.');
    const vault = vaultIn(snapshot, id);
    const kept = vault.folders.find(entry => entry.id === folder && entry.placement === 'beside');
    if (!kept) throw new BrowseRefused('Choose a kept copy.');
    return { vault, kept };
  }

  async function registeredCopy(id, folder, snapshot) {
    const current = keptRegistration(id, folder, snapshot);
    if (!grants.get(id)?.has(folder)) throw new BrowseRefused('Open the kept folder in its vault first.');
    if ((await inspect(current.kept, { probe: true })).state !== 'available') throw new BrowseRefused('The kept folder is no longer available.');
    return current;
  }

  async function updateSource(vault, kept, snapshot) {
    const sourceVault = snapshot.vaults.find(entry => entry.id === kept.keptFrom.vaultId);
    const entry = sourceVault?.folders.find(entry => entry.id === kept.keptFrom.folderId && !entry.placement);
    if (!entry) throw new BrowseRefused('The original folder is no longer in its vault.');
    if (sourceVault.localOnlyLocked && !vault.localOnlyLocked) throw new BrowseRefused('This original must stay in a vault that is locked Local only.');
    const check = await inspect(entry, { probe: true });
    if (check.state !== 'available') throw new BrowseRefused('The original folder is not connected. Connect it to update the copy.');
    // The earlier copy binds these saved IDs. This read does not open the original vault or grant browsing access.
    return { path: entry.path, device: check.device, inode: entry.inode };
  }

  async function findFallback(store, vault, checks) {
    const missing = new Map(vault.folders.flatMap((folder, index) =>
      !folder.placement && checks[index].state === 'away' && ['not-connected', 'moved'].includes(checks[index].reason)
        ? [[folder.id, folder]] : []));
    if (!missing.size) return null;
    const here = vault.folders.find((folder, index) => checks[index].state === 'available' &&
      folder.keptFrom?.vaultId === vault.id && missing.has(folder.keptFrom.folderId));
    if (here) return { vault, checks, folder: here, original: missing.get(here.keptFrom.folderId) };
    if (vault.folders.some((_, index) => checks[index].state === 'available')) return null;
    for (const target of store.vaults) {
      if (target.id === vault.id || (vault.localOnly && !target.localOnly) || (vault.localOnlyLocked && !target.localOnlyLocked)) continue;
      for (const folder of target.folders) {
        const original = folder.keptFrom?.vaultId === vault.id && missing.get(folder.keptFrom.folderId);
        if (!original || (await inspect(folder, { probe: true })).state !== 'available') continue;
        const targetChecks = await Promise.all(stored(target).map(entry => inspect(entry, { probe: true })));
        if (targetChecks[target.folders.indexOf(folder)].state === 'available') return { vault: target, checks: targetChecks, folder, original };
      }
    }
    return null;
  }

  const copies = keptCopies(runtime, support, request => serial(async () => {
    const { id, copy, target, owner, token, root } = request;
    if (token !== runtime.token || owner.page !== ownerEpoch || !grants.get(owner.vaultId)?.has(owner.folderId) ||
        (accessChanged.get(owner.vaultId) ?? 0) > owner.epoch) throw new BrowseRefused('The source folder access changed during the copy.');
    const snapshot = await file.read();
    const source = vaultIn(snapshot, owner.vaultId);
    let vault = copyTarget(snapshot, target);
    allowCopy(source, vault, snapshot);
    if (copy.path !== keptPath(support, id)) throw new BrowseRefused('MultiWell could not verify the copy location.');
    const found = await checkedBrowseRoot(copy.path);
    if (found.device !== copy.device || found.inode !== copy.inode) throw new BrowseRefused('The verified copy moved before it could be registered.');
    if (vault && inside(vault.record.path, found.path)) throw new BrowseRefused(RECORD_INSIDE);
    if (!vault) {
      const record = await engineJson(await runtime.browseControl('kept-copy', { operation: 'library-records', support: root }));
      if (record.path !== path.join(support, 'kept-copies', 'library-records')) throw new BrowseRefused(RECORD_UNAVAILABLE);
      const checked = await checkedBrowseRoot(record.path);
      if (checked.device !== record.device || checked.inode !== record.inode) throw new BrowseRefused(RECORD_UNAVAILABLE);
      vault = { id: randomBytes(16).toString('hex'), name: defaultLibrary, createdAt: new Date().toISOString(), lastOpenedAt: null,
        localOnly: true, folders: [], record: { ...record, volume: null } };
      snapshot.vaults.push(vault);
    }
    delete vault.emptyAfterRemovingCopy;
    vault.folders.push({ id, path: found.path, device: found.device, inode: found.inode, volume: null, placement: 'beside',
      keptFrom: { vaultId: owner.vaultId, folderId: owner.folderId }, keptAt: new Date().toISOString(), keptName: owner.name });
    await file.write(snapshot);
    return vault.id;
  }));

  const removeDetail = 'This removes the entire kept folder from MultiWell storage, including any files you added and the records beside them. Your original files stay where they are.';
  async function confirmCopyRemoval(message, detail = removeDetail, owner = window) {
    if (!dialog) throw new BrowseRefused(NO_DIALOG);
    const answer = await dialog.showMessageBox(owner, {
      type: 'warning', message, detail, noLink: true,
      buttons: ['Cancel', 'Remove the copy'], defaultId: 0, cancelId: 0,
    });
    return answer.response === 1;
  }

  async function unregisteredCopy(id) {
    const snapshot = await file.read({ requireStore: true });
    if (!snapshot) throw new BrowseRefused('Restore the vault list before removing a kept copy from Storage.');
    return copies.unregistered(id, snapshot.vaults);
  }

  let startupSweep, sweptToken;
  function sweepKeptCopies() {
    if (runtime.state?.status !== 'ready') return;
    if (startupSweep && sweptToken === runtime.token) return startupSweep;
    sweptToken = runtime.token;
    startupSweep = serial(async () => {
      const snapshot = await file.read({ requireStore: true });
      if (!snapshot) return;
      const registered = snapshot.vaults.flatMap(vault => vault.folders.filter(folder => folder.placement === 'beside').map(folder => folder.id));
      const { removed, cleared = [] } = await copies.sweep(registered);
      for (const identifier of cleared) {
        if (ID.test(identifier)) process.stderr.write(`MultiWell: cleared the removal note for registered kept copy ${identifier}.\n`);
      }
      for (const identifier of removed) {
        if (/^(?:\.pending-)?[0-9a-f]{32}$/.test(identifier)) {
          process.stderr.write(`MultiWell: removed unregistered kept-copy storage ${identifier}.\n`);
        }
      }
    }).catch(() => {
      process.stderr.write('MultiWell: could not check for leftover kept copies.\n');
    });
    return startupSweep;
  }

  return {
    sweepKeptCopies,
    // Every vault with each folder's state, most recently used first. Metadata only: no folder
    // is opened or listed and no engine is needed, so it works before the engine is ready.
    list: () => serial(async () => {
      const store = await file.read();
      const checked = await Promise.all(store.vaults.map(vault => Promise.all(stored(vault).map(entry => inspect(entry)))));
      if (store.vaults.map((vault, index) => refreshed(vault, checked[index])).some(Boolean)) await file.write(store).catch(() => {});
      const order = vault => vault.lastOpenedAt ?? vault.createdAt;
      return { vaults: store.vaults.map((vault, index) => vaultView(vault, checked[index])).sort((a, b) => (order(a) < order(b) ? 1 : order(a) > order(b) ? -1 : 0)) };
    }),

    keepCopyPlan: (id, folder) => leased(() => serial(async () => {
      const { source } = await copySource(id, folder);
      return copies.plan(source);
    })),
    keepCopyStart: (id, folder, destination) => leased(() => serial(async () => {
      const page = ownerEpoch;
      const { vault, entry, source } = await copySource(id, folder);
      const snapshot = await file.read();
      if (page !== ownerEpoch) throw new BrowseRefused('Open the source folder in its vault first.');
      const target = copyTarget(snapshot, destination);
      allowCopy(vault, target, snapshot);
      return copies.start(source, target?.id ?? null, {
        vaultId: id, folderId: folder, page, epoch: workEpoch,
        name: cleanName([...described(entry.path).name].slice(0, VAULT_LIMITS.nameChars).join('')) ?? 'Kept folder',
      });
    })),
    keepCopyStatus: id => copies.status(id),
    keepCopyPause: id => copies.pause(id),

    async keepCopyUpdatePlan(id, folder) {
      vaultId(id); folderId(folder);
      const key = `${id}/${folder}`;
      cancelPlans(id, folder);
      const controller = new AbortController();
      const planning = { id, folder, controller };
      const page = ownerEpoch;
      updatePlans.set(key, planning);
      try {
        return await leased(async () => {
          const { source, kept, epoch, token } = await serial(async () => {
            const snapshot = await file.read();
            const { vault, kept } = await registeredCopy(id, folder, snapshot);
            return { source: await updateSource(vault, kept, snapshot), kept, epoch: workEpoch, token: runtime.token };
          });
          controller.signal.throwIfAborted();
          const result = await copies.updatePlan(source, kept, controller.signal);
          controller.signal.throwIfAborted();
          if (page !== ownerEpoch || token !== runtime.token || !grants.get(id)?.has(folder) ||
              (accessChanged.get(id) ?? 0) > epoch) throw new BrowseRefused('The kept folder access changed during the check.');
          return result;
        });
      } catch (error) {
        if (controller.signal.aborted) throw new BrowseRefused('Update planning was cancelled.');
        throw error;
      } finally {
        if (updatePlans.get(key) === planning) updatePlans.delete(key);
      }
    },
    keepCopyCancelPlan(id, folder) {
      return cancelPlans(vaultId(id), folderId(folder));
    },
    keepCopyUpdate: (id, folder, checkEveryFile = false) => leased(() => serial(async () => {
      if (typeof checkEveryFile !== 'boolean') throw new BrowseRefused('Choose how MultiWell checks the copy.');
      const page = ownerEpoch;
      const snapshot = await file.read();
      const { vault, kept } = await registeredCopy(id, folder, snapshot);
      const source = await updateSource(vault, kept, snapshot);
      if (page !== ownerEpoch) throw new BrowseRefused('Open the kept folder in its vault first.');
      cancelPlans(id, folder);
      return copies.update(source, id, kept, checkEveryFile);
    })),
    keepCopyRemove: (id, folder) => leased(async () => {
      const page = ownerEpoch;
      const { kept, willDelete } = await serial(async () => {
        const { kept } = keptRegistration(id, folder, await file.read());
        const willDelete = (await inspect(kept, { probe: true })).state === 'available';
        if (willDelete && !grants.get(id)?.has(folder)) throw new BrowseRefused('Open the kept folder in its vault first.');
        return { kept, willDelete };
      });
      const accepted = await confirmCopyRemoval(`Remove the copy of ${kept.keptName}?`, willDelete ? removeDetail
        : 'MultiWell could not verify the kept folder. This only removes it from the vault. No files will be deleted.');
      if (!accepted) return { removed: false };
      return serial(async () => {
        await settle();
        const snapshot = await file.read();
        const current = keptRegistration(id, folder, snapshot);
        if (page !== ownerEpoch || !sameIdentity(current.kept, kept)) throw new BrowseRefused('The copy changed. Open its vault again.');
        if (copies.busy()) throw new BrowseRefused('A copy is in progress. Wait for it to finish before removing this copy.');
        let canDelete = willDelete && grants.get(id)?.has(folder) &&
          (await inspect(current.kept, { probe: true })).state === 'available';
        // Verify storage before saving, and revoke this folder using the existing task and browse fences.
        if (canDelete) {
          try { await copies.checkRemoval(current.kept); }
          catch (error) {
            if ((await inspect(current.kept, { probe: true })).state === 'available') throw error;
            canDelete = false;
          }
        }
        if (!await releaseFolder(id, folder)) throw new BrowseRefused(NOT_RELEASED);
        current.vault.folders = current.vault.folders.filter(entry => entry.id !== folder);
        if (!current.vault.folders.length) current.vault.emptyAfterRemovingCopy = true;
        const saved = await file.write(snapshot);
        if (!canDelete) return { removed: true, detachedOnly: true, ...unconfirmed(saved) };
        // If directory durability is unconfirmed, the old store can reappear after a crash.
        // Only remove writes the cleanup note, after the vault save is confirmed durable.
        const cleaned = saved.durable && await copies.remove(current.kept).then(() => true, () => false);
        return { removed: true, ...(cleaned ? {} : { cleanupPending: true }), ...unconfirmed(saved) };
      });
    }),
    removeUnregisteredCopy: (id, owner) => leased(async () => {
      folderId(id);
      ready();
      const kept = await serial(() => unregisteredCopy(id));
      if (!await confirmCopyRemoval('Remove this unregistered kept copy?', removeDetail, owner)) return { removed: false };
      return serial(async () => {
        ready();
        if (copies.busy()) throw new BrowseRefused('A copy is in progress. Wait for it to finish before removing this copy.');
        const current = await unregisteredCopy(id);
        if (!sameIdentity(kept, current)) throw new BrowseRefused('The copy changed. Open Storage again.');
        await copies.checkRemoval(current);
        await copies.remove(current);
        return { removed: true };
      });
    }),
    keptStorage: () => leased(async () => {
      await startupSweep;
      const snapshot = await file.read({ requireStore: true });
      return copies.storage(snapshot?.vaults ?? [], { allowRemoval: !!snapshot });
    }),

    // New vault's Add a folder…: native dialog, one or more folders.
    chooseFolders: () => leased(async () => {
      const found = await ask({ title: 'Add a folder', buttonLabel: 'Add', properties: ['openDirectory', 'multiSelections', 'dontAddToRecent'] });
      if (!found) return { chosen: false, picks: [] };
      return { chosen: true, picks: found.map(({ root, volume }) => issue('folder', root.path, volume, { device: root.device, inode: root.inode })) };
    }),

    // Change… beside the record folder.
    chooseRecordFolder: () => leased(async () => {
      const found = await ask({ title: 'Choose the record folder', buttonLabel: 'Use this folder', properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'] });
      if (!found) return { chosen: false };
      if (found.length !== 1) throw new BrowseRefused('Choose one record folder.');
      return { chosen: true, ...issue('record', found[0].root.path, found[0].volume, { device: found[0].root.device, inode: found[0].root.inode }) };
    }),

    // The suggested record folder for the folders chosen so far. Main derives it from a native
    // choice. `suggestion` is a pick only for a place that is free, and each folder pick has one
    // outstanding: asking again invalidates the last. `existing` says what is already there, with
    // no token: adopting that folder takes the native chooser. Both null when no place qualifies.
    suggestRecordFolder: (name, tokens) => serial(async () => {
      const entries = folderPicks(tokens);
      for (const entry of entries) { if (entry.suggestion) picks.delete(entry.suggestion); entry.suggestion = null; }
      const place = await within(suggestedPlace(cleanName(name) ?? 'Vault', entries).catch(() => null), null);
      if (!place) return { suggestion: null, existing: null };
      if (place.exists) return { suggestion: null, existing: described(place.candidate) };
      const suggestion = issue('record', place.candidate, entries[0].volume, null, place.parent);
      // The page can go during the checks, and issuing can push out the oldest pick.
      if (tokens.some(token => !picks.has(token))) { picks.delete(suggestion.pick); throw new BrowseRefused('Choose the folder again.'); }
      for (const entry of entries) entry.suggestion = suggestion.pick;
      return { suggestion, existing: null };
    }),

    create: (name, folderTokens, recordToken) => serial(async () => {
      const clean = cleanName(name);
      if (!clean) throw new BrowseRefused('Give the vault a name.');
      const entries = folderPicks(folderTokens), record = pickOf(recordToken, 'record');
      const store = await file.read();
      if (store.vaults.length >= VAULT_LIMITS.vaults) throw new BrowseRefused('You have reached the most vaults MultiWell can hold.');
      if (store.vaults.some(vault => vault.name.toLowerCase() === clean.toLowerCase())) throw new BrowseRefused(`You already have a vault called ${clean}. Choose another name.`);
      const folders = await chosenFolders(entries, [], record.path);
      const { location, made } = await recordFolder(record, folders);
      const vault = { id: randomBytes(16).toString('hex'), name: clean, createdAt: new Date().toISOString(), lastOpenedAt: null, localOnly: true, folders, record: location };
      store.vaults.push(vault);
      let saved;
      try { saved = await file.write(store); }
      catch (error) { if (made) await unmake(made); throw error; }
      [...folderTokens, recordToken].forEach(drop);
      return { ...vaultView(vault, await Promise.all(stored(vault).map(entry => inspect(entry)))), ...unconfirmed(saved) };
    }),

    rename: (id, name) => serial(async () => {
      vaultId(id);
      const clean = cleanName(name);
      if (!clean) throw new BrowseRefused('Give the vault a name.');
      const store = await file.read();
      const vault = vaultIn(store, id);
      if (store.vaults.some(other => other.id !== id && other.name.toLowerCase() === clean.toLowerCase())) throw new BrowseRefused(`You already have a vault called ${clean}. Choose another name.`);
      vault.name = clean;
      return { vaultId: id, name: clean, ...unconfirmed(await file.write(store)) };
    }),

    addFolders: (id, tokens) => serial(async () => {
      vaultId(id);
      const entries = folderPicks(tokens);
      const store = await file.read();
      const vault = vaultIn(store, id);
      const added = await chosenFolders(entries, vault.folders, vault.record.path);
      if (added.length) delete vault.emptyAfterRemovingCopy;
      vault.folders.push(...added);
      const saved = await file.write(store);
      tokens.forEach(drop);
      return { ...vaultView(vault, await Promise.all(stored(vault).map(entry => inspect(entry)))), ...unconfirmed(saved) };
    }),

    // Choose where it moved…: the person's native choice replaces the stored identity, and the
    // old grant is revoked, so nothing stays reachable through the old binding.
    relocateFolder: (id, folder) => leased(async () => {
      vaultId(id); folderId(folder);
      const saved = vaultIn(await serial(() => file.read()), id).folders.find(entry => entry.id === folder);
      if (!saved) throw new BrowseRefused(NO_FOLDER);
      if (saved.placement) throw new BrowseRefused('A kept copy stays in MultiWell storage.');
      const found = await ask({ title: 'Choose where this folder moved', buttonLabel: 'Use this folder', properties: ['openDirectory', 'dontAddToRecent'] });
      if (!found) return { relocated: false };
      if (found.length !== 1) throw new BrowseRefused('Choose one folder.');
      const { root, volume } = found[0];
      return serial(async () => {
        await settle();
        const store = await file.read();
        const vault = vaultIn(store, id);
        const entry = vault.folders.find(candidate => candidate.id === folder);
        if (!entry || entry.placement) throw new BrowseRefused(NO_FOLDER);
        if (vault.folders.some(other => other.id !== folder && other.inode === root.inode && other.device === root.device)) throw new BrowseRefused('This folder is already in the vault.');
        if (inside(vault.record.path, root.path)) throw new BrowseRefused(RECORD_INSIDE);
        Object.assign(entry, { path: root.path, device: root.device, inode: root.inode, volume });
        const saved = await file.write(store);
        const accessReleased = await releaseFolder(id, folder);
        return { relocated: true, accessReleased, vault: vaultView(vault, await Promise.all(stored(vault).map(item => inspect(item)))), ...unconfirmed(saved) };
      });
    }),

    removeFolder: (id, folder) => leased(() => serial(async () => {
      vaultId(id); folderId(folder);
      await settle();
      const store = await file.read();
      const vault = vaultIn(store, id);
      const entry = vault.folders.find(entry => entry.id === folder);
      if (!entry) throw new BrowseRefused(NO_FOLDER);
      if (entry.placement === 'beside') throw new BrowseRefused('Use Remove the copy to remove this kept folder.');
      if (vault.folders.length === 1) throw new BrowseRefused(ONE_FOLDER);
      vault.folders = vault.folders.filter(entry => entry.id !== folder);
      const saved = await file.write(store);
      return { removed: true, accessReleased: await releaseFolder(id, folder), ...unconfirmed(saved) };
    })),

    // Forgets the vault and revokes its grants. Its folders and record folder are not touched.
    remove: id => leased(() => serial(async () => {
      vaultId(id);
      await settle();
      const store = await file.read();
      const vault = vaultIn(store, id);
      if (vault.folders.some(folder => folder.placement === 'beside')) {
        throw new BrowseRefused('Use Remove the copy for each kept folder before removing this vault.');
      }
      store.vaults = store.vaults.filter(vault => vault.id !== id);
      const saved = await file.write(store);
      return { removed: true, accessReleased: await releaseVault(id), ...unconfirmed(saved) };
    })),

    // Replaces where the record will be kept. No record is moved.
    setRecordFolder: (id, token) => serial(async () => {
      vaultId(id);
      const entry = pickOf(token, 'record');
      const store = await file.read();
      const vault = vaultIn(store, id);
      const { location, made } = await recordFolder(entry, vault.folders);
      vault.record = location;
      let saved;
      try { saved = await file.write(store); }
      catch (error) { if (made) await unmake(made); throw error; }
      picks.delete(token);
      await fenceTasks(id, 'record');
      // Best effort: if this is lost, what is made from now on goes to the private cache or the old record until the vault next opens.
      if (grants.has(id)) await runtime.browseControl('vault-record', { vaultId: id, record: { path: location.path, device: location.device, inode: location.inode } }).catch(() => {});
      return { ...vaultView(vault, await Promise.all(stored(vault).map(item => inspect(item)))), ...unconfirmed(saved) };
    }),

    // Turning it on is one call. Turning it off is the person's native answer: the page cannot
    // give it, so no renderer can open a vault to external models by itself.
    setLocalOnly: (id, value) => leased(async () => {
      vaultId(id);
      if (typeof value !== 'boolean') throw new BrowseRefused('Choose whether this vault is Local only.');
      const change = next => serial(async () => {
        const store = await file.read();
        const vault = vaultIn(store, id);
        // Looked at again here: the lock may have been set while the question was open.
        if (vault.localOnlyLocked && !next) throw new BrowseRefused(LOCKED);
        const turnedOn = next && (!vault.localOnly || stopsOwed.has(id));
        vault.localOnly = next;
        const saved = unconfirmed(await file.write(store));
        // Saved first: a worker that outlives this must find the setting on at its next item.
        const stopped = !turnedOn || await stopWorker(id);
        return { vaultId: id, localOnly: next, ...saved, ...(stopped ? {} : { stopFailed: true }) };
      });
      if (value) {
        const answer = await change(true);
        if (answer.stopFailed && dialog) void file.read().then(store => dialog.showMessageBox(window, NOT_STOPPED(vaultIn(store, id).name))).catch(() => {});
        return answer;
      }
      const vault = vaultIn(await serial(() => file.read()), id);
      if (vault.localOnlyLocked) throw new BrowseRefused(LOCKED);
      if (!vault.localOnly) return { vaultId: id, localOnly: false };
      if (!dialog) throw new BrowseRefused(NO_DIALOG);
      const answer = await dialog.showMessageBox(window, {
        type: 'warning', message: `Turn off Local only for ${vault.name}?`, noLink: true,
        detail: 'External models will be offered in this vault, marked Leaves this Mac. Nothing leaves yet: not until you run a task that uses one. Every run asks first and says what will be sent, how many items and to which company. You can tick Local only again at any time. No other vault changes.',
        buttons: ['Keep Local only', 'Turn off'], defaultId: 0, cancelId: 0,
      });
      return answer.response === 1 ? change(false) : { vaultId: id, localOnly: true };
    }),

    // For model work, main process only. Anything but a stored false is Local only. The engine
    // asks this while it may hold its control lock, and a queued job here can be waiting on that
    // lock, so this is not queued: a read sees the store from before or after a rename.
    // It stays Local only while a stop is owed, so that vault gets no key meanwhile; each ask retries.
    modelPolicyRevision: id => grants.has(id) ? (accessChanged.get(id) ?? 0) : null,
    localOnly: async id => {
      if (stopsOwed.has(id)) { retryStops(); return true; }
      try { return vaultIn(await file.read(), vaultId(id)).localOnly !== false; } catch { return true; }
    },

    // A permanent Local only lock also withholds saved Selections.
    selectionLocked: async id => vaultIn(await file.read(), vaultId(id)).localOnlyLocked === true,

    // The stored record-folder location, re-checked, for main-process consumers (tickets 22 and
    // 23); never sent to the window. Null while it is away.
    recordLocation: id => serial(async () => {
      const vault = vaultIn(await file.read(), vaultId(id));
      return (await inspect(vault.record, { probe: true })).state === 'available' ? vault.record.path : null;
    }),

    // Where an open vault's files are, for tasks (main process only, never sent to the window):
    // the folders still the ones chosen, and the record folder. A folder that is away stays out,
    // as it does on open. Null when the vault is not open or its record folder is away: a task has
    // nowhere to write.
    workPlace: id => serial(async () => {
      const { members, ...found } = await placeOf(id) ?? {};
      return found.folders?.length ? found : null;
    }),

    // Where an open vault's records are, for reading one item's record (main process only): the workPlace, plus
    // `members`, the ids of every folder stored in the vault, away or not. A record of an away folder stays readable
    // from the record folder; its original is not reached. Item reads may use held copies' sidecars while
    // the record folder is away. The other consumers have no record place then.
    recordPlace: (id, keptReads = false) => serial(() => placeOf(id, keptReads)),

    // Whether what was looked up at `epoch` still stands. Not queued, and it reads no file: it is the
    // last step before a search's results reach the window, so a release before it wins.
    stillHeld: (id, epoch) => grants.has(id) && (accessChanged.get(id) ?? 0) <= epoch,

    // A vault's name, for main's own questions.
    vaultName: id => serial(async () => vaultIn(await file.read(), vaultId(id)).name),

    // The vaults open now. A task runs only in one of these.
    opened: () => [...grants.keys()],

    // Re-checks every folder and the record folder, then grants what is still the chosen folder.
    // A folder that is away stays out; the rest of the vault opens.
    open: id => leased(() => serial(async () => {
      vaultId(id);
      ready();
      if (runtime.project?.importRoot) throw new BrowseRefused('The teaching example opens only its own folder. Remove the example to open a vault.');
      await settle();
      ready();
      // A restart ends every grant, those made by this open included, and the window's page with
      // them. Nothing this open holds would be real, so it stops and says so. The count sees a
      // restart made here, whether or not the next engine came up; the token sees one made elsewhere.
      const engine = restarts;
      const steady = () => { if (restarts !== engine || runtime.token !== grantsOf) throw new BrowseRefused(RESTARTED); };
      const store = await file.read();
      let vault = vaultIn(store, id);
      let checks = await Promise.all(stored(vault).map(entry => inspect(entry, { probe: true })));
      const fallback = await findFallback(store, vault, checks);
      if (fallback && fallback.vault.id !== id) {
        if (grants.has(id) && !await releaseVault(id)) throw new BrowseRefused(NOT_RELEASED);
        vault = fallback.vault;
        checks = fallback.checks;
        id = vault.id;
      }
      refreshed(vault, checks);
      const released = await makeRoom(id, vault.folders.filter((_folder, index) => checks[index].state === 'available').length);
      steady();
      const held = grants.get(id) ?? new Map();
      grants.delete(id);
      grants.set(id, held);
      const opened = [];
      const recordCheck = checks[vault.folders.length];
      const record = recordCheck.state === 'available' ? { path: vault.record.path, device: recordCheck.device, inode: vault.record.inode } : null;
      for (const [index, folder] of vault.folders.entries()) {
        opened.push(await openFolder(id, folder, checks[index], held, steady, record));
        steady();
      }
      vault.lastOpenedAt = new Date().toISOString();
      await file.write(store).catch(() => {});
      const view = vaultView(vault, [...opened.map(entry => entry.check), checks[vault.folders.length]]);
      const searchable = await indexOpen(id);
      const useCopy = fallback && opened[vault.folders.indexOf(fallback.folder)]?.location;
      return { opened: true, released, searchable,
        ...(useCopy ? { copyFallback: { folderId: fallback.folder.id, disk: disk(fallback.original.path) } } : {}),
        vault: { ...view, folders: view.folders.map((folder, index) => ({ ...folder, location: opened[index].location })) } };
    })),

    close: id => leased(() => serial(async () => {
      vaultId(id);
      await settle();
      return { closed: true, accessReleased: await releaseVault(id) };
    })),

    // The window's page is gone (reload, crash, close): its picks and grants go with it. A
    // dialog still on screen returns nothing. Opening the vault again asks nothing.
    async releaseOwned() {
      ownerEpoch++;
      cancelPlans();
      picks.clear();
      return serial(async () => {
        await settle();
        for (const id of [...grants.keys()]) await releaseVault(id);
      });
    },
  };
}

// The window's verbs. Each carries only ids, pick tokens, a name or a boolean; every call is
// validated as coming from the trusted main frame first. There is no path argument, and these
// verbs are not in BROWSE_ACTIONS, so the headless content broker does not reach them.
const VERBS = [['list', 0], ['chooseFolders', 0], ['chooseRecordFolder', 0], ['suggestRecordFolder', 2], ['create', 3], ['rename', 2], ['addFolders', 2],
  ['relocateFolder', 2], ['removeFolder', 2], ['remove', 1], ['setRecordFolder', 2], ['setLocalOnly', 2], ['open', 1], ['close', 1], ['keepCopyPlan', 2], ['keepCopyStart', 3], ['keepCopyStatus', 1], ['keepCopyPause', 1], ['keepCopyUpdatePlan', 2], ['keepCopyCancelPlan', 2], ['keepCopyUpdate', 3], ['keepCopyRemove', 2]];

export function installVaultIpc({ ipcMain, validateMain, authority }) {
  return VERBS.map(([verb, count]) => {
    const channel = `mediawell:vault-${verb}`;
    ipcMain.handle(channel, (event, ...args) => {
      validateMain(event);
      if (args.length !== count) throw new TypeError('Invalid vault request.');
      return authority[verb](...args);
    });
    return channel;
  });
}
