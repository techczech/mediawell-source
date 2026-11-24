// Keys for the external services (main process only).
//
// A key lives in the macOS Keychain and nowhere else: not in the record, a vault, Settings or a log.
// That is why this does not use the app's secret slots, which keep an encrypted file on disk.
// Nothing here returns a key to the window, and no failure says anything about one.
//
// `security` is given a key on its standard input, never its arguments, where any process could
// read it. What it prints is not kept. Its item trusts `security` alone, so the app asks through it.
//
// Saving asks the engine to try the key with its company: every provider address is in
// rag_worker/task_sources.py and nowhere else, so there is no second place to send a key from.
//
// `modelAccess` is what the engine asks before an item leaves, through the settings broker. It
// reads the vault's Local only now, and hands over a key only for a vault that may send.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { BrowseRefused, engineJson } from './mediawell-browse.mjs';

export const SERVICES = Object.freeze({ openai: 'OpenAI', openrouter: 'OpenRouter', anthropic: 'Anthropic', google: 'Google' });
const SECURITY = '/usr/bin/security';
const ITEM = 'MultiWell API key';
const SECURITY_MS = 10_000;
const ID = /^[0-9a-f]{32}$/;
// Real keys are these characters, and any of them is safe on a `security -i` line.
const KEY = /^[A-Za-z0-9._~+/=:-]{8,1024}$/;
const NOT_SAVED = 'The key could not be saved in the Keychain. Nothing was saved.';
const NOT_REMOVED = 'The key could not be removed from the Keychain.';
const NO_ANSWER = company => `${company} could not be reached, so the key could not be checked. Nothing was saved.`;
const NOT_ACCEPTED = company => `${company} did not accept this key. Check that you copied all of it and that it is an ${company} key, then try again. Nothing was saved.`;

const isService = value => typeof value === 'string' && Object.hasOwn(SERVICES, value);

function security(args, { input = null, spawnProcess = spawn } = {}) {
  return new Promise(resolve => {
    let child, out = '', done = false;
    const finish = value => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { child?.kill('SIGKILL'); finish(null); }, SECURITY_MS);
    timer.unref?.();
    try {
      child = spawnProcess(SECURITY, args, { stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C' } });
    } catch { finish(null); return; }
    child.on('error', () => finish(null));
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('close', code => finish(code === 0 ? out : null));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? undefined);
  });
}

// The Keychain, one item per service. `keychain` names another keychain file, for the tests; the
// app passes nothing and gets the default one.
export function createKeychain({ keychain = null, spawnProcess = spawn } = {}) {
  const on = keychain ? [keychain] : [];
  const account = id => ['-a', id, '-s', ITEM];
  const run = (args, input) => security(args, { input, spawnProcess });
  const place = keychain ? ` "${keychain}"` : '';
  return {
    has: async id => await run(['find-generic-password', ...account(id), ...on]) !== null,
    get: async id => (await run(['find-generic-password', ...account(id), '-w', ...on]))?.replace(/\n$/, '') || null,
    // The line goes in through standard input, and `security -i` says nothing about how it went,
    // so the caller reads the item back.
    set: async (id, key) => await run(['-i'], `add-generic-password -U -a ${id} -s "${ITEM}" -w ${key}${place}\n`) !== null,
    remove: async id => await run(['delete-generic-password', ...account(id), ...on]) !== null,
  };
}

// For hidden tests: nothing is stored and nothing reaches the Keychain.
export const noKeychain = Object.freeze({ has: async () => false, get: async () => null, set: async () => false, remove: async () => false });

export function createModelKeys({ keychain, runtime }) {
  async function check(id, key) {
    if (runtime.state?.status !== 'ready') throw new BrowseRefused('Start MultiWell and prepare its engine before adding a key.');
    try { return (await engineJson(await runtime.browseControl('model-key-check', { provider: id, key }))).answer; }
    catch { return 'unknown'; }
  }
  return {
    // What the shelf shows. Whether there is a key, and never any part of it.
    list: async () => Promise.all(Object.entries(SERVICES).map(async ([id, company]) => ({ id, company, key: await keychain.has(id).catch(() => false) }))),

    // A key that its company does not take is not saved.
    add: async (id, key) => {
      if (!isService(id)) throw new BrowseRefused('Choose one of the services.');
      const company = SERVICES[id];
      if (typeof key !== 'string' || !KEY.test(key)) return { ok: false, error: NOT_ACCEPTED(company) };
      const answer = await check(id, key);
      if (answer !== 'accepted') return { ok: false, error: answer === 'refused' ? NOT_ACCEPTED(company) : NO_ANSWER(company) };
      const saved = await keychain.set(id, key).catch(() => false) && await keychain.get(id).catch(() => null) === key;
      return saved ? { ok: true } : { ok: false, error: NOT_SAVED };
    },

    remove: async id => {
      if (!isService(id)) throw new BrowseRefused('Choose one of the services.');
      await keychain.remove(id).catch(() => false);
      return await keychain.has(id).catch(() => true) ? { ok: false, error: NOT_REMOVED } : { ok: true };
    },

    get: id => keychain.get(id),
    has: id => keychain.has(id),
  };
}

// The broker's answer to the engine. `key` appears only for a vault whose Local only is off now, so
// a vault that is Local only has nothing to send with, whatever else went wrong.
export function modelAccess({ keys, vaults }) {
  const session = randomUUID();
  return async (vaultId, provider) => {
    const validVault = typeof vaultId === 'string' && ID.test(vaultId);
    if (provider === 'read-text-policy') {
      const revision = validVault ? vaults.modelPolicyRevision(vaultId) : null;
      const open = revision !== null && !await vaults.localOnly(vaultId) && vaults.modelPolicyRevision(vaultId) === revision;
      return { localOnly: !open, services: [], ...(open ? { revision: `${session}:${revision}` } : {}) };
    }
    const localOnly = validVault ? await vaults.localOnly(vaultId) : true;
    if (isService(provider)) {
      const key = localOnly ? null : await keys.get(provider);
      // Reading the key takes a moment, in which the setting can be saved and reported as on.
      const still = !localOnly && !await vaults.localOnly(vaultId);
      return { localOnly: !still, services: key || await keys.has(provider) ? [provider] : [], ...(key && still ? { key } : {}) };
    }
    return { localOnly, services: (await keys.list()).filter(row => row.key).map(row => row.id) };
  };
}

// The shelf's verbs. Every call is validated as coming from the trusted main frame. Not in
// BROWSE_ACTIONS, so the headless content broker does not reach them.
export function installModelIpc({ ipcMain, validateMain, keys, shelf }) {
  const verbs = { 'model-shelf': [0, shelf], 'model-addKey': [2, keys.add], 'model-removeKey': [1, keys.remove] };
  return Object.entries(verbs).map(([verb, [count, work]]) => {
    const channel = `mediawell:${verb}`;
    ipcMain.handle(channel, (event, ...args) => {
      validateMain(event);
      if (args.length !== count) throw new TypeError('Invalid model request.');
      return work(...args);
    });
    return channel;
  });
}
