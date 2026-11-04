'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const script = fs.readFileSync(path.join(__dirname, '../archive-bootstrap.js'), 'utf8');
function bootstrap(status) {
  let current = { status, message: status }, interval, prepares = 0, retries = 0;
  const nodes = new Map();
  const document = { getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, { hidden: false, disabled: false, textContent: '', listeners: {}, addEventListener(name, fn) { this.listeners[name] = fn; }, removeAttribute() {} });
    return nodes.get(id);
  } };
  vm.runInNewContext(script, { document, window: { archiveDesktop: {
    version: 'test', runtimeStatus: async () => current,
    prepareRuntime: async () => { prepares++; }, retryRuntime: async () => { retries++; },
  } }, setInterval(fn) { interval = fn; } });
  return { nodes, async refresh(next) { current = { status: next, message: next }; await interval(); },
    counts: () => ({ prepares, retries }) };
}
test('included-engine startup never presents a package download', async () => {
  const page = bootstrap('checking');
  for (const status of ['checking', 'installed', 'starting', 'ready', 'installing', 'error']) {
    await page.refresh(status);
    assert.equal(page.nodes.get('prepare-runtime').hidden, true, status);
    assert.equal(page.nodes.get('prepare-runtime').disabled, true, status);
  }
});
test('missing-runtime download and error retry remain explicit actions', async () => {
  const page = bootstrap('needs-install');
  await page.refresh('needs-install');
  const prepare = page.nodes.get('prepare-runtime');
  assert.equal(prepare.hidden, false);
  assert.equal(prepare.disabled, false);
  assert.match(page.nodes.get('runtime-detail').textContent, /fallback runtime needs an internet connection/);
  await prepare.listeners.click();
  assert.equal(page.counts().prepares, 1);
  await page.refresh('error');
  assert.equal(page.nodes.get('retry-runtime').hidden, false);
  await page.nodes.get('retry-runtime').listeners.click();
  assert.equal(page.counts().retries, 1);
  await page.refresh('starting');
  assert.equal(page.nodes.get('retry-runtime').hidden, true);
  assert.equal(page.nodes.get('progress').hidden, false);
});
test('the first rendered page describes opening the included engine', () => {
  const html = fs.readFileSync(path.join(__dirname, '../archive-bootstrap.html'), 'utf8');
  assert.match(html, /<title>MultiWell \| Opening library<\/title>/);
  assert.match(html, /id="prepare-runtime"[^>]*hidden[^>]*disabled/);
  assert.match(html, /included basic engine/);
});


test('routine opening has visible progress before IPC returns and no Mac setup wording', () => {
  const html = fs.readFileSync(path.join(__dirname, '../archive-bootstrap.html'), 'utf8');
  assert.doesNotMatch(html, /Checking this Mac|Python and the media tools|Choose optional local processing/);
  assert.match(html, /<progress id="progress"[^>]*aria-label="Opening library engine"/);
  assert.doesNotMatch(html.match(/<progress[^>]*>/)[0], /hidden/);
});
