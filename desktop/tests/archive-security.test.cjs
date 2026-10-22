'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const security = require('../archive-security.cjs');

const origin = 'http://127.0.0.1:12458';
const bootstrap = 'file:///app/desktop/archive-bootstrap.html';

test('bearer injection is restricted to the owned exact engine origin, including media', () => {
  const base = { requestHeaders: { authorization: 'untrusted', Other: 'kept' }, webContentsId: 2 };
  assert.deepEqual(security.requestHeaders({ ...base, url: `${origin}/api/media/source_1` }, origin, 'launch-token', 2), { Other: 'kept', Authorization: 'Bearer launch-token', Origin: origin });
  for (const url of ['https://example.org', 'http://127.0.0.1:12459/', 'http://localhost:12458/', 'http://127.0.0.1:12458.evil.test/', 'http://user@127.0.0.1:12458/']) {
    assert.equal(security.requestHeaders({ ...base, url }, origin, 'launch-token', 2).Authorization, undefined);
  }
  assert.equal(security.requestHeaders({ ...base, url: origin, webContentsId: 3 }, origin, 'launch-token', 2).Authorization, undefined);
});

test('privileged IPC accepts only the current main-frame app document', () => {
  const mainFrame = { url: `${origin}/` };
  const contents = { mainFrame };
  assert.doesNotThrow(() => security.validateSender({ sender: contents, senderFrame: mainFrame }, contents, bootstrap, origin));
  for (const url of [`${origin}/api/media/source`, 'file:///etc/passwd', `${origin}/?untrusted=1`, 'https://example.org/']) {
    mainFrame.url = url;
    assert.throws(() => security.validateSender({ sender: contents, senderFrame: mainFrame }, contents, bootstrap, origin));
  }
  mainFrame.url = bootstrap;
  assert.doesNotThrow(() => security.validateSender({ sender: contents, senderFrame: mainFrame }, contents, bootstrap, origin));
  assert.throws(() => security.validateSender({ sender: contents, senderFrame: { url: bootstrap } }, contents, bootstrap, origin));
  assert.throws(() => security.validateSender({ sender: {}, senderFrame: mainFrame }, contents, bootstrap, origin));
});

test('navigation permits the app and catalogue media while rejecting external and arbitrary local pages', () => {
  assert.ok(security.allowNavigation(`${origin}/`, bootstrap, origin));
  assert.ok(security.allowNavigation(`${origin}/api/media/id-1`, bootstrap, origin));
  for (const url of [`${origin}/api/desktop/export`, `${origin}/api/media/../../etc/passwd`, 'javascript:alert(1)', 'file:///etc/passwd', 'https://huggingface.co/']) assert.equal(security.allowNavigation(url, bootstrap, origin), false);
  for (const kind of ['files', 'folder', 'archive']) assert.equal(security.chooseKind(kind), kind);
  for (const kind of [null, {}, 'shell', '../']) assert.throws(() => security.chooseKind(kind));
});

test('external licence destinations are exact pinned official catalogue pages', () => {
  assert.ok(security.modelLicenceURL('https://huggingface.co/google/embeddinggemma-2'));
  for (const url of ['http://huggingface.co/google/embeddinggemma-2', 'https://huggingface.co/other/model', 'https://huggingface.co/google/embeddinggemma-2?redirect=evil', 'file:///etc/passwd', 'https://huggingface.co.evil.test/google/embeddinggemma-2']) assert.equal(security.modelLicenceURL(url), false);
});
