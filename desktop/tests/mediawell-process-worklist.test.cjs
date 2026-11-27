'use strict';
// The Process worklist's words and counts come from the pure `workView` (web/src/tasks-api.ts). Transpiled as the
// hook harness does, run on synthetic counts only. No app, media or model.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const ts = require('../../web/node_modules/typescript');
const source = fs.readFileSync(path.join(__dirname, '../../web/src/tasks-api.ts'), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const api = { exports: {} };
new Function('exports', js)(api.exports);
const { workView, causeWords, GENERIC_REASON, receiptCard } = api.exports;

const line = (items, extra = {}) => ({ items, recorded: 0, fields: {}, waiting: 0, ...extra });
const embed = items => ({ items, embedded: 0, changed: 0, waiting: items, places: 0, words: 0 });
const plan = (items, blocked = null) => ({ items, toDo: {}, coverage: { kinds: {}, total: embed(items), removed: 0, compatible: true }, blocked, model: { name: 'EmbeddingGemma 2', status: 'ready', sizeBytes: 1, downloadBytes: 0 }, time: { measured: false, items }, runs: 'this-mac', leaves: false, rebuild: { needed: false, vectors: 0, cost: '' } });
const describe = lastRun => ({ id: 'describe-pictures', name: 'Describe pictures', instruction: 'x', scope: { type: 'kind', kinds: ['image'] }, schedule: 'manual', review: true, created_at: '2026-11-04', version: 1,
  model: { source: 'multiwell', id: 'generation' }, output: { kind: 'description', field: 'description' }, lastRun });
const run = over => ({ runId: 'run-1', taskId: 'describe-pictures', mode: 'run', state: 'finished', reason: null, review: true, total: 65, done: 0, skipped: 0, failed: 0, remaining: 0, sent: null, createdAt: '2026-11-04', finishedAt: '2026-11-04T12:00:00Z', ...over });
const ready = [{ id: 'generation', name: 'Grounded answers', size_bytes: 1, status: 'ready' }, { id: 'transcription', name: 'Speech', size_bytes: 1, status: 'ready' }];
const view = (tasks, cover, searchPlan) => workView({ cover: { kinds: cover, unreadable_records: 0 }, searched: null, tasks, models: ready, offered: [], plan: searchPlan });
const pics = { image: line(65), document: line(5) };

test('a run with 65 failed says 65 could not be done, counts failed=65 and offers the failure list', () => {
  const v = view([describe(run({ failed: 65 }))], pics, plan(70, 'Another job is using the worker.'));
  const task = v.lines[0];
  assert.match(task.last, /65 could not be done/);
  assert.equal(task.counts.failed, 65);
  assert.equal(task.counts.completed, 0);
  const row = v.outcomes.find(entry => entry.id === 'starter:describe');
  assert.equal(row.name, 'Describe pictures');
  assert.equal(row.model, 'Qwen2.5-VL 3B · on this Mac');
  assert.equal(row.scope, '65 pictures');
  assert.equal(row.status, '0 accepted · 65 failed');
  assert.deepEqual(row.actions.map(action => [action.do, action.label, action.runId]), [['failures', 'See 65 failures', 'run-1']]);
  assert.deepEqual(v.attention.map(item => item.kind), ['failed', 'blocked']);
  assert.match(v.attention[0].text, /^Previous run of Describe pictures: 65 pictures failed, 0 results\.$/);
});

test('mixed archive keeps formatted counts and a row per outcome it has material for', () => {
  const running = { ...plan(4461, 'Another task is running.'), blocker: { operation: 'task', taskName: 'Describe pictures', state: 'running' } };
  const v = view([], { image: line(1480), pdf: line(2181), audio: line(5), document: line(795) }, running);
  assert.deepEqual(v.outcomes.map(row => [row.id, row.scope]), [['starter:describe', '1,480 pictures'], ['starter:scans', '1,480 pictures · 2,181 PDFs'], ['searchable', '4,461 items'], ['starter:transcribe', '5 recordings']]);
  assert.equal(v.outcomes[2].actions[0].do, 'blocker');
  assert.equal(v.next.says, 'Read the words on pictures and scanned pages.');
});

test('proposals waiting and remaining work are counted; Review is the direct action', () => {
  const cover = { image: line(65, { waiting: 12, waitingBy: { 'describe-pictures': 12 } }), document: line(5) };
  const v = view([describe(run({ state: 'stopped', done: 12, remaining: 53 }))], cover, plan(70));
  const row = v.outcomes[0];
  assert.equal(row.status, '12 proposals awaiting review · 53 remaining');
  assert.equal(row.actions[0].label, 'Review 12 proposals');
  assert.equal(v.ready.text, '12 proposed descriptions are ready.');
});

test('fresh vault offers one first task and no attention', () => {
  const v = view([], pics, plan(70));
  assert.deepEqual(v.attention, []);
  assert.deepEqual([v.next.action.do, v.next.action.label, v.next.action.starter], ['task', 'Set up Read text', 'scans']);
  const speech = v.outcomes.find(row => row.id === 'starter:transcribe');
  assert.deepEqual([speech.scope, speech.status, speech.actions[0].do], ['No recordings in this scope', 'Choose recordings in Files', 'files']);
});

test('the cause stays unknown unless the engine gave one', () => {
  const generic = Array.from({ length: 65 }, (_, n) => ({ path: `f/${n}.jpg`, reason: GENERIC_REASON }));
  assert.equal(causeWords(generic, 65), 'Cause not reported.');
  assert.equal(causeWords(generic.slice(0, 50), 65), 'Cause not reported (from the first 50 of 65).');
  const mixed = [...generic.slice(0, 3), { path: 'a.heic', reason: 'MultiWell cannot read this kind of picture.' }];
  assert.equal(causeWords(mixed, 4), 'Reasons given: MultiWell cannot read this kind of picture (1); cause not reported (3).');
});

test('a renamed starter task replaces its starter row and shows its new name; one that does other work does not', () => {
  const renamed = { ...describe(run({ state: 'stopped', done: 12, remaining: 53 })), name: 'Describe places and visible writing' };
  const cover = { image: line(65, { waiting: 9, waitingBy: { 'describe-pictures': 9 } }), document: line(5) };
  const v = view([renamed], cover, plan(70));
  assert.equal(v.bound.describe, 'describe-pictures');
  const rows = v.outcomes.filter(row => row.name === 'Describe places and visible writing' || row.name === 'Describe pictures');
  assert.deepEqual(rows.map(row => [row.id, row.name, row.status]), [['starter:describe', 'Describe places and visible writing', '9 proposals awaiting review · 53 remaining']]);
  // Descriptions of PDFs are not the picture starter: it keeps its own row, and the starter offers a sample.
  const pdfs = { ...describe(null), id: 'describe-pdfs', name: 'Describe pictures', scope: { type: 'kind', kinds: ['pdf'] } };
  const w = view([pdfs, { ...renamed, lastRun: null }], { image: line(65), pdf: line(4), document: line(5) }, plan(74));
  assert.equal(w.bound.describe, 'describe-pictures', 'the task that does the work wins over one that only has the name');
  assert.ok(w.outcomes.some(row => row.id === 'task:describe-pdfs' && row.name === 'Describe pictures'));
  // The older workaround stays in the list as a saved task alongside the Read text starter.
  const scans = { ...describe(null), id: 'scans', name: 'Typed out pages', scope: { type: 'kind', kinds: ['pdf'] }, output: { kind: 'field', name: 'Scanned text', field: 'scanned-text' } };
  const readingRows = view([scans], { pdf: line(4) }, plan(4)).outcomes;
  assert.deepEqual(readingRows.filter(row => row.id === 'starter:scans' || row.id === 'task:scans').map(row => [row.id, row.name]), [
    ['starter:scans', 'Read text on pictures and scanned pages'], ['task:scans', 'Typed out pages (description task)'],
  ]);
  // Change scope makes a selection: the task still stands for its starter when no task covers the whole kind.
  const chosen = { ...renamed, scope: { type: 'selection', paths: ['a/Canal-01.jpg'] } };
  assert.equal(view([chosen], pics, plan(70)).bound.describe, 'describe-pictures');
});

test('review fix: a task over other media is never the picture starter, by its output or by its name', () => {
  const notes = { ...describe(null), id: 'notes', name: 'Describe the notes', scope: { type: 'item', path: 'a/notes.txt' } };
  const v = view([notes], { image: line(65), text: line(1) }, plan(66));
  assert.equal(v.bound.describe, undefined, 'a description of one text document does not stand for Describe pictures');
  assert.equal(v.next.action.taskId, undefined, 'Try a picture task does not route to it');
  assert.ok(v.outcomes.some(row => row.id === 'task:notes'));
  const named = { ...notes, name: 'Describe pictures', scope: { type: 'selection', paths: ['a/notes.txt', 'a/Canal-01.jpg'] } };
  assert.equal(view([named], { image: line(65), text: line(1) }, plan(66)).bound.describe, undefined, 'nor does the name alone, over mixed media');
  const pictures = { ...notes, scope: { type: 'selection', paths: ['a/Canal-01.jpg', 'a/Street-02.HEIC'] } };
  assert.equal(view([pictures], pics, plan(70)).bound.describe, 'notes', 'chosen pictures still do');
});

const receipt = over => ({ taskId: 'describe-pictures', review: true, scope: 65, latestRun: run({ done: 65 }), completed: 65, accepted: 60, awaiting: 5, rejected: 0, remaining: 0, failed: 0, sampleOnly: false, everRan: true, ...over });
test('review fix: every item processed with proposals still waiting is not done, and Review stays', () => {
  const card = receiptCard(describe(run({ done: 65 })), receipt({}));
  assert.equal(card.state, 'reopen');
  assert.deepEqual(card.actions.map(action => [action.do, action.label]), [['review', 'Review 5 proposals']]);
  assert.equal(receiptCard(describe(run({ done: 65 })), receipt({ accepted: 65, awaiting: 0 })).state, 'done');
});

test('review fix: proposals from an earlier reviewed run show and are offered for review after review is turned off', () => {
  const card = receiptCard({ ...describe(run({ done: 12 })), review: false }, receipt({ review: false, completed: 12, accepted: 3, awaiting: 9, remaining: 53 }));
  assert.deepEqual(Object.fromEntries(card.rows), { Completed: '12 of 65 pictures', 'Accepted into records': '3', 'Awaiting review': '9', 'Remaining to process': '53', 'Still failing': '0' });
  assert.equal(card.actions[0].label, 'Review 9 proposals');
});
