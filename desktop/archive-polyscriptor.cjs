'use strict';
const { createHash, randomUUID } = require('node:crypto');

const BASE = '/api/desktop/polyscriptor';
const CONNECTION = /^ps-[a-f0-9]{32}$(?![\s\S])/;
const LOCAL = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})$/;
const REMOTE = /^https?:\/\/(?:[A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9A-Fa-f:]+\])(?::[1-9][0-9]{0,4})?$(?![\s\S])/;
const KEY = /^[A-Za-z0-9._~+/=:-]{8,1024}$(?![\s\S])/;
const BAD_ORIGIN = "Enter the server's address as http:// or https://, then the host and the port, with nothing after the port. For example: http://127.0.0.1:8766";
const KEY_ERROR = 'The key could not be saved in the macOS Keychain, so the connection was not saved. Try again.';
const account = (id, origin) => id + '-' + createHash('sha256').update(origin).digest('hex').slice(0, 32);

function localOrigin(origin) {
  if (typeof origin !== 'string') return false;
  const match = LOCAL.exec(origin);
  return !!match && match[0] === origin && Number(match[1]) <= 65535;
}

function validOrigin(origin) {
  if (typeof origin !== 'string' || origin.length > 64 || !REMOTE.test(origin)) return false;
  try { return Boolean(new URL(origin).hostname); }
  catch { return false; }
}

function polyscriptorKey(keychain) {
  return async ({ id, origin }) => {
    if (typeof id !== 'string' || !CONNECTION.test(id) || !validOrigin(origin)) throw new TypeError(BAD_ORIGIN);
    const key = await keychain.get(account(id, origin));
    return { key: typeof key === 'string' && KEY.test(key) ? key : null };
  };
}

// A new connection is a label, an origin and an optional key. Every server needs permission to send a page,
// loopback included, so there is no setting for where it runs.
function draft(input, BrowseRefused) {
  if (Object.hasOwn(input, 'local')) {
    throw new BrowseRefused('Polyscriptor server connections require permission to send pages, including at a loopback address.');
  }
  if (!validOrigin(input.origin)) throw new BrowseRefused(BAD_ORIGIN);
  if (input.key && !input.origin.startsWith('https://') && !localOrigin(input.origin)) {
    throw new BrowseRefused('An API key is only sent over https://, unless the address is on this Mac. Change the address to https:// or remove the key.');
  }
  if (Object.keys(input).some(key => !['label', 'origin', 'key'].includes(key)) ||
      typeof input.label !== 'string' || !input.label.trim() || input.label.length > 80) {
    throw new BrowseRefused('Give this connection a name of up to 80 characters.');
  }
  const { label, origin, key } = input;
  if (key !== undefined && (typeof key !== 'string' || !KEY.test(key))) {
    throw new BrowseRefused('This does not look like a Polyscriptor API key. Paste the key again.');
  }
  return { descriptor: { label, origin }, key };
}

function installPolyscriptorIpc({ ipcMain, validate, runtime, keychain, changed, engineJson, BrowseRefused }) {
  const channel = 'mediawell:settings-polyscriptor';
  const request = async (action, body) => engineJson(await runtime.request(action ? BASE + '/' + action : BASE,
    action ? { method: 'POST', body } : {}));

  ipcMain.handle(channel, async (event, action, input, ...extra) => {
    validate(event);
    if (!extra.length && action === 'list' && input === undefined) return request();
    if (extra.length || !input || typeof input !== 'object' || Array.isArray(input)) {
      throw new BrowseRefused('Choose a Polyscriptor connection.');
    }
    if (action === 'check' || action === 'save') {
      const { descriptor, key } = draft(input, BrowseRefused);
      if (action === 'check') return request('check', { ...descriptor, ...(key ? { key } : {}) });
      const id = 'ps-' + randomUUID().replaceAll('-', '');
      const slot = account(id, descriptor.origin);
      if (key) {
        if (!await keychain.set(slot, key).catch(() => false) || await keychain.get(slot).catch(() => null) !== key) {
          await keychain.remove(slot).catch(() => false);
          throw new BrowseRefused(KEY_ERROR);
        }
      }
      let row;
      try { row = await request('save', { ...descriptor, id, has_key: !!key }); }
      catch (error) { if (key) await keychain.remove(slot).catch(() => false); throw error; }
      changed();
      return row;
    }
    if (!['refresh', 'remove'].includes(action) || Object.keys(input).length !== 1 ||
        typeof input.id !== 'string' || !CONNECTION.test(input.id)) {
      throw new BrowseRefused('Choose a saved Polyscriptor connection.');
    }
    const { id } = input;
    if (action === 'refresh') {
      const row = await request('refresh', { id });
      changed();
      return row;
    }
    const { connections } = await request();
    const previous = connections.find(row => row.id === id);
    const value = await request('remove', { id });
    changed();
    if (previous?.has_key && validOrigin(previous.origin)) {
      const slot = account(id, previous.origin);
      await keychain.remove(slot).catch(() => false);
    }
    return value;
  });
  return channel;
}

module.exports = { installPolyscriptorIpc, polyscriptorKey };
