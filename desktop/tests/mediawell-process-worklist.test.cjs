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
const { workView, causeWords, GENERIC_REASON } = api.exports;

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
  const v = view([], { image: line(1480), pdf: line(2181), audio: line(5), document: line(795) }, plan(4461, 'Another task is running.'));
  assert.deepEqual(v.outcomes.map(row => [row.id, row.scope]), [['starter:describe', '1,480 pictures'], ['starter:scans', '2,181 PDFs'], ['searchable', '4,461 items'], ['starter:transcribe', '5 recordings']]);
  assert.equal(v.outcomes[2].actions[0].do, 'blocker');
  assert.equal(v.next.says, 'Describe what is in the pictures.');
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
  assert.deepEqual([v.next.action.do, v.next.action.label, v.next.action.starter], ['sample', 'Try a picture task', 'describe']);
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
