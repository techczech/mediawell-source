'use strict';
// The packaged model journey's release assertion: only a complete, cited, fully judged
// result (and its export) passes. Literal result shapes as the engine returns them.
const test = require('node:test');
const assert = require('node:assert/strict');
const { grounded, exported } = require('../mediawell-smoke-models.cjs');

const E1 = 'ev-' + '1'.repeat(64), E2 = 'ev-' + '2'.repeat(64);
const good = () => ({
  id: 'research-1', state: 'complete', message: 'All declared eligible evidence was judged and reconciled.',
  claims: [{ text: 'The lighthouse guides boats.', evidence_ids: [E1], confidence: 'medium', uncertainty: '' }],
  evidence: [{ id: E1 }, { id: E2 }],
  coverage: { eligible_chunks: 2, judged_chunks: 2, omissions: [] },
});
const markdown = ids => ['State: complete', '', 'The lighthouse guides boats. ' + ids.map(id => `[${id}](#${id})`).join(' '), '',
  ...ids.flatMap(id => [`### ${id}`, '', `source_hash: ${'a'.repeat(64)}`, ''])].join('\n');

test('a complete cited fully judged result passes and returns its cited evidence', () => {
  assert.deepEqual(grounded(good()), [E1]);
  assert.deepEqual(grounded(good(), { eligible: 2 }), [E1]);
  exported(markdown([E1]), good(), [E1]);
});

test('refusals and empty results fail the gate', () => {
  for (const state of ['untrusted', 'no-answer', 'unsupported', 'failed', 'partial', 'invalidated']) {
    assert.throws(() => grounded({ ...good(), state }), /Research/);
  }
  // The recorded failure of the earlier package: untrusted, no claims, nothing judged.
  assert.throws(() => grounded({ ...good(), state: 'untrusted', claims: [], coverage: { eligible_chunks: 3, judged_chunks: 0, omissions: [] } }));
  assert.throws(() => grounded({ ...good(), claims: [] }), /has claims/);
});

test('citations and coverage are checked structurally', () => {
  const unknown = good(); unknown.claims[0].evidence_ids = ['ev-unknown'];
  assert.throws(() => grounded(unknown), /only evidence/);
  const uncited = good(); uncited.claims[0].evidence_ids = [];
  assert.throws(() => grounded(uncited), /cites evidence/);
  assert.throws(() => grounded({ ...good(), coverage: { eligible_chunks: 2, judged_chunks: 1, omissions: [] } }), /judged/);
  assert.throws(() => grounded({ ...good(), coverage: { eligible_chunks: 0, judged_chunks: 0, omissions: [] } }), /judged/);
  assert.throws(() => grounded({ ...good(), coverage: { eligible_chunks: 2, judged_chunks: 2, omissions: [{ source_id: 's' }] } }), /omitted/);
  assert.throws(() => grounded(good(), { eligible: 3 }), /whole declared scope/);
});

test('the export must be of the successful result with its cited evidence', () => {
  assert.throws(() => exported(markdown([E1]).replace('State: complete', 'State: untrusted'), good(), [E1]), /successful result/);
  assert.throws(() => exported(markdown([E2]), good(), [E1]), /linked and listed/);
  assert.throws(() => exported(markdown([E1]).replace(/source_hash: a+/, 'source_hash: none'), good(), [E1]), /source hash/);
});
