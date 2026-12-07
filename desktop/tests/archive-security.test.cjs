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

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ArchivePreferences, defaultPreferences, validatePreferences } = require('../archive-preferences.cjs');
const { mediaTarget, ArchiveMediaWindows } = require('../archive-media.cjs');

test('preferences survive a fresh store, retain permissions and reject credential-shaped fields', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-preferences-test-'));
  try {
    const first = new ArchivePreferences(root);
    assert.deepEqual(await first.load(), defaultPreferences());
    const snapshot = { prefs: { dark: true, dimensions: 256, includeFrames: false, bindings: { 'desktop-archive': 'Meta+Alt+m' } }, history: [] };
    for (const shortcut of ['Control+Shift+!', 'Meta+ě', 'Control++', 'Alt+🎬']) {
      const special = { prefs: { ...snapshot.prefs, bindings: { copy: shortcut } }, history: [{ key: 'bindings', before: {}, after: { copy: shortcut }, at: '2026-10-22T20:00:00.000Z' }] };
      await first.save(special);
      assert.deepEqual(await new ArchivePreferences(root).load(), special);
      // Removing a binding must still allow its previous value in history.
      await first.save({ ...special, prefs: snapshot.prefs });
    }
    await first.save(snapshot);
    assert.deepEqual(await new ArchivePreferences(root).load(), snapshot);
    assert.equal((await fs.stat(first.filename)).mode & 0o777, 0o600);
    assert.throws(() => validatePreferences({ ...snapshot, remote_token: 'synthetic' }));
    assert.throws(() => validatePreferences({ ...snapshot, prefs: { ...snapshot.prefs, bindings: { arbitrary: 'Meta+x' } } }));
    const original = path.join(root, 'original');
    await fs.writeFile(original, 'original');
    await fs.unlink(first.filename); await fs.symlink(original, first.filename);
    await assert.rejects(first.load());
    await first.save(snapshot);
    assert.equal(await fs.readFile(original, 'utf8'), 'original');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('media windows accept catalogue media only, authenticate independently, and retain no privileged bridge', async () => {
  const origin = 'http://127.0.0.1:12345';
  assert.deepEqual(mediaTarget(`${origin}/api/media/recording-1#t=12.5`, origin), { id: 'recording-1', start: 12.5 });
  for (const url of [`${origin}/api/media/one?path=/etc/passwd`, `${origin}/api/media/one#t=-1`, `${origin}/api/media/one#t=NaN`, 'file:///etc/passwd', 'https://example.org/api/media/one']) assert.equal(mediaTarget(url, origin), null);
  const trustedContents = new Set([1]);
  class FakeWindow {
    constructor(options) { this.options = options; this.webContents = { id: 7, setWindowOpenHandler() {}, on() {} }; }
    once(event, callback) { if (event === 'closed') this.closed = callback; }
    async loadURL(url) { this.url = url; }
    isDestroyed() { return false; }
    destroy() { this.closed(); }
  }
  const windows = new ArchiveMediaWindows({ BrowserWindow: FakeWindow, session: {}, runtime: { origin, state: { status: 'ready' } }, parent: {}, hidden: true, trustedContents });
  const media = await windows.open('recording-1', 12.5);
  assert.equal(media.options.show, false); assert.equal(media.options.webPreferences.preload, undefined);
  assert.equal(security.requestHeaders({ url: `${origin}/api/media/recording-1`, webContentsId: 7 }, origin, 'synthetic', trustedContents).Authorization, 'Bearer synthetic');
  assert.equal(security.requestHeaders({ url: 'https://example.org', webContentsId: 7 }, origin, 'synthetic', trustedContents).Authorization, undefined);
  windows.close(); assert.equal(windows.windows.size, 0); assert.equal(trustedContents.has(7), false);
  await assert.rejects(windows.open('../outside', 0));
});
