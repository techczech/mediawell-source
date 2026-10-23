import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readPrivateJSON } from './mediawell-settings.mjs';

export function privateSlots(slots, changed = () => {}, endpoint = () => '', changeProblem = () => null) {
  return {
    // Even the optional last-four projection is intentionally omitted.
    list: async () => (await slots.list()).map(({ id, label, status }) => ({ id, label, status })),
    set: async (id, value) => { const problem = changeProblem(); if (problem) return { ok: false, error: problem };
      if (id !== 'remote_token' || typeof value !== 'string' || !value || value.length > 4096 || /[\r\n\0]/.test(value)) return { ok: false, error: 'Enter a valid worker credential.' };
      const url = endpoint().replace(/\/$/, '');
      if (!url) return { ok: false, error: 'Enter the worker address in Inference before saving its credential.' };
      const result = await slots.set(id, JSON.stringify({ url, token: value })); if (result.ok) await changed(); return result; },
    remove: async id => { const problem = changeProblem(); if (problem) return { ok: false, error: problem }; const result = await slots.remove(id); if (result.ok) await changed(); return result; },
  };
}
export async function migrateEngineCredentials(support, slots, beforePurge = async () => {}) {
  const filename = path.join(support, 'data/private-desktop-config.json');
  const old = await readPrivateJSON(filename);
  if (!old || !Object.hasOwn(old, 'remote_token')) return false;
  if (old.remote_token) {
    if (typeof old.remote_token !== 'string' || old.remote_token.length > 4096 || /[\r\n\0]/.test(old.remote_token)) throw new Error('The saved worker credential could not be migrated.');
    // A previous interrupted migration may already have saved the same slot.
    const saved = await slots.get('remote_token');
    if (!saved) {
      const result = await slots.set('remote_token', JSON.stringify({ url: (old.remote_url || '').replace(/\/$/, ''), token: old.remote_token }));
      if (!result.ok) throw new Error('Secure storage is unavailable. The original worker settings have been preserved.');
    }
    // Never purge the only copy after an unsuccessful encrypted write.
    if (!await slots.get('remote_token')) throw new Error('The encrypted worker credential could not be verified.');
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
