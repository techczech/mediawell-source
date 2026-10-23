// Production native handler, real Settings transactions and synthetic cipher only.
'use strict';
const assert = require('node:assert/strict');
module.exports = async ({ shared, runtime, settings, cipher, support, passed }) => {
  const { SettingsStore } = await import('@app-patterns/settings/node');
  const { settingsOptions } = await import('../mediawell-settings.mjs');
  const { values } = await import('../../shared/mediawell-shell.mjs');
  const writer = new SettingsStore({ ...settingsOptions(support, 'test'), watch: false, who: { kind: 'agent', name: 'concurrent-settings-test' } });
  await writer.ready;
  const initialDark = values(shared.store.view()).dark;
  const originalRequest = runtime.request, originalSet = shared.store.set, originalSlotSet = shared.slots.set;
  let rewrites = 0;
  shared.slots.set = (...args) => { rewrites++; return originalSlotSet.apply(shared.slots, args); };
  const probe = () => settings.webContents.executeJavaScript('window.mediawellConnection.test()');
  const reply = digest => ({ ok: true, json: async () => ({ ok: true, detail: 'Generation: Ollama synthetic:latest (text only)', roles: { generation: { ok: true, provider: 'ollama', digest, model: 'synthetic:latest' } } }) });
  const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
  const setup = async (digest = '') => {
    await shared.store.resetSection('inference');
    for (const [key, value] of Object.entries({ generation_route: 'ollama', ollama_url: 'http://127.0.0.1:11434', ollama_model: 'synthetic:latest', ollama_digest: digest })) assert.equal((await shared.store.set(key, value)).ok, true, key);
    assert.equal((await shared.slots.set('ollama_token', JSON.stringify({ url: 'http://127.0.0.1:11434', model: 'synthetic:latest', digest, token: 'synthetic-race-token' }))).ok, true);
    rewrites = 0;
  };
  const envelope = () => shared.slots.get('ollama_token');
  const failures = [];
  const check = async (name, run) => { try { await run(); passed.push(name); } catch (e) { failures.push(name + ': ' + e.message); } finally { shared.store.set = originalSet; runtime.request = originalRequest; } };
  const stale = result => { assert.equal(result.ok, false, 'Stale probe returned success'); assert.equal(result.detail, 'Inference settings changed while testing. Test the current settings again.'); };
  try {
    for (const [key, value] of Object.entries({ ollama_model: 'other:latest', ollama_url: 'http://127.0.0.1:11435', generation_consent: true, generation_route: 'local', ollama_digest: 'b'.repeat(64) })) {
      await check('probe refuses concurrent ' + key + ' change during network await', async () => {
        const initialDigest = key === 'generation_consent' ? 'a'.repeat(64) : '';
        await setup(initialDigest); const saved = await envelope();
        const entered = deferred(), release = deferred();
        runtime.request = async () => { entered.resolve(); await release.promise; return reply('a'.repeat(64)); };
        const pending = probe(); await entered.promise;
        try { assert.equal((await writer.set(key, value)).ok, true); await shared.store.reload(); } finally { release.resolve(); }
        const result = await pending;
        assert.equal((await envelope()), saved, 'Stale probe rewrote credential'); assert.equal(rewrites, 0);
        await writer.reload(); assert.equal(values(writer.view()).ollama_digest, key === 'ollama_digest' ? value : initialDigest);
        stale(result);
      });
    }
    await check('probe refuses a concurrent digest that makes its pin a no-op', async () => {
      const priorDigest = 'a'.repeat(64), returnedDigest = 'b'.repeat(64);
      await setup(priorDigest); const saved = await envelope();
      assert.equal(values(shared.store.view()).generation_consent, false);
      const entered = deferred(), release = deferred();
      let pinResult;
      shared.store.set = async function(key, value) {
        const result = await originalSet.call(this, key, value);
        if (key === 'ollama_digest') pinResult = result;
        return result;
      };
      runtime.request = async () => { entered.resolve(); await release.promise; return reply(returnedDigest); };
      const pending = probe(); await entered.promise;
      let concurrentHistory;
      try {
        const changed = await writer.set('ollama_digest', returnedDigest);
        assert.equal(changed.ok, true); assert.equal(changed.entries.length, 1);
        assert.equal(changed.entries[0].from, priorDigest);
        assert.equal(changed.entries[0].to, returnedDigest);
        assert.equal(changed.entries[0].who.name, 'concurrent-settings-test');
        concurrentHistory = structuredClone(writer.view().changes);
      } finally { release.resolve(); }
      const result = await pending;
      assert.equal(pinResult.ok, true); assert.deepEqual(pinResult.entries, []);
      assert.equal(values(pinResult.state).ollama_digest, returnedDigest);
      await writer.reload();
      assert.equal(values(writer.view()).ollama_digest, returnedDigest);
      assert.deepEqual(writer.view().changes, concurrentHistory, 'Failed probe changed concurrent writer history');
      stale(result);
      assert.equal(rewrites, 0, 'Stale no-op probe rewrote credential association');
      assert.equal(await envelope(), saved, 'Stale no-op probe replaced original credential envelope');
    });
    await check('pin transaction rejects a second real writer after old comparison', async () => {
      await setup(); const saved = await envelope();
      runtime.request = async () => reply('a'.repeat(64));
      shared.store.set = async function(key, value) {
        if (key === 'ollama_digest') assert.equal((await writer.set('ollama_model', 'other:latest')).ok, true);
        return originalSet.call(this, key, value);
      };
      const result = await probe(); await writer.reload();
      assert.equal(values(writer.view()).ollama_model, 'other:latest');
      assert.equal(values(writer.view()).ollama_digest, '', 'Wrong model digest persisted');
      assert.equal(await envelope(), saved); assert.equal(rewrites, 0); stale(result);
    });
    await check('same-digest no-op still rejects a changed model under real store read', async () => {
      await setup('a'.repeat(64)); const saved = await envelope();
      runtime.request = async () => reply('a'.repeat(64));
      shared.store.set = async function(key, value) { if (key === 'ollama_digest') await writer.set('ollama_model', 'other:latest'); return originalSet.call(this, key, value); };
      stale(await probe()); assert.equal(await envelope(), saved); assert.equal(rewrites, 0);
    });
    await check('unrelated concurrent preference survives pin with shared history attribution', async () => {
      await setup(); const before = values(shared.store.view()).dark;
      runtime.request = async () => reply('a'.repeat(64));
      shared.store.set = async function(key, value) { if (key === 'ollama_digest') assert.equal((await writer.set('dark', !before)).ok, true); return originalSet.call(this, key, value); };
      assert.equal((await probe()).ok, true); await writer.reload();
      assert.equal(values(writer.view()).dark, !before); assert.equal(values(writer.view()).ollama_digest, 'a'.repeat(64));
      assert(writer.view().changes.some(c => c.key === 'dark' && c.who.name === 'concurrent-settings-test'));
      assert(writer.view().changes.some(c => c.key === 'ollama_digest' && c.who.kind === 'you'));
      assert.equal(rewrites, 1);
      const response = await fetch(shared.broker.origin + '/settings', { headers: { Authorization: 'Bearer ' + shared.broker.token } });
      assert.equal((await response.json()).ollama_token, 'synthetic-race-token');
    });
    await check('unchanged unauthenticated probes pin and repeat without a credential rewrite', async () => {
      await setup(); assert.equal((await shared.slots.remove('ollama_token')).ok, true); rewrites = 0;
      runtime.request = async () => reply('a'.repeat(64));
      assert.equal((await probe()).ok, true);
      const pinnedHistory = structuredClone(shared.store.view().changes);
      assert.equal((await probe()).ok, true);
      await writer.reload(); assert.equal(values(writer.view()).ollama_digest, 'a'.repeat(64)); assert.equal(rewrites, 0);
      assert.deepEqual(writer.view().changes, pinnedHistory, 'Repeated no-op probe added history');
    });
    await check('consented unchanged no-op probes preserve history and credential association', async () => {
      await setup('a'.repeat(64));
      assert.equal((await shared.store.set('generation_consent', true)).ok, true);
      const history = structuredClone(shared.store.view().changes), saved = await envelope();
      runtime.request = async () => reply('a'.repeat(64));
      assert.equal((await probe()).ok, true); assert.equal((await probe()).ok, true);
      await writer.reload(); assert.deepEqual(writer.view().changes, history);
      assert.equal(values(writer.view()).generation_consent, true);
      assert.equal(values(writer.view()).ollama_digest, 'a'.repeat(64));
      assert.equal(rewrites, 0); assert.equal(await envelope(), saved);
    });
    await check('canonical equivalent concurrent endpoint permits a guarded digest pin', async () => {
      await setup(); const entered = deferred(), release = deferred();
      runtime.request = async () => { entered.resolve(); await release.promise; return reply('a'.repeat(64)); };
      const pending = probe(); await entered.promise;
      try { assert.equal((await writer.set('ollama_url', 'http://127.0.0.1:11434/')).ok, true); } finally { release.resolve(); }
      assert.equal((await pending).ok, true); await writer.reload();
      assert.equal(values(writer.view()).ollama_url, 'http://127.0.0.1:11434');
      assert.equal(values(writer.view()).ollama_digest, 'a'.repeat(64)); assert.equal(rewrites, 1);
      assert(writer.view().changes.some(c => c.key === 'ollama_url' && c.to.endsWith('/') && c.who.name === 'concurrent-settings-test'));
      assert(writer.view().changes.some(c => c.key === 'ollama_digest' && c.to === 'a'.repeat(64) && c.who.kind === 'you'));
    });
    await check('two simultaneous probes cannot overwrite each other or leak guard context', async () => {
      await setup(); const entered = [deferred(), deferred()], release = [deferred(), deferred()]; let n = 0;
      runtime.request = async () => { const i = n++; entered[i].resolve(); await release[i].promise; return reply((i ? 'b' : 'a').repeat(64)); };
      const first = probe(); await entered[0].promise; const second = probe(); await entered[1].promise;
      release[0].resolve(); assert.equal((await first).ok, true); release[1].resolve(); stale(await second);
      await writer.reload(); assert.equal(values(writer.view()).ollama_digest, 'a'.repeat(64)); assert.equal(rewrites, 1);
      assert.equal((await shared.store.set('dark', false)).ok, true);
    });
    await check('failed credential reassociation withholds broker token until re-entry', async () => {
      await setup(); runtime.request = async () => reply('a'.repeat(64));
      const encrypt = cipher.encryptString;
      cipher.encryptString = () => { throw new Error('Synthetic encryption failure'); };
      let result; try { result = await probe(); } finally { cipher.encryptString = encrypt; }
      assert.equal(result.ok, false); assert.match(result.detail, /credential could not be associated/);
      const brokerRead = async () => (await (await fetch(shared.broker.origin + '/settings', { headers: { Authorization: 'Bearer ' + shared.broker.token } })).json()).ollama_token;
      assert.equal(await brokerRead(), '');
      await shared.slots.set('ollama_token', JSON.stringify({ url: 'http://127.0.0.1:11434', model: 'synthetic:latest', digest: 'a'.repeat(64), token: 'synthetic-reentered' }));
      assert.equal(await brokerRead(), 'synthetic-reentered');
    });
  } finally {
    shared.store.set = originalSet; shared.slots.set = originalSlotSet; runtime.request = originalRequest;
    await writer.close(); await shared.store.resetSection('inference'); await shared.store.set('dark', initialDark);
  }
  assert.deepEqual(failures, []);
};
