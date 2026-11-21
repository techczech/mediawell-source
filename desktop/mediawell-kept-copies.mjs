// Main owns the source grant, destination and registration. The renderer only sees progress.
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowseRefused, checkedBrowseRoot, engineJson } from './mediawell-browse.mjs';

export const keptPath = (support, id) => path.join(support, 'kept-copies', id, 'files');
const identity = ({ id, device, inode }) => ({ id, device, inode });

export function keptCopies(runtime, support, register) {
  let job = null;
  const call = async (operation, value) => engineJson(await runtime.browseControl('kept-copy', { operation, ...value }));
  const store = async () => {
    const { path, device, inode } = await checkedBrowseRoot(support);
    return { path, device, inode };
  };

  const busy = () => job?.view.state === 'copying';
  async function start(source, destination) {
    if (busy()) throw new BrowseRefused('A copy is already in progress.');
    const id = randomBytes(16).toString('hex');
    const root = await store();
    const token = runtime.token;
    const active = { id, view: { state: 'copying', files: 0, total: 0, bytes: 0, needed: 0 } };
    job = active;
    const { kept, target, owner } = destination;
    try {
      await call(kept ? 'update' : 'start', { source, support: root, id, ...(kept ? { kept: identity(kept) } : {}) });
    } catch (error) {
      active.view = { state: 'failed', detail: 'MultiWell could not start the copy.' };
      throw error;
    }
    void (async () => {
      let published = null;
      try {
        while (runtime.token === token) {
          const reply = await call('status', { id });
          if (reply.state === 'failed') { active.view = { state: 'failed', detail: reply.detail }; return; }
          if (reply.state === 'complete') {
            published = reply.copy;
            const vault = kept ? target : await register({ id, copy: published, target, owner, token, name: owner.name, root });
            active.view = { state: 'complete', vaultId: vault };
            return;
          }
          active.view = { state: 'copying', files: reply.files ?? 0, total: reply.total ?? 0, bytes: reply.bytes ?? 0, needed: reply.needed ?? 0 };
          await delay(250);
        }
        throw new BrowseRefused('The copy stopped when MultiWell restarted its engine.');
      } catch (error) {
        if (published && runtime.token === token && typeof published.inode === 'string' && typeof published.device === 'string') {
          await call('discard', { id, support: root, identity: { device: published.device, inode: published.inode } }).catch(() => {});
        }
        active.view = { state: 'failed', detail: error instanceof BrowseRefused ? error.message : 'MultiWell could not keep this copy. Try again.' };
      }
    })();
    return { id };
  }

  return {
    busy,
    plan: async source => call('plan', { source, support: await store() }),
    start: (source, target, owner) => start(source, { target, owner }),
    updatePlan: async (source, kept) => call('update-plan', { source, kept: identity(kept), support: await store() }),
    update: (source, target, kept) => start(source, { target, kept }),
    checkRemoval: async kept => call('remove-check', { kept: identity(kept), support: await store() }),
    remove: async kept => call('remove', { kept: identity(kept), support: await store() }),
    async storage(vaults) {
      let bytes = 0;
      const folders = [];
      const root = await store();
      for (const vault of vaults) {
        const kept = vault.folders.filter(folder => folder.placement === 'beside');
        if (!kept.length) continue;
        bytes += (await call('storage', { entries: kept.map(identity), support: root })).bytes;
        folders.push(...kept.map(folder => ({ id: folder.id, name: folder.keptName, vault: vault.name })));
      }
      return { bytes, folders };
    },
    status(id) {
      if (!job || job.id !== id) throw new BrowseRefused('This copy is no longer in progress.');
      return job.view;
    },
    async pause(id) {
      if (!job || job.id !== id || job.view.state !== 'copying') throw new BrowseRefused('This copy is no longer in progress.');
      await call('pause', { id });
    },
  };
}
