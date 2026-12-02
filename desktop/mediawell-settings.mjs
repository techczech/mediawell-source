import fs from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants, openSync, closeSync, fstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { SettingsStore } from '@app-patterns/settings/node';
import { valueOf } from '@app-patterns/settings';
import { schema, commandAdapter, legacyChord, settingsWriteRule, values, inferenceKeys } from '../shared/mediawell-shell.mjs';
import { ArchivePreferences } from './archive-preferences.cjs';
import { libraryData } from './mediawell-support.cjs';
import { randomBytes } from 'node:crypto';
import { inferenceState, parseOperationRecord } from './mediawell-teaching-files.mjs';
import { teachingDataRoots } from './mediawell-teaching.mjs';

export async function readPrivateJSON(filename, max = 256 * 1024) {
  let file;
  try {
    file = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > max) throw new Error('Invalid private settings file.');
    return JSON.parse(await file.readFile('utf8'));
  } catch (error) { if (error.code === 'ENOENT') return null; throw new Error('Saved settings could not be read safely.'); }
  finally { await file?.close(); }
}
function readGuard(filename, field) {
  let fd;
  try {
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16384) throw new Error();
    return parseOperationRecord(readFileSync(fd, 'utf8'), field);
  } catch (error) { if (error.code === 'ENOENT') return null; throw new Error('The current engine operation could not be checked.'); }
  finally { if (fd !== undefined) closeSync(fd); }
}
export function inferenceChangeProblem(support) {
  try {
    // The engine records its operations in the active app-owned data root: the
    // library, or the teaching example while it is open (both during a switch).
    for (const data of teachingDataRoots(support)) {
      if (['processing', 'importing', 'pausing'].includes(readGuard(path.join(data, 'desktop-job.json'), 'state')?.state)) return 'Wait for the current job or pause it before changing inference settings.';
      for (const id of ['embedding', 'transcription', 'generation']) if (readGuard(path.join(data, `desktop-model-${id}.json`), 'status')?.status === 'downloading') return 'Wait for model downloads before changing inference settings.';
      const activity = inferenceState(data);
      if (activity === 'unreadable') throw new Error('The current engine operation could not be checked.');
      if (activity === 'active') return 'Wait for the current search or answer before changing inference settings.';
    }
  } catch { return 'The current engine operation could not be checked. Reopen MultiWell.'; }
  return null;
}
const probeWrites = new AsyncLocalStorage();
const probeOwners = new WeakMap();
const probeKeys = ['generation_route', 'ollama_url', 'ollama_model', 'ollama_digest', 'generation_consent'];
export const staleProbeDetail = 'Inference settings changed while testing. Test the current settings again.';
const sameProbeRecipient = (state, expected) => {
  const current = values(state);
  return probeKeys.every(key => current[key] === expected[key]);
};

export async function pinOllamaProbe(store, expected, digest) {
  const owner = probeOwners.get(store);
  if (!owner) return { ok: false, error: 'The tested model identity could not be saved.' };
  // The context belongs to this operation and this store. A second probe or
  // another Settings writer cannot replace its expected recipient.
  const recipient = Object.fromEntries(probeKeys.map(key => [key, expected[key]]));
  const result = await probeWrites.run({ owner, expected: recipient }, () => store.set('ollama_digest', digest));
  if (!result.ok) return result;
  // No-op operations skip beforeWrite, so their locked state must still match
  // the original recipient, including its prior digest. Only a guarded mutation
  // may replace that digest with the probe result.
  const pinnedRecipient = result.entries.length === 0 ? recipient : { ...recipient, ollama_digest: digest };
  return sameProbeRecipient(result.state, pinnedRecipient)
    ? result : { ok: false, code: 'rejected', error: staleProbeDetail };
}

// A lifecycle retry of getStartedVisible carries the newest change of that setting it
// was formed against. Judged on the locked, freshly read file, like the probe pin, and
// scoped to its own operation and store: a later explicit change by anyone wins.
const visibilityWrites = new AsyncLocalStorage();
const supersededDetail = 'The Get started button setting was changed since. That later choice stands.';
const latestVisibilityChange = state => {
  let newest = null;
  for (const entry of state?.changes || []) if (entry?.key === 'getStartedVisible' && (!newest || entry.at > newest.at)) newest = entry;
  return newest ? String(newest.id) : null;
};

export const settingsOptions = (support, version) => {
  const beforeWrite = proposal => {
    const probe = probeWrites.getStore();
    if (probe?.owner === beforeWrite && !sameProbeRecipient(proposal.before, probe.expected)) return { reject: staleProbeDetail };
    const retry = visibilityWrites.getStore();
    if (retry?.owner === beforeWrite && latestVisibilityChange(proposal.before) !== retry.since) return { reject: supersededDetail };
    const rejection = settingsWriteRule(proposal);
    if (rejection) return rejection;
    const old = values(proposal.before), next = values(proposal.next);
    if (inferenceKeys.some(key => old[key] !== next[key])) {
      const problem = inferenceChangeProblem(support);
      if (problem) return { reject: problem };
    }
  };
  return { dir: path.join(support, 'preferences'), app: schema.app, schema, registry: commandAdapter, appVersion: version, beforeWrite };
};

// The shared settings a support folder without settings.json would be seeded with, from
// its old preferences file and engine configuration; null when there is nothing to seed.
// Throws when the shared write rule refuses the result. Reads only; the migration runs
// it on a staged copy before commit, the app when it first opens the settings.
export async function seededSettings({ support, version }) {
  const old = new ArchivePreferences(support);
  const legacy = await readPrivateJSON(old.filename);
  const engine = await readPrivateJSON(path.join(libraryData(support), 'private-desktop-config.json'));
  if (!legacy && !engine) return null;
  const { loadState } = await import('@app-patterns/settings');
  const { randomUUID } = await import('node:crypto');
  const prefs = legacy ? (await old.load()).prefs : {};
  const settings = { ...prefs }; delete settings.bindings;
  for (const key of ['inference_mode', 'remote_url', 'remote_consent']) if (engine && Object.hasOwn(engine, key)) settings[key] = engine[key];
  const keys = Object.fromEntries(Object.entries(prefs.bindings || {}).map(([id, chord]) => [id === 'help' ? 'cheat' : id, legacyChord(chord)]));
  const loaded = loadState({ legacy: true }, { schema, appVersion: version, commands: commandAdapter, now: Date.now, newId: randomUUID, migrate: () => ({ settings, keys }) });
  if (legacy) {
    const history = (await old.load()).history.filter(entry => entry.key !== 'bindings').map(entry => ({
      id: randomUUID(), at: Date.parse(entry.at), key: entry.key, from: entry.before, to: entry.after,
      who: { kind: 'you' }, fromOrigin: 'local', toOrigin: 'local',
    }));
    loaded.state.changes = [...loaded.state.changes, ...history].slice(0, 300);
  }
  const reject = settingsWriteRule({ before: { settings: {}, keys: {}, changes: [] }, next: loaded.state });
  if (reject) throw new Error(reject.reject);
  return loaded.state;
}

export async function openMediaWellSettings({ support, version, watch = true, onChange }) {
  const opts = settingsOptions(support, version);
  // Only seed a missing shared file. The old file and its history remain intact.
  // A process that races the migration uses the same create-exclusive destination.
  await fs.mkdir(opts.dir, { recursive: true, mode: 0o700 });
  if ((await fs.lstat(opts.dir)).isSymbolicLink()) throw new Error('The settings folder must not be a link.');
  const filename = path.join(opts.dir, 'settings.json');
  try {
    await fs.lstat(filename);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const seeded = await seededSettings({ support, version });
    if (seeded) {
      const temporary = path.join(opts.dir, `.mediawell-migration-${randomBytes(12).toString('hex')}.tmp`);
      try {
        const file = await fs.open(temporary, 'wx', 0o600);
        try { await file.writeFile(JSON.stringify(seeded)); await file.sync(); } finally { await file.close(); }
        try { await fs.link(temporary, filename); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      } finally { await fs.rm(temporary, { force: true }); }
    }
  }
  const store = new SettingsStore({ ...opts, watch, onChange });
  probeOwners.set(store, opts.beforeWrite);
  await store.ready;
  if (store.problem()) { await store.close(); throw new Error(store.problem().error); }
  return store;
}

// Get started button visibility is the shared getStartedVisible setting. An agent's
// change goes through its own attributed store instance on the same locked file.
// latest() identifies the newest recorded change of that setting. set() without since
// is an explicit choice; with since (that id, or null) it is a lifecycle retry, written
// only if no change has been recorded since, else { ok:false, code:'superseded' }. A
// same-value retry writes nothing (the store skips beforeWrite) and succeeds. Every
// outcome leaves the app's store holding the file's actual state.
export function getStartedVisibility(store, support, version) {
  const write = async (target, owner, next, since) => {
    if (since === undefined) return target.set('getStartedVisible', next);
    if (!owner) return { ok: false, code: 'unwritten', error: 'The Get started button setting could not be checked.' };
    const result = await visibilityWrites.run({ owner, since }, () => target.set('getStartedVisible', next));
    return !result.ok && result.code === 'rejected' && result.error === supersededDetail ? { ...result, code: 'superseded' } : result;
  };
  return {
    get: () => !!valueOf(store.view(), schema, 'getStartedVisible'),
    latest: () => latestVisibilityChange(store.view()),
    refresh: () => store.reload(),
    set: async (next, agent, since) => {
      if (!agent) {
        const result = await write(store, probeOwners.get(store), next, since);
        if (!result.ok && since !== undefined) await store.reload().catch(() => {});
        return result;
      }
      const opts = settingsOptions(support, version);
      const attributed = new SettingsStore({ ...opts, watch: false, who: { kind: 'agent', name: agent } });
      try { await attributed.ready; return await write(attributed, opts.beforeWrite, next, since); }
      finally { await attributed.close(); await store.reload(); }
    },
  };
}

export async function recordCredentialMigration(support, version) {
  const store = new SettingsStore({ ...settingsOptions(support, version), watch: false, who: { kind: 'app-update', version } });
  try {
    await store.ready;
    const result = await store.recordSecret('remote_token', 'missing', 'connected');
    if (!result.ok) throw new Error('The credential migration history could not be saved. Original settings were preserved.');
  } finally { await store.close(); }
}
