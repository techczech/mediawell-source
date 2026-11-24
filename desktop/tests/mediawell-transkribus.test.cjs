'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');

const credentials = { email: 'reader@example.invalid', password: 'fixture "password" +', modelIds: ['579509'], planConfirmed: true };

test('Settings checks sign-in and model without media; the authenticated broker rotates Keychain refresh material', async t => {
  const { createTranskribus } = await import('../mediawell-transkribus.mjs');
  const { startSettingsBroker } = await import('../mediawell-settings-broker.mjs');
  let item = null, revision = 'fixture-vault-1', calls = [];
  const keychain = {
    async get() { return item; },
    async set(_slot, value) { item = value; return true; },
    async remove() { item = null; },
    async has() { return item !== null; },
  };
  const service = createTranskribus({
    keychain, allowedVault: async vault => vault === 'open' ? revision : null, enabled: true,
    http: async (url, { method, headers, body }) => {
      calls.push(method);
      if (method === 'GET') {
        assert.equal(url, 'https://transkribus.eu/TrpServer/rest/models/text/579509');
        assert.equal(headers.Authorization, 'Bearer synthetic-access-one');
        assert.equal(body, undefined);
        return { status: 200, data: { name: 'Text Titan II', htrId: 579509 } };
      }
      assert.equal(url, 'https://account.readcoop.eu/auth/realms/readcoop/protocol/openid-connect/token');
      assert.equal(headers['Content-Type'], 'application/x-www-form-urlencoded');
      const form = Object.fromEntries(new URLSearchParams(body));
      if (form.grant_type === 'password') {
        assert.deepEqual(form, { client_id: 'processing-api-client', grant_type: 'password',
          username: credentials.email, password: credentials.password });
        return { status: 200, data: { access_token: 'synthetic-access-one', refresh_token: 'synthetic-refresh-one', expires_in: 300 } };
      }
      assert.deepEqual(form, { client_id: 'processing-api-client', grant_type: 'refresh_token', refresh_token: 'synthetic-refresh-one' });
      return { status: 200, data: { access_token: 'synthetic-access-two', refresh_token: 'synthetic-refresh-two', expires_in: 300 } };
    },
  });
  const broker = await startSettingsBroker({}, {});
  t.after(() => broker.close());
  broker.serveTranskribus(service.broker);
  const request = (payload, auth = broker.token) => fetch(broker.origin + '/transkribus', {
    method: 'POST', headers: { Authorization: 'Bearer ' + auth }, body: JSON.stringify(payload),
  });
  await assert.rejects(service.settings('check', { ...credentials, planConfirmed: false }), /Scholar plan/);
  assert.equal(calls.length, 0);
  const checked = await service.settings('check', credentials);
  assert.equal(item, null);
  const { connection } = await service.settings('save', checked.id);
  assert.deepEqual(connection.models, [{ id: '579509', name: 'Text Titan II' }]);
  const saved = () => JSON.parse(Buffer.from(item, 'base64url').toString('utf8'));
  assert.deepEqual(saved(), { ...connection, refresh: 'synthetic-refresh-one' });
  assert.equal((await request({ action: 'catalogue' }, 'other')).status, 403);
  assert.deepEqual(await (await request({ action: 'catalogue' })).json(),
    { connection: { id: connection.id, models: connection.models } });

  const ask = { action: 'access', id: connection.id, vaultId: 'open' };
  assert.deepEqual(await (await request({ ...ask, vaultId: 'locked' })).json(), {});
  assert.deepEqual(await (await request(ask)).json(), { access: 'synthetic-access-one' });
  const stale = { ...ask, rejected: createHash('sha256').update('synthetic-access-one').digest('hex') };
  const pair = await Promise.all([request(stale), request(stale)]);
  for (const reply of pair) assert.deepEqual(await reply.json(), { access: 'synthetic-access-two' });
  assert.deepEqual(calls, ['POST', 'GET', 'POST']);
  assert.deepEqual(saved(), { ...connection, refresh: 'synthetic-refresh-two' });
  revision = null;
  assert.deepEqual(await (await request(ask)).json(), {});
  await service.settings('disconnect');
  assert.equal(item, null);
});

test('live opt-in and model lookup are fail-closed', async () => {
  const { createTranskribus } = await import('../mediawell-transkribus.mjs');
  let calls = 0;
  const keychain = { async get() { return null; }, async set() { assert.fail('Unexpected Keychain write'); } };
  const options = { keychain, allowedVault: async () => null, http: async () => {
    calls++;
    return calls === 1
      ? { status: 200, data: { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 300 } }
      : { status: 404 };
  } };
  const disabled = createTranskribus(options);
  assert.deepEqual(await disabled.settings('list'), { enabled: false, connection: null });
  await assert.rejects(disabled.settings('check', credentials), /access is off/);
  assert.deepEqual(await disabled.broker({ action: 'catalogue' }), { connection: null });
  assert.equal(calls, 0);
  const enabled = createTranskribus({ ...options, enabled: true });
  await assert.rejects(enabled.settings('check', { ...credentials, modelIds: ['579509/page'] }), /model IDs/);
  assert.equal(calls, 0);
  await assert.rejects(enabled.settings('check', credentials), /could not find/);
  assert.equal(calls, 2);
});
