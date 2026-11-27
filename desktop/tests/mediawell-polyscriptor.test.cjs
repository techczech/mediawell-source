'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { installPolyscriptorIpc, polyscriptorKey } = require('../archive-polyscriptor.cjs');

test('Settings saves a Polyscriptor key for this connection and origin only', async t => {
  const { startSettingsBroker } = await import('../mediawell-settings-broker.mjs');
  const { BrowseRefused, engineJson } = await import('../mediawell-browse.mjs');
  const broker = await startSettingsBroker({}, {});
  t.after(() => broker.close());
  const saved = new Map();
  const keychain = {
    get: async account => saved.get(account) ?? null,
    set: async (account, key) => { saved.set(account, key); return true; },
    remove: async account => saved.delete(account),
  };
  broker.servePolyscriptorKeys(polyscriptorKey(keychain));

  const origin = 'http://127.0.0.1:8766';
  const secret = randomUUID();
  const requestKey = (id, origin, token = broker.token) => fetch(broker.origin + '/polyscriptor-key', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({ id, origin }),
  });
  const routes = [];
  let connection;
  const runtime = { request: async (route, { body }) => {
    routes.push(route);
    if (route.endsWith('/save')) {
      assert.equal(body.key, undefined);
      assert.equal(body.has_key, true);
      assert.equal(Object.hasOwn(body, 'local'), false, 'new connections carry no location flag');
      const reply = await requestKey(body.id, body.origin);
      assert.ok((await reply.json()).key === secret);
      connection = { ...body, models: [] };
      return Response.json(connection);
    }
    if (route.endsWith('/check')) {
      assert.ok(body.key === secret);
      return Response.json({ models: [] });
    }
    if (route.endsWith('/remove')) return Response.json({ connections: [] });
    return Response.json({ connections: connection ? [connection] : [] });
  } };
  let invoke;
  let changed = 0;
  installPolyscriptorIpc({ ipcMain: { handle: (_channel, callback) => { invoke = callback; } }, runtime, keychain, engineJson, BrowseRefused,
    validate: event => assert.equal(event, 'Settings'), changed: () => { changed++; } });
  const draft = { label: 'Reading desk', origin, key: secret };

  await assert.rejects(invoke('other window', 'list'));
  for (const local of [true, false]) {
    await assert.rejects(invoke('Settings', 'check', { ...draft, local }), BrowseRefused);
    await assert.rejects(invoke('Settings', 'save', { ...draft, local }), BrowseRefused);
  }
  const invalidDrafts = [
    [{ origin: origin + '/page' }, "Enter the server's address as http:// or https://, then the host and the port, with nothing after the port. For example: http://127.0.0.1:8766"],
    [{ origin: 'http://192.0.2.1:8766' }, 'An API key is only sent over https://, unless the address is on this Mac. Change the address to https:// or remove the key.'],
    [{ label: ' ' }, 'Give this connection a name of up to 80 characters.'],
    [{ key: 'bad' }, 'This does not look like a Polyscriptor API key. Paste the key again.'],
  ];
  for (const [changes, message] of invalidDrafts) {
    await assert.rejects(invoke('Settings', 'check', { ...draft, ...changes }), { name: 'BrowseRefused', message });
  }
  const setKey = keychain.set;
  keychain.set = async () => false;
  await assert.rejects(invoke('Settings', 'save', draft), {
    name: 'BrowseRefused', message: 'The key could not be saved in the macOS Keychain, so the connection was not saved. Try again.',
  });
  keychain.set = setKey;
  assert.deepEqual(routes, []);
  assert.equal(saved.size, 0);
  await invoke('Settings', 'check', draft);
  assert.equal(saved.size, 0);
  const row = await invoke('Settings', 'save', draft);
  assert.equal(row.key, undefined);
  assert.equal((await requestKey(row.id, origin, 'invalid')).status, 403);
  assert.deepEqual(await (await requestKey(row.id, 'http://127.0.0.1:9999')).json(), { key: null });

  await invoke('Settings', 'remove', { id: row.id });
  assert.equal(saved.size, 0);
  assert.equal(changed, 2);
});
