import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readPrivateJSON } from './mediawell-settings.mjs';
import { normaliseWorkerAddress } from '../shared/mediawell-shell.mjs';
import { libraryData } from './mediawell-support.cjs';

export function privateSlots(slots, changed = () => {}, endpoint = () => '', changeProblem = () => null) {
  return {
    // Even the optional last-four projection is intentionally omitted.
    list: async () => (await slots.list()).map(({ id, label, status }) => ({ id, label, status })),
    set: async (id, value) => { const problem = changeProblem(); if (problem) return { ok: false, error: problem };
      if (!['remote_token', 'ollama_token'].includes(id) || typeof value !== 'string' || !value || value.length > 4096 || /[\r\n\0]/.test(value)) return { ok: false, error: 'Enter a valid worker credential.' };
      const target = endpoint(id);
      const binding = typeof target === 'string' ? { url: normaliseWorkerAddress(target) } : { ...target, url: normaliseWorkerAddress(target?.url || '') };
      if (id === 'ollama_token' && !binding.model) return { ok: false, error: 'Enter the Ollama server and model before saving its credential.' };
      if (!binding.url) return { ok: false, error: 'Enter the worker address in Inference before saving its credential.' };
      const result = await slots.set(id, JSON.stringify({ ...binding, token: value })); if (result.ok) await changed(); return result; },
    remove: async id => { const problem = changeProblem(); if (problem) return { ok: false, error: problem }; const result = await slots.remove(id); if (result.ok) await changed(); return result; },
  };
}
export async function migrateEngineCredentials(support, slots, beforePurge, freshSlots) {
  const filename = path.join(libraryData(support), 'private-desktop-config.json');
  const old = await readPrivateJSON(filename);
  if (!old || !Object.hasOwn(old, 'remote_token')) return false;
  if (old.remote_token) {
    if (typeof old.remote_token !== 'string' || old.remote_token.length > 4096 || /[\r\n\0]/.test(old.remote_token)) throw new Error('The saved worker credential could not be migrated.');
    const failure = 'The encrypted worker credential could not be verified. Original settings were preserved.';
    if (typeof freshSlots !== 'function' || typeof beforePurge !== 'function') throw new Error(failure);
    const intended = { url: normaliseWorkerAddress(old.remote_url || ''), token: old.remote_token };
    const matches = saved => {
      try { const value = JSON.parse(saved); return normaliseWorkerAddress(value?.url) === intended.url && value?.token === intended.token; }
      catch { return false; }
    };
    // Read from a new instance, including on restart. A populated slot may belong
    // to another endpoint/token, and the writer's plaintext cache proves nothing.
    const reader = freshSlots();
    const status = (await reader.list()).find(slot => slot.id === 'remote_token')?.status;
    if (status === 'connected') {
      if (!matches(await reader.get('remote_token'))) throw new Error(failure);
    } else if (status === 'missing') {
      const result = await slots.set('remote_token', JSON.stringify(intended));
      if (!result.ok) throw new Error('Secure storage is unavailable. The original worker settings have been preserved.');
    } else throw new Error(failure);
    if (!matches(await freshSlots().get('remote_token'))) throw new Error(failure);
    await beforePurge();
  }
  const clean = Object.fromEntries(['inference_mode', 'remote_url', 'remote_consent'].filter(k => Object.hasOwn(old, k)).map(k => [k, old[k]]));
  const temporary = path.join(path.dirname(filename), `.credential-migration-${randomBytes(12).toString('hex')}.tmp`);
  try {
    await fs.writeFile(temporary, JSON.stringify(clean), { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, filename);
  } finally { await fs.rm(temporary, { force: true }); }
  return !!old.remote_token;
}
