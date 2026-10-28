'use strict';
// Pure formatting and derivation tests for the Processing setup panel (no Electron, no bridge).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
let model;
test.before(async () => {
  const { build } = await import('../../web/node_modules/esbuild/lib/main.js');
  await fs.mkdir(path.join(root, '.build'), { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, '.build/mw-setup-model-'));
  const out = path.join(dir, 'model.cjs');
  await build({ entryPoints: [path.join(root, 'web/src/mediawell-setup-model.ts')], outfile: out, bundle: true, platform: 'node', format: 'cjs' });
  model = require(out);
  await fs.rm(dir, { recursive: true, force: true });
});
const plan = extra => ({ plan: 'a'.repeat(32), review: 'b'.repeat(64), canBegin: true, nothingToPrepare: false, alreadyActive: false, acknowledge: ['x', 'y'], reasons: [], ...extra });

test('bytes: decimal units, exact figures grouped, unknown never zero', () => {
  assert.equal(model.formatBytes(0), '0 bytes');
  assert.equal(model.formatBytes(412_345_678), '412.3 MB');
  assert.equal(model.formatBytes(2_510_000_000), '2.51 GB');
  assert.equal(model.exactBytes(86_123_456), '86,123,456 bytes');
  assert.deepEqual(model.totalText({ exact: 1_000_000, knownLowerBound: 1_000_000 }), { text: '1.0 MB', exact: true });
  assert.deepEqual(model.totalText({ exact: null, knownLowerBound: 700_000_000 }), { text: 'Unknown (at least 700.0 MB is known)', exact: false });
  assert.deepEqual(model.totalText({ exact: null, knownLowerBound: 0 }), { text: 'Unknown', exact: false });
  assert.equal(model.approximate(null), 'Size not recorded');
  assert.match(model.approximate(1_530_000_000), /catalogue estimate/);
});
test('begin needs every backend acknowledgement code, a beginnable plan and no running job', () => {
  assert.equal(model.canBegin(plan(), ['x'], false), false);
  assert.equal(model.canBegin(plan(), ['x', 'y'], false), true);
  assert.equal(model.canBegin(plan(), ['x', 'y'], true), false);
  assert.equal(model.canBegin(plan({ canBegin: false }), ['x', 'y'], false), false);
  assert.equal(model.canBegin(null, [], false), false);
});
test('plan kinds and issue grouping', () => {
  assert.equal(model.planKind(plan()), 'start');
  assert.equal(model.planKind(plan({ canBegin: false })), 'blocked');
  assert.equal(model.planKind(plan({ nothingToPrepare: true, canBegin: false })), 'nothing');
  assert.equal(model.planKind(plan({ alreadyActive: true, canBegin: false })), 'covered');
  const grouped = model.issues(plan({ reasons: [{ code: 'memory-unqualified', severity: 'uncertainty', detail: 'd', role: 'embedding' }, { code: 'memory-unqualified', severity: 'uncertainty', detail: 'd', role: 'transcription' }, { code: 'disk-insufficient', severity: 'blocking', detail: 'd' }] }), 'uncertainty');
  assert.deepEqual(grouped.map(i => [i.code, i.roles]), [['memory-unqualified', ['embedding', 'transcription']]]);
});
test('copy: every known code has plain text; unknown codes fall back to backend detail', () => {
  for (const code of ['memory-unqualified', 'model-manifest-unknown', 'installed-size-unknown', 'peak-size-unknown', 'disk-free-unknown', 'bundled-manifest-unknown']) assert.notEqual(model.ackCopy(code, 'fallback').body, 'fallback');
  for (const code of ['unsupported-client', 'disk-insufficient', 'destination-not-writable', 'inventory-stale', 'role-contract-missing', 'backend-unavailable', 'bundled-artifact-unavailable', 'remote-unverified']) assert.notEqual(model.blockCopy(code, 'fallback').body, 'fallback');
  assert.equal(model.ackCopy('new-code', 'Backend detail').body, 'Backend detail');
  assert.doesNotMatch(JSON.stringify([model.ackCopy('memory-unqualified', ''), model.blockCopy('disk-insufficient', '')]), /\bGB\b|threshold/i, 'no invented memory or space thresholds');
});
test('jobs: unfinished ones and the running one are shown; cancelled and replaced are history', () => {
  const job = state => ({ job: state, state });
  const setup = { active: { kind: 'staged', groups: ['base'], identity: null, environment: 'h' }, jobs: ['downloading', 'cancelled', 'retired', 'verified', 'active', 'failed'].map(job) };
  assert.deepEqual(model.visibleJobs(setup).map(j => j.state), ['downloading', 'verified', 'active', 'failed']);
  assert.deepEqual(model.visibleJobs({ ...setup, active: { kind: 'bundled-base', groups: ['base'], identity: null } }).map(j => j.state), ['downloading', 'verified', 'failed']);
  assert.deepEqual(model.visibleJobs(null), []);
});
test('activation outcomes are each distinct and none claims processing is ready', () => {
  const texts = ['activated', 'activated-unrecorded', 'recovered', 'failed'].map(outcome => model.activationText({ outcome }));
  assert.equal(new Set(texts.map(t => t.title)).size, 4);
  assert.deepEqual(texts.map(t => t.ok), [true, true, false, false]);
  assert.doesNotMatch(JSON.stringify(texts), /processing is ready|ready to process/i);
});
