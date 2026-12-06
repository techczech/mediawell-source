/// <reference types="vite/client" />

// Synthetic renderer fixture for the Models place, the Model shelf and Find, with fake `archiveDesktop.tasks`,
// `archiveDesktop.modelShelf` and a fake engine over fetch. Never imported by the application entry. Open with a hash:
//   #check            runs every assertion below and writes PASS or the failures into #result
//   #<scene>          draws one state and stops, for a screenshot
// Run from the repo root with `~/.local/bin/agent-run -- npm run test:renderer`.
// Scenes: work-fresh work-usual work-running work-waiting work-review work-localoff
//         process-attention process-mixed process-review process-fresh   (contract `process`, its four states)
//         blocker-active blocker-none blocker-unknown blocker-queued blocker-closed   (contract `blocker`; closed: its vault is not open)
//         blocker-order-1 blocker-order-2 blocker-order-3   (a part-vault embedding task beside the whole-vault one, in each order)
//         triage-pending triage-conflict triage-decided triage-empty      (contract `triage`, its four states)
//         task-ready task-needs task-saved (task-packages)                   (contract `task`, its three states)
//         task-prepare task-prepare-review task-prepare-running task-prepare-done task-waiting   (task:needs prepared for this task only)
//         compare-instructions compare-models compare-failed (compare-draft)  (contract `compare`, its three states; draft: B in the task)
//         models-available models-missing models-lmoff                     (contract `models`: Settings · Models)
//         shelf-usual shelf-fresh shelf-downloading shelf-confirm shelf-packages shelf-failed shelf-lmoff shelf-keyadded shelf-addkey shelf-keyfailed
//         find-this find-all find-some find-none find-words find-words-none
//         searchable-meaning searchable-text searchable-blocked searchable-setup searchable-packages searchable-localoff searchable-remote   (contract `searchable`)
//         explore-meaning explore-words explore-names explore-none                                                    (contract `explore`)
//         failures-unknown failures-reported failures-retry failures-run                                              (contract `failures`, its three states; run: one run's list)
//         organise-categories organise-gallery organise-empty explore-gallery                    (ticket 14: contracts `organise` and `explore:gallery`)
import { createRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ModelsScreen } from './models-screen';
import { EarlierReadings, RecognitionProvenance } from './recognition-provenance';
import { flushSync } from 'react-dom';
import { whatRunDoes } from './recognition-sample';
import { ModelsSettingsPage } from './models-settings-page';
import { DesktopPanel, useArchiveDesktop } from './archive-desktop';
import { RecognitionSample } from './recognition-sample';
import { ShelfScreen } from './model-shelf';
import { FindScreen, locate } from './find-screen';
import { useModelWork } from './models-session';
import { VaultStatus, WORKLIST, type ProcessView } from './process-worklist';
import type { VaultSession } from './vault-session';
import type { BrowseController } from './mediawell-browse-controller';
import type { Command } from './session-types';
import type { ArchivePage } from './tasks-api';
import type { JobProgress, PlanView, SetupState } from '../../desktop/mediawell-runtime-setup.mjs';
import { GENERIC_REASON, UNKNOWN_REASON, type FailedItem, type ReasonFilter, type ArchiveRow, type Organisation, type OrganisationDraft, type TaskBridge, type AcceptedEntry, type ReviewItem, type Coverage, type DesktopModelRow, type EmbedCover, type FindAnswer, type FindHit, type FindRequest, type OfferedModel, type EarlierReading, type WithheldModel, type SearchPlan, type Service, type TaskRow, type RunAnswer, type TaskSpec } from './tasks-api';
import './session-styles.css';
import './archive-desktop.css';
import './mediawell-views.css';
import settingsStyles from './mediawell-settings-window.css?inline';

const respond = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const hex = (n: number) => n.toString(16).padStart(32, '0');
const GB = 1e9;

// ---- the fake world, rebuilt for each scene ----
const calls: string[] = [];
/** What `sample` was asked to try and what `edit` was asked to change, in order. */
const sampled: unknown[][] = [], sampleTargets: {path: string; page?: number}[] = [], edits: { id: string; changes: Partial<TaskSpec> }[] = [];
type SampleAnswer = Awaited<ReturnType<TaskBridge['sampleResults']>>;
const PAGE_QUESTION_TIMEOUT = 'The question about sending this page timed out, so nothing was sent.';
const KEPT_PAGE = 'A page sent earlier is still recorded, and Resume tries again.';
type World = { /** Answered once by coverage, then W.cover: the count as it stood before a run finished. */ staleCover?: Coverage; failed?: FailedItem[]; /** Hold back each outstanding-failure reply until the test releases it. */ deferFailures?: boolean; secondReadingFails?: boolean; declineSecondReading?: boolean; timeOutSecondReading?: boolean; pageRunAnswer?: RunAnswer; recoverFirstReading?: SampleAnswer['items'][number]['result']; sample?: SampleAnswer; sampleRefusal?: string; /** sampleResults calls, to see that polling stopped. */ sampleReads?: number; readFails?: boolean; pauseRefusal?: string; queue?: ReviewItem[]; readingRecord?: Record<string, AcceptedEntry>; refuse?: string[]; changeAfterRead?: boolean; models: DesktopModelRow[]; tasks: TaskRow[]; cover: Coverage; emb: EmbedCover; plan: SearchPlan; lm: 'running' | 'not-running'; offered: OfferedModel[]; withheld?: WithheldModel[]; services: Service[]; localOnly: boolean; keyAnswer: { ok: true } | { ok: false; error: string } };
const own = (id: string, name: string, size: number, status = 'ready', extra: Partial<DesktopModelRow> = {}): DesktopModelRow => ({ id, name, size_bytes: size * GB, status, packages_ready: true, licence: 'x', ...extra });
const kinds = (a: number, v: number, i: number, p: number, d: number): Coverage['kinds'] => ({
  audio: { items: a, recorded: 0, fields: {}, waiting: 0 }, video: { items: v, recorded: 0, fields: {}, waiting: 0 }, image: { items: i, recorded: 0, fields: {}, waiting: 0 },
  pdf: { items: p, recorded: 0, fields: {}, waiting: 0 }, document: { items: d, recorded: 0, fields: {}, waiting: 0 } });
const task = (name: string, scope: string[], model: { source: string; id: string }, over: Partial<TaskRow> = {}): TaskRow => ({
  id: name.toLowerCase().replace(/\W+/g, '-'), name, instruction: `${name}: the instruction the person wrote.`, scope: { type: 'kind', kinds: scope } as TaskRow['scope'], schedule: 'manual', review: true, created_at: '2026-10-29', version: 1, model,
  output: { kind: 'description', field: 'description' }, lastRun: null, ...over });
const run = (state: string, done: number, remaining: number, over: Record<string, unknown> = {}) => ({ runId: 'run1', taskId: 'x', mode: 'run' as const, state, reason: null, review: true, total: done + remaining, done, skipped: 0, failed: 0, remaining, sent: null, createdAt: '2026-10-29', finishedAt: state === 'finished' ? '2026-10-30T12:00:00Z' : null, ...over });
const PS_CONNECTION = 'ps-' + '1'.repeat(32);
const PS_MODEL = { source: 'polyscriptor', id: PS_CONNECTION + '/' + '2'.repeat(32) };
const PS_ALTERNATIVE = { ...PS_MODEL, id: `${PS_MODEL.id}-third` };
const PS_INVENTORY = [{ id: 'slavonic', version: 'checkpoint-1', name: 'Church Slavonic', engine: 'CRNN-CTC',
  ready: true, material: ['handwriting'], scripts: ['Cyrillic'] }];
const OCR = { source: 'mlx-recognition', id: 'ocr-' + 'a'.repeat(32) };
const SAMPLE_PICTURES = [
  { path: 'synthetic/picture.jpg', name: 'First picture' },
  { path: 'synthetic/second.jpg', name: 'Second picture' },
  { path: 'synthetic/scan.pdf', name: 'Scanned notes' },
];
const OCR_REVISION = '7'.repeat(40);
const OCR_MODEL = { id: OCR.id, repo: 'mlx-community/PaddleOCR-VL-4bit', name: 'PaddleOCR-VL', revision: OCR_REVISION,
  licence: 'Apache-2.0', size_bytes: 715_000_000, licence_url: 'https://huggingface.co/mlx-community/PaddleOCR-VL-4bit' };
let recognitionModels: (typeof OCR_MODEL & { status: 'ready'; packages_ready: boolean; downloaded_bytes: number })[] = [];
const HISTORY_REFUSAL = 'MultiWell could not read the settings history (desktop-settings-history.json). Restore this file from a backup, then try again.';
let refuseRecognitionChange = false;
const GEN = { source: 'multiwell', id: 'generation' };
const LONG_READING_NAME = 'HarbourNotice'.repeat(16) + '.pdf';

function world(name: string): World {
  const installed = [own('transcription', 'Speech transcription', 2.5), own('embedding', 'Recording search', 1.5), own('generation', 'Grounded answers', 3.1)];
  const w: World = {
    models: installed, tasks: [], cover: { kinds: kinds(220, 120, 610, 260, 190), unreadable_records: 0 }, lm: 'running', localOnly: true, keyAnswer: { ok: true },
    offered: [{ source: 'lmstudio', id: 'qwen-vl-7b', name: 'Qwen2.5-VL 7B', reads: ['text', 'document', 'pdf', 'image', 'video'], runs: 'this-mac', provider: null, issue: null },
      { source: 'lmstudio', id: 'gemma-12b', name: 'Gemma 3 12B', reads: ['text', 'image'], runs: 'this-mac', provider: null, issue: null }],
    services: [{ id: 'openai', company: 'OpenAI', key: false }, { id: 'openrouter', company: 'OpenRouter', key: false }, { id: 'anthropic', company: 'Anthropic', key: false }, { id: 'google', company: 'Google', key: false }],
    emb: { kinds: { audio: { items: 220, embedded: 0, changed: 0, waiting: 220, places: 0, words: 0 }, image: { items: 610, embedded: 100, changed: 0, waiting: 510, places: 100, words: 0 }, pdf: { items: 260, embedded: 190, changed: 0, waiting: 70, places: 400, words: 120 }, document: { items: 190, embedded: 0, changed: 0, waiting: 190, places: 0, words: 0 } }, total: { items: 1280, embedded: 290, changed: 0, waiting: 990, places: 500, words: 120 }, removed: 0, compatible: true },
    plan: { items: 1280, toDo: { audio: 220, image: 510, pdf: 70, document: 190 }, coverage: null as never, blocked: null, model: { name: 'Recording search', status: 'ready', sizeBytes: 1.5 * GB, downloadBytes: 0 }, time: { measured: false, items: 990 }, runs: 'this-mac', leaves: false, rebuild: { needed: false, vectors: 500, cost: '' } },
  };
  if (['task-read-text', 'task-read-text-retry', 'task-read-text-one-model'].includes(name)) {
    w.offered.push({ ...OCR, name: OCR_MODEL.name, reads: ['image'], runs: 'this-mac', provider: null, issue: null, outputs: ['read_text'] },
      { ...PS_MODEL, name: 'Church Slavonic', reads: ['image'], runs: 'this-mac', provider: null, issue: null, outputs: ['read_text'],
        recognition_connection: { id: PS_CONNECTION, label: 'Reading desk', engine: 'CRNN-CTC', material: [], scripts: [] } });
    if (name === 'task-read-text-one-model') w.offered.pop();
    w.sample = { ...run('finished', 1, 0), mode: 'sample', runId: 'sample-one',
      candidates: [{ model: OCR, instruction: 'Read the picture' }], items: [{ path: 'synthetic/picture.jpg', candidate: 0, kind: 'image', state: 'done', reason: null,
        result: { text: '<b>Amber lighthouse</b>\nPaper boat', method: 'engine',
          recognition: { engine: 'MLX-VLM', model_id: OCR_MODEL.repo, model_version: OCR_REVISION,
            instruction_revision: 'paddleocr_vl-text-1', destination: 'This Mac', completed_at: '2026-11-22T12:00:00Z' } } }] };
  }
  if (name === 'task-read-text-retry' && w.sample) {
    const first = w.sample.items[0];
    w.recoverFirstReading = first.result;
    w.sample.done = 0;
    w.sample.failed = 1;
    Object.assign(first, { state: 'failed', reason: 'The first reader could not read this page.', result: null });
    const second = w.offered.find(offer => offer.id === PS_MODEL.id)!;
    w.offered.push({ ...second, id: PS_ALTERNATIVE.id, name: 'Third reader' });
  }
  if (name === 'task-remote-read-text') {
    w.localOnly = false;
    w.offered.push({ source: 'openai', id: 'gpt-4o-mini', name: 'Fixture vision', reads: ['image'],
      runs: 'leaves-this-mac', provider: 'OpenAI', issue: null, outputs: ['read_text'] });
  }
  if (['task-read-text-withheld', 'process-read-text-withheld', 'task-read-text-removed'].includes(name)) {
    w.withheld = [{ ...PS_MODEL, name: 'Church Slavonic', connection: { id: PS_CONNECTION, label: 'Reading desk' },
      engine: 'CRNN-CTC', reason: 'local-only' }];
    w.tasks = [task('Read the notices', ['image'], PS_MODEL, { output: { kind: 'read_text', field: 'read_text' },
      modelLabel: { name: 'Church Slavonic', connection: 'Reading desk' } })];
    if (name === 'task-read-text-removed') {
      w.withheld = [];
      w.tasks[0].modelLabel = null;
    }
  }
  if (name === 'task-polyscriptor') {
    w.localOnly = false;
    const { name, engine, material, scripts } = PS_INVENTORY[0];
    w.offered.push({ ...PS_MODEL, name, reads: ['image'], runs: 'leaves-this-mac', provider: 'Reading desk', issue: null,
      outputs: ['read_text'], recognition_connection: { id: PS_CONNECTION, label: 'Reading desk', engine, material, scripts } });
  }
  if (name === 'work-fresh') { for (const line of Object.values(w.emb.kinds)) { line!.waiting = line!.items; line!.embedded = 0; line!.places = 0; line!.words = 0; } w.emb.total = { items: 1280, embedded: 0, changed: 0, waiting: 1280, places: 0, words: 0 }; w.plan.toDo = { audio: 220, image: 610, pdf: 260, document: 190 }; }
  w.plan.coverage = w.emb;
  const done = (cover: Coverage['kinds']) => { w.cover = { kinds: cover, unreadable_records: 0 }; };
  if (name === 'work-usual' || name === 'work-running' || name === 'work-waiting' || name === 'work-review' || name === 'work-localoff') {
    const base = kinds(220, 120, 610, 260, 190);
    base.audio!.fields = { transcript: 120 }; base.video!.fields = { transcript: 92 };
    done(base);
    w.tasks = [task('Transcribe speech', ['audio', 'video'], { source: 'multiwell', id: 'transcription' }, { schedule: 'arrival', review: false, lastRun: run('finished', 212, 128) }),
      task('Describe pictures', ['image'], GEN), task('Find rent arrears in papers', ['document', 'pdf'], GEN, { schedule: 'idle' })];
  }
  if (name === 'work-row-identity') {
    w.tasks = [task('Describe pictures', ['pdf'], {source:'lmstudio',id:'qwen-vl-7b'}, {id:'pdf-description',instruction:'Read PDF pages'}),
      task('Describe pictures', ['image'], {source:'lmstudio',id:'gemma-12b'}, {id:'picture-description',instruction:'Describe pictures separately'})];
    w.cover.kinds.image!.waitingBy = {'picture-description': 3};
  }
  if (name === 'work-running') w.tasks[0].lastRun = run('running', 47, 81);
  if (name === 'work-waiting') { w.models[2] = own('generation', 'Grounded answers', 3.1, 'absent'); }
  if (name === 'work-review') {
    w.tasks[2].lastRun = run('finished', 450, 0);
    w.cover.kinds.pdf!.waiting = 260; w.cover.kinds.document!.waiting = 190; w.cover.kinds.pdf!.waitingBy = { 'find-rent-arrears-in-papers': 260 }; w.cover.kinds.document!.waitingBy = { 'find-rent-arrears-in-papers': 190 };
    // Another task of the same kind has finished too, with nothing waiting: it must not claim the first task's results.
    w.tasks.push(task('Summarise papers locally', ['document', 'pdf'], GEN, { lastRun: run('finished', 450, 0) }));
  }
  if (name === 'work-localoff') {
    w.localOnly = false;
    w.offered.push({ source: 'openai', id: 'gpt-5-mini', name: 'GPT-5 mini', reads: ['text', 'document', 'pdf'], runs: 'leaves', provider: 'OpenAI', issue: null });
    w.tasks.push(task('Summarise papers', ['document', 'pdf'], { source: 'openai', id: 'gpt-5-mini' }, { review: true }));
  }
  if (name.startsWith('searchable-') || name.startsWith('explore-') || name.startsWith('organise-')) return searchWorld(w, name);
  // Process and triage, the four states of the drawing. Counts are the walkthrough's reference numbers, synthetic here.
  if (name.startsWith('process-') || name.startsWith('task-') || name.startsWith('blocker-') || name.startsWith('compare-') || name.startsWith('failures-')) {
    const embed = (items: number, embedded = 0) => ({ items, embedded, changed: 0, waiting: items - embedded, places: embedded, words: 0 });
    const mixed = name === 'process-mixed';
    w.cover = { kinds: mixed ? kinds(5, 0, 1480, 2181, 795) : kinds(0, 0, 65, 0, 5), unreadable_records: 0 };
    w.emb = mixed ? { kinds: { audio: embed(5), image: embed(1480), pdf: embed(2181), document: embed(795) }, total: embed(4461), removed: 0, compatible: true }
      : { kinds: { image: embed(65), document: embed(5) }, total: embed(70), removed: 0, compatible: true };
    w.plan = { ...w.plan, items: w.emb.total.items, coverage: w.emb, model: { ...w.plan.model, name: 'EmbeddingGemma 2' },
      blocked: name === 'process-attention' || mixed ? 'Another job is using the worker. MultiWell will check again.' : null,
      blocker: name === 'process-attention' || mixed ? { operation: 'task', vaultId: hex(4), vaultName: 'Another vault', taskName: 'Describe pictures', state: 'processing', phase: 'task', completed: 18, queued: 65 } : null };
    if (name.startsWith('process-speech')) {
      w.cover = { kinds: kinds(5, 0, 0, 0, 0), unreadable_records: 0 };
      w.emb = { kinds: { audio: embed(5) }, total: embed(5), removed: 0, compatible: true };
      w.plan = { ...w.plan, items: 5, coverage: w.emb };
      if (name === 'process-speech-saved') w.tasks = [task('Interview transcripts', ['audio', 'video'],
        { source: 'multiwell', id: 'transcription' }, { output: { kind: 'transcript', field: 'transcript' } })];
    }
    if (name === 'task-needs') w.models[2] = own('generation', 'Grounded answers', 3.1, 'absent');
    if (name === 'task-packages' || name.startsWith('task-prepare')) w.models[2] = own('generation', 'Grounded answers', 3.1, 'ready', { packages_ready: false, package_detail: 'local_generation (mlx_vlm, mlx)' });
    if (name === 'task-waiting') w.tasks = [task('Describe pictures', ['image'], GEN, { lastRun: run('waiting', 12, 53, { reason: 'Grounded answers could not run on this Mac yet.' }) })];
    // Sample comparison: one saved picture task and the sample run it was tried with. Pictures and texts are synthetic.
    if (name.startsWith('compare-')) {
      const models = name === 'compare-models', failed = name === 'compare-failed', gone = name === 'compare-gone';
      const second = models || failed ? { source: 'lmstudio', id: 'qwen-vl-7b' } : GEN;
      w.tasks = [task('Describe pictures', ['image'], GEN, { instruction: 'Describe visible objects and mark uncertainty.' })];
      if (name === 'compare-instructions') w.offered = [];
      const candidates = [{ model: GEN, instruction: 'Describe visible objects and mark uncertainty.' }, { model: second, instruction: models ? 'Describe visible objects and mark uncertainty.' : 'Include legible writing; never infer names.' }];
      const pictures = [['Canal-01.jpg', 'A footbridge crosses a canal. Writing is too small to read.', 'A footbridge beside trees. No writing can be read with confidence.'],
        ['Street-02.jpg', 'A terraced street with two parked bicycles.', 'A terraced street. A shop sign reads “Bakery”.'], ['Letter-03.jpg', 'A handwritten letter on one page.', 'A letter dated 3 May; the signature is not legible.']];
      const items = pictures.flatMap(([file, a, b], seq) => [{ seq, path: `${hex(10)}/${file}`, kind: 'image', candidate: 0, state: 'done', reason: null, result: { text: a } },
        failed ? { seq, path: `${hex(10)}/${file}`, kind: 'image', candidate: 1, state: 'failed', reason: 'LM Studio could not load Qwen2.5-VL 7B.', result: null } : { seq, path: `${hex(10)}/${file}`, kind: 'image', candidate: 1, state: 'done', reason: null, result: { text: b } }]);
      w.sample = { ...run(gone ? 'running' : 'finished', failed ? 3 : 6, 0, { failed: failed ? 3 : 0, total: 6, mode: 'sample', taskId: 'describe-pictures' }), runId: 'sample-one', candidates, items };
    }
    if (name === 'process-read-text-legacy') {
      const legacy = task('Read scanned text', ['pdf'], GEN, { output: { kind: 'field', field: 'scanned-text', name: 'Scanned text' },
        lastRun: run('finished', 2, 0) });
      w.tasks = [legacy];
      w.cover.kinds.pdf = { items: 2, recorded: 0, fields: {}, waiting: 2, waitingBy: { [legacy.id]: 2 } };
    }
    if (name === 'process-attention' || name.startsWith('failures-')) w.tasks = [task('Describe pictures', ['image'], GEN, { lastRun: run('finished', 0, 0, { failed: 65, total: 65 }), outstandingFailed: 65 })];
    // Failed items with reasons (contract `failures:reported`): synthetic names; 5 say why, 60 do not, written by two engine versions.
    if (name === 'failures-reported' || name === 'failures-retry' || name === 'failures-run') w.failed = Array.from({ length: 65 }, (_, n) => ({ path: `${hex(10)}/${n < 5 ? `Canal-0${n + 1}` : `Street-${String(n + 1).padStart(2, '0')}`}.jpg`, kind: 'image' as const,
      reason: n < 5 ? CHANGED_REASON : n % 2 ? GENERIC_REASON : UNKNOWN_REASON }));
    if (name === 'process-review') {
      w.tasks = [task('Describe pictures', ['image'], GEN, { lastRun: run('stopped', 12, 53) })];
      w.cover.kinds.image!.waiting = 12; w.cover.kinds.image!.waitingBy = { 'describe-pictures': 12 };
    }
    // Blocked work (contract `blocker`): the walkthrough's synthetic job, Read scanned text in Research archive, 18 of 120.
    if (name.startsWith('blocker-')) {
      const at = new Date(); at.setHours(10, 42, 0, 0);
      const job = { operation: 'task', vaultId: hex(4), vaultName: 'Research archive', taskName: 'Read scanned text', updatedAt: at.toISOString(), state: 'processing', phase: 'task', completed: 18, queued: 120 };
      const busy = name !== 'blocker-none';
      w.plan = { ...w.plan, blocked: busy ? 'Read scanned text in another vault is running (18 of 120 items). Availability is checked automatically.' : null, blocker: busy ? job : null, queueable: busy };
      w.readFails = name === 'blocker-unknown';
      if (name === 'blocker-closed') w.pauseRefusal = 'Open Research archive to pause its work.';
      const embed = (whole: boolean, queued: boolean) => task(whole ? 'Make searchable' : 'Search the pictures', ['image'], { source: 'multiwell', id: 'embedding' }, { id: whole ? 'make-searchable' : 'search-pictures',
        ...(whole ? { scope: { type: 'vault' } } : {}), review: false, output: { kind: 'embedding', field: 'embedding' },
        lastRun: queued ? run('queued', 0, whole ? 70 : 65, { runId: whole ? 'run-search' : 'run-pictures', reason: 'Another task is running. This one starts next.' }) : null });
      if (name === 'blocker-queued') w.tasks = [embed(true, true)];
      if (name === 'blocker-order-1') w.tasks = [embed(false, true), embed(true, false)];
      if (name === 'blocker-order-2') w.tasks = [embed(true, false), embed(false, true)];
      if (name === 'blocker-order-3') w.tasks = [embed(false, false), embed(true, true)];
    }
    return w;
  }
  if (name.startsWith('triage-reading-')) {
    const long = name === 'triage-reading-long';
    const readingTask = task('Read pictures', ['image'], OCR, { output: { kind: 'read_text', field: 'read_text' } });
    w.tasks = [readingTask];
    w.cover.kinds.image!.waitingBy = { [readingTask.id]: name === 'triage-reading-accepted' || name === 'triage-reading-stale' ? 2 : 1 };
    // A run that finished while this window kept the count it read before the run.
    if (name === 'triage-reading-stale') w.staleCover = { ...structuredClone(w.cover), kinds: { ...structuredClone(w.cover.kinds), image: { ...w.cover.kinds.image!, waitingBy: {} } } };
    w.readingRecord = {};
    const stale = name === 'triage-reading-stale';
    w.queue = (long ? [LONG_READING_NAME] : stale ? ['Tide notice.pdf', 'Tide notice.pdf'] : ['Canal-01.jpg', 'Street-02.jpg']).slice(0, w.cover.kinds.image!.waitingBy[readingTask.id]).map((file, index): ReviewItem => {
      const path = `${hex(10)}/${file}`;
      const reading = { field: 'read_text', text: 'Cobalt harbour', model: 'Fixture reader', provider: null,
        instructionVersion: 'reading-1', generatedAt: '2026-11-26',
        recognition: { engine: 'Fixture', model_id: 'fixture', model_version: '1', instruction_revision: 'reading-1',
          completed_at: '2026-11-26', destination: name === 'triage-reading-first' ? 'http://127.0.0.1:19422' : 'This Mac', ...(stale || long ? { page: index + 1 } : {}),
          connection_label: 'Fixture desk', model_name: 'Fixture reader', engine_version: 'a'.repeat(40),
          layout: { width_px: 240, height_px: 125, reading_order: ['line-1'],
            lines: [{ id: 'line-1', text: 'Cobalt harbour', polygon_px: [[10, 10], [200, 10], [200, 36], [10, 36]] as [number, number][] }] } } };
      if (name === 'triage-reading-replace') w.readingRecord![path] = { ...reading, text: 'Earlier reading' };
      return { path, fingerprint: 'fixture', revision: 'shown', notes: 'Fixture note',
        entries: w.readingRecord![path] ? { read_text: { active: { text: 'Earlier reading', model: reading.model } } } : {},
        proposals: [{ ...reading, provider: undefined, id: `reading-${index}`, task: readingTask.id,
          instruction_version: reading.instructionVersion, generated_at: reading.generatedAt }] };
    });
    return w;
  }
  // Triage: one task's queue of picture descriptions. Names, notes and texts are synthetic.
  if (name.startsWith('triage-')) {
    w.cover = { kinds: kinds(0, 0, 65, 0, 5), unreadable_records: 0 };
    w.emb = { kinds: { image: { items: 65, embedded: 0, changed: 0, waiting: 65, places: 0, words: 0 } }, total: { items: 70, embedded: 0, changed: 0, waiting: 70, places: 0, words: 0 }, removed: 0, compatible: true };
    w.plan = { ...w.plan, items: 70, coverage: w.emb };
    w.tasks = [task('Describe pictures', ['image'], GEN, { lastRun: run('finished', 12, 0) }), task('List topics', ['document'], GEN, { output: { kind: 'tags', field: 'tags' }, lastRun: run('finished', 3, 0, { runId: 'run2' }) })];
    const empty = name === 'triage-empty';
    w.cover.kinds.image!.waiting = empty ? 0 : 12; w.cover.kinds.image!.waitingBy = { 'describe-pictures': empty ? 0 : 12 };
    w.cover.kinds.document!.waiting = 3; w.cover.kinds.document!.waitingBy = { 'list-topics': 3 };
    const proposal = (n: number, text: string) => ({ id: `proposal-${n}`, field: 'description', text, model: 'Qwen2.5-VL 3B', instruction_version: 'observation-first v2', generated_at: '2026-11-04T10:00:00Z', task: 'describe-pictures' });
    const entry = (n: number, file: string, text: string, over: Partial<ReviewItem> = {}): ReviewItem => ({ path: `${hex(10)}/${file}`, fingerprint: `fingerprint-${n}`, revision: `revision-${n}`, entries: {}, notes: '', proposals: [proposal(n, text)], ...over });
    w.queue = empty ? [] : [
      entry(1, 'Canal-01.jpg', 'A footbridge crosses a canal. Its location is uncertain.', { notes: 'Check bridge location against the map.' }),
      entry(2, 'Street-02.jpg', 'A terraced street in the rain, with two parked bicycles.', { entries: { description: { active: { text: 'A street with terraced houses.', model: 'Qwen2.5-VL 3B' } } } }),
      entry(3, 'Market-03.jpg', 'An outdoor market with striped awnings.'),
      entry(4, 'Harbour-04.jpg', 'Boats moored in a small harbour at low tide.')];
    w.refuse = [`${hex(10)}/Harbour-04.jpg`];
    w.changeAfterRead = name === 'triage-conflict';
    return w;
  }
  if (name.startsWith('models-')) w.offered.push({ source: 'lmstudio', id: 'mistral-small', name: 'Mistral Small 3', reads: ['text', 'document', 'pdf'], runs: 'this-mac', provider: null, issue: null });
  if (name === 'models-missing') { w.models[2] = own('generation', 'Grounded answers', 3.1, 'absent'); w.models[1] = own('embedding', 'Recording search', 1.5, 'ready', { packages_ready: false, package_detail: 'local_search (sentence-transformers)' }); w.offered[2].issue = 'LM Studio could not load Mistral Small 3.'; }
  if (name === 'models-lmoff') { w.lm = 'not-running'; w.offered = []; }
  if (name === 'shelf-fresh') w.models = [own('transcription', 'Speech transcription', 2.5, 'absent'), own('embedding', 'Recording search', 1.5, 'absent'), own('generation', 'Grounded answers', 3.1, 'absent')];
  if (name === 'shelf-downloading') w.models[0] = own('transcription', 'Speech transcription', 2.5, 'downloading', { downloaded_bytes: 1 * GB });
  if (name === 'shelf-packages') w.models[2] = own('generation', 'Grounded answers', 3.1, 'ready', { packages_ready: false, package_detail: 'local_generation (mlx_vlm, mlx)' });
  if (name === 'shelf-failed') w.models[2] = own('generation', 'Grounded answers', 3.1, 'error');
  if (name === 'shelf-lmoff') { w.lm = 'not-running'; w.offered = []; }
  if (name === 'shelf-keyadded') w.services[0].key = true;
  if (name === 'shelf-keyfailed') w.keyAnswer = { ok: false, error: 'OpenAI did not accept this key. Check that you copied all of it and that it is an OpenAI key, then try again. Nothing was saved.' };
  return w;
}
let W = world('work-fresh');
/** Outstanding-failure replies held back by `deferFailures`, oldest first: the test answers them in any order. */
const HELD: { resolve: () => void; reject: (error: Error) => void }[] = [];
/** The changed-source reason of task_runner.CHANGED: a hypothetical response in the walkthrough, synthetic here. */
const CHANGED_REASON = 'This file has changed since its record was made. Nothing was written.';
/** A run's failed items as the engine gives them: from the world, or 65 with the catch-all reason. */
const failedOf = (id: string): FailedItem[] => W.failed ?? Array.from({ length: W.tasks.find(t => t.lastRun?.runId === id)?.lastRun?.failed ?? 0 }, (_, n) => ({ path: `${hex(10)}/Picture-${n + 1}.jpg`, kind: 'image' as const, reason: GENERIC_REASON }));
const matches = (reason: string | null, filter: ReasonFilter) => (Array.isArray(filter) ? filter : [filter]).includes(reason);
/** As the engine answers: the plan, and the run of the whole-vault embedding task that Make searchable uses (task_runner._search_run). */
const searchAnswer = (vault: string) => { const whole = W.tasks.find(t => t.output.kind === 'embedding' && t.scope.type === 'vault');
  const coverage = structuredClone(FIND_COVER[vault] ?? W.plan.coverage);
  return { ...structuredClone(W.plan), items: coverage.total.items, coverage, searchRun: whole?.lastRun ? { taskId: whole.id, runId: whole.lastRun.runId, state: whole.lastRun.state } : null }; };
let removeFails = false;

// ---- Organise (ticket 14): saved organisation and a person's categories, as the engine answers them ----
type Org = { entries: Organisation[]; revision: string | null; rows: ArchiveRow[]; records: Record<string, string>; n: number };
let ORG: Org | null = null;
let processedRead: TaskBridge['archiveItems'];
const refusedBy = (verb: string, why: string) => new Error(`Error invoking remote method 'mediawell:task-${verb}': BrowseRefused: ${why}`);
const STALE_ORG = 'Your saved organisation changed since it was shown, so nothing was saved. Reload it and try again.';
const STALE_RECORD = "This item's record changed since it was shown, so its categories were not saved. Reload it and try again.";
const orgRow = (name: string, kind: string, person: string[], made: string[] = [], description = ''): ArchiveRow => ({ path: `${hex(10)}/${name}`, kind, tags: [...person, ...made.filter(tag => !person.includes(tag))], person, description });
const CANALS: Organisation = { id: '0123456789abcdef', type: 'gallery', name: 'Canals and bridges', created_at: '2026-11-10T10:00:00Z', updated_at: '2026-11-10T10:00:00Z', filter: { category: 'Waterways', kinds: ['image'] }, layout: 'gallery' };
function orgWorld(scene: string): Org {
  const rows = [orgRow('Canal-01.jpg', 'image', ['Waterways', 'Bridges'], ['bridge'], 'A footbridge crosses a canal.'), orgRow('Street-02.jpg', 'image', ['Streets'], [], 'A narrow street at dusk.'),
    orgRow('Canal-02.jpg', 'image', [], ['Waterways'], 'A towpath beside the canal.'), orgRow('Interview-01.wav', 'audio', ['Waterways'], [], 'We walked over the bridge.'), orgRow('Notes.pdf', 'pdf', [], [], 'The bridge was rebuilt.')];
  const saved = scene === 'explore-gallery' || scene === 'organise-gallery' ? [structuredClone(CANALS)] : [];
  return { entries: saved, revision: saved.length ? 'rev-1' : null, rows, records: Object.fromEntries(rows.map(row => [row.path, 'r0'])), n: 1 };
}
function orgArchive(tag?: string, kinds?: string[]) {
  calls.push(`archive:${tag ?? ''}:${kinds?.join('+') ?? ''}`);
  const rows = ORG!.rows.filter(row => (!tag || row.tags.includes(tag)) && (!kinds || kinds.includes(row.kind)));
  return { items: structuredClone(rows), categories: [...new Set(ORG!.rows.flatMap(row => row.tags))].sort(), nextOffset: null, unreadable: 0 };
}
const organiseFake = {
  organisations: async () => { calls.push('organisations'); return ORG ? { entries: structuredClone(ORG.entries), revision: ORG.revision } : { entries: [], revision: null }; },
  saveOrganisation: async (_vault: string, entry: OrganisationDraft, revision: string | null) => {
    calls.push(`saveOrganisation:${JSON.stringify(entry)}:${revision}`); await delay(20);
    const org = ORG!;
    if (revision !== org.revision) throw refusedBy('saveOrganisation', STALE_ORG);
    if (!entry.name.trim()) throw refusedBy('saveOrganisation', 'Give it a name of up to 120 characters.');
    const at = entry.id ? org.entries.findIndex(old => old.id === entry.id) : -1;
    const made: Organisation = { ...entry, id: entry.id ?? `${'f'.repeat(15)}${org.entries.length}`, created_at: at >= 0 ? org.entries[at].created_at : '2026-11-11T09:00:00Z', updated_at: `2026-11-11T09:0${org.n}:00Z` } as Organisation;
    if (at >= 0) org.entries[at] = made; else org.entries.push(made);
    org.revision = `rev-${++org.n}`;
    return { entries: structuredClone(org.entries), revision: org.revision, entry: structuredClone(made) };
  },
  removeOrganisation: async (_vault: string, id: string, revision: string | null) => {
    calls.push(`removeOrganisation:${id}:${revision}`);
    const org = ORG!;
    if (revision !== org.revision) throw refusedBy('removeOrganisation', STALE_ORG);
    org.entries = org.entries.filter(entry => entry.id !== id); org.revision = `rev-${++org.n}`;
    return { entries: structuredClone(org.entries), revision: org.revision };
  },
  itemRecord: async (_vault: string, path: string) => {
    const row = ORG?.rows.find(entry => entry.path === path);
    calls.push(`itemRecord:${path.split('/').pop()}`);
    return { path, kind: row?.kind ?? 'image', original: 'available', checked: true, accepted: W.readingRecord?.[path] ? [W.readingRecord[path]] : [], pending: 0, notes: '', revision: ORG?.records[path] ?? null,
      tags: { person: [...(row?.person ?? [])], machine: (row?.tags ?? []).filter(tag => !(row?.person ?? []).includes(tag)) } };
  },
  setCategories: async (_vault: string, path: string, tags: string[], revision: string | null) => {
    calls.push(`setCategories:${path.split('/').pop()}:${tags.join('+')}:${revision}`); await delay(20);
    const org = ORG!, row = org.rows.find(entry => entry.path === path)!;
    if (revision !== org.records[path]) throw refusedBy('setCategories', STALE_RECORD);
    const made = row.tags.filter(tag => !row.person!.includes(tag));
    row.person = [...tags]; row.tags = [...tags, ...made.filter(tag => !tags.includes(tag))];
    org.records[path] = `r${++org.n}`;
    return { saved: true as const, path, revision: org.records[path], tags: { person: [...tags], machine: made } };
  },
};

// Processing setup (desktop/mediawell-runtime-setup.mjs) for one vault task: a synthetic plan with exact bytes, a
// preparation that becomes verified, and an activation that makes the generation packages ready. No package exists.
// `lose`: the step whose reply is lost after main did it (a begin that left a paused stage, or a finished activation).
const PREPARE = { listeners: new Set<(state: SetupState) => void>(), jobs: [] as JobProgress[], slow: false, lose: null as null | 'begin' | 'activate', outcome: null as SetupState['lastOutcome'],
  // `unrecorded`: the switch happened but its record could not be saved, so main still reports the pending intent.
  unrecorded: false, pending: false, active: { kind: 'bundled-base', groups: ['base'], identity: null } as SetupState['active'] };
const setupState = (): SetupState => ({ active: structuredClone(PREPARE.active), running: null, jobs: structuredClone(PREPARE.jobs), lastOutcome: structuredClone(PREPARE.outcome), receipts: [], pendingActivation: PREPARE.pending });
const changedSetup = () => { for (const listener of PREPARE.listeners) listener(setupState()); };
const preparePlan = (taskId: string): PlanView => ({ vaultTask: { vaultId: here.vaultId, taskId, version: 1, label: `${taskId}.1`, roles: ['generation'] }, plan: hex(77), review: 'a'.repeat(64), state: 'unqualified', ready: false,
  canBegin: true, nothingToPrepare: false, alreadyActive: false, groups: ['base', 'local_generation'], active: { kind: 'bundled-base', groups: ['base'] }, roles: { generation: { provider: 'local', state: 'planned', group: 'local_generation' } },
  packages: { count: 2, downloadBytes: 412_345_678, reusedBytes: 0, archiveBytes: { exact: 412_345_678, knownLowerBound: 412_345_678 }, installedBytes: { exact: null, knownLowerBound: 0 },
    components: [{ name: 'mlx', version: '0.0.1', purpose: 'Generate answers from evidence', bytes: 312_345_678, state: 'missing', reused: false }, { name: 'mlx-vlm', version: '0.0.1', purpose: 'Generate answers from evidence', bytes: 100_000_000, state: 'missing', reused: false }] },
  models: {}, totals: { networkBytes: { exact: 412_345_678, knownLowerBound: 412_345_678 }, additionalInstalledBytes: { exact: null, knownLowerBound: 0 }, peakAdditionalBytes: { exact: null, knownLowerBound: 412_345_678 } },
  destination: { label: 'MultiWell application support', writable: true }, memory: { physicalBytes: null, pressure: null, qualification: 'unknown' },
  reasons: [{ code: 'memory-unqualified', severity: 'uncertainty', detail: 'synthetic' }, { code: 'installed-size-unknown', severity: 'uncertainty', detail: 'synthetic' }], acknowledge: ['installed-size-unknown', 'memory-unqualified', 'prepare-for-task'] });
const prepareJob = (plan: PlanView, state: JobProgress['state'], verified: number): JobProgress => ({ vaultTask: plan.vaultTask, job: hex(78), state, phase: state, code: null, reason: null, groups: plan.groups, planId: null, identity: null,
  packages: { total: 2, verified, bytes: 412_345_678, verifiedBytes: verified === 2 ? 412_345_678 : verified ? 312_345_678 : 0 }, components: [], measured: null, installed: null, health: null, retained: [], updatedAt: null });
const runtimeSetup = {
  state: async () => { calls.push('setup:state'); return setupState(); },
  inspect: async () => { throw new Error('A vault task never sends roles.'); },
  inspectVaultTask: async (vault: string, taskId: string) => { calls.push(`setup:inspect:${vault === here.vaultId ? 'here' : vault}:${taskId}`); return preparePlan(taskId); },
  recheck: async () => { throw new Error('unused'); },
  begin: async (_plan: string, _review: string, acknowledge: string[]) => {
    calls.push(`setup:begin:${acknowledge.join(',')}`);
    const plan = preparePlan('describe-pictures');
    if ([...acknowledge].sort().join() !== plan.acknowledge.join()) return { refused: { code: 'acknowledge', message: 'Confirm each listed uncertainty before preparation starts.' } };
    if (PREPARE.lose === 'begin') { PREPARE.jobs = [prepareJob(plan, 'paused', 1)]; throw new Error('Error invoking remote method: reply lost'); }
    PREPARE.jobs = [prepareJob(plan, 'downloading', 1)];
    if (!PREPARE.slow) setTimeout(() => { PREPARE.jobs = [prepareJob(plan, 'verified', 2)]; changedSetup(); }, 120);
    return structuredClone(PREPARE.jobs[0]);
  },
  pause: async () => { calls.push('setup:pause'); PREPARE.jobs[0].state = 'paused'; return structuredClone(PREPARE.jobs[0]); },
  resume: async () => { calls.push('setup:resume'); PREPARE.jobs[0].state = 'downloading'; return structuredClone(PREPARE.jobs[0]); },
  cancel: async () => { calls.push('setup:cancel'); PREPARE.jobs[0].state = 'cancelled'; return { removed: false, retained: ['downloaded packages'] }; },
  discard: async () => ({ removed: true, retained: [] }),
  activate: async (job: string) => {
    calls.push('setup:activate');
    W.models = W.models.map(m => m.id === 'generation' ? { ...m, packages_ready: true, package_detail: undefined } : m);
    PREPARE.jobs[0].state = 'active';
    PREPARE.active = { kind: 'staged', groups: ['base', 'local_generation'], identity: null, environment: job };
    PREPARE.outcome = PREPARE.unrecorded
      ? { outcome: 'activated-unrecorded' as const, running: { kind: 'staged' as const, id: job }, detail: 'The prepared runtime is running, but its record could not be saved; the previous runtime starts next time.', at: '2026-11-11T10:00:00Z', job }
      : { outcome: 'activated' as const, running: { kind: 'staged' as const, id: job }, detail: 'The prepared runtime is running.', at: '2026-11-11T10:00:00Z', job };
    PREPARE.pending = PREPARE.unrecorded;
    if (PREPARE.lose === 'activate') throw new Error('Error invoking remote method: reply lost');
    return structuredClone(PREPARE.outcome);
  },
  onChanged: (listener: (state: SetupState) => void) => { PREPARE.listeners.add(listener); return () => { PREPARE.listeners.delete(listener); }; },
};

window.archiveDesktop = {
  version: 'synthetic-renderer',
  runtimeSetup,
  openSettings: async (section?: string) => { calls.push(`settings:${section ?? ''}`); return true; },
  tasks: {
    list: async () => { calls.push('list'); return structuredClone(W.tasks); }, coverage: async () => { const cover = W.staleCover ?? W.cover; W.staleCover = undefined; return structuredClone(cover); }, searchPlan: async (vault: string) => { if (W.readFails) throw new Error('engine did not answer'); return searchAnswer(vault); }, searchReadiness: async (vault: string) => { if (W.readFails) throw new Error('engine did not answer'); return searchAnswer(vault); },
    pauseBlocking: async () => { calls.push('pauseBlocking'); if (W.pauseRefusal) throw new Error(`Error invoking remote method 'mediawell:task-pauseBlocking': BrowseRefused: ${W.pauseRefusal}`); return { paused: true, vaultName: 'Research archive', state: 'running' }; }, searchCoverage: async (vault: string) => structuredClone(FIND_COVER[vault] ?? W.emb),
    models: async () => ({ models: structuredClone(W.offered), withheld: structuredClone(W.withheld), states: { lmstudio: W.lm } }),
    create: async (_vault: string, spec: TaskSpec) => { calls.push(`create:${spec.name}`); const row = task(spec.name, (spec.scope as { kinds: string[] }).kinds, spec.model);
      if (spec.output.kind === 'read_text') Object.assign(row, { ...spec, output: { kind: 'read_text', field: 'read_text' } });
      W.tasks.push(row); return row; },
    edit: async (_vault: string, id: string, changes: Partial<TaskSpec>) => { if(Object.keys(changes).some(key=>!['name','instruction','model','output','scope','review','schedule'].includes(key)))throw Error('Unexpected edit field');calls.push(`edit:${id}`); edits.push({ id, changes: structuredClone(changes) }); const row=W.tasks.find(t=>t.id===id)!;Object.assign(row,changes);return row; },
    sample: async (_vault: string, id: string, candidates?: unknown[], sampleTarget?: {path: string; page?: number} | {compareRunId: string}) => {
      calls.push(`sample:${id}:${candidates?.length ?? 1}`); sampled.push(structuredClone(candidates ?? []));
      if (W.sample && sampleTarget && 'path' in sampleTarget) {
        const { path, page } = sampleTarget;
        sampleTargets.push({ path, page });
        Object.assign(W.sample.items[0], { path, page });
      }
      if (W.sample && sampleTarget && 'compareRunId' in sampleTarget && candidates) {
        const first = W.sample.items[0];
        const [requested] = structuredClone(candidates) as SampleAnswer['candidates'];
        if (requested.model.id === OCR.id && W.recoverFirstReading) {
          Object.assign(first, { state: 'done', reason: null, result: W.recoverFirstReading });
          W.sample.done = 1;
          W.sample.failed = 0;
          return structuredClone(W.sample);
        }
        const failed = W.secondReadingFails || W.declineSecondReading || W.timeOutSecondReading;
        W.sample = { ...W.sample, done: failed ? 1 : 2, failed: failed ? 1 : 0,
          candidates: [W.sample.candidates[0], requested],
          items: [first, { ...first, candidate: 1, state: failed ? 'failed' : 'done',
            reason: W.timeOutSecondReading ? PAGE_QUESTION_TIMEOUT
              : W.declineSecondReading ? 'Cancelled. Nothing was sent.' : failed ? 'The model timed out.' : null,
            result: failed ? null : { text: requested.model.id === PS_ALTERNATIVE.id ? 'Third reader’s words' : 'First line\nSecond line',
              method: 'vision_transcription',
              recognition: { engine: 'CRNN-CTC', model_id: requested.model.id, model_version: 'fixture-1',
                instruction_revision: 'fixture-1', destination: 'This Mac', completed_at: '2026-11-22T12:00:00Z' } } }] };
        if (W.timeOutSecondReading) return { ...W.sample, reason: PAGE_QUESTION_TIMEOUT, cancelled: true, timedOut: true };
        if (W.declineSecondReading) return { ...W.sample, cancelled: true as const };
      } else if (W.sample && candidates) {
        W.sample = { ...W.sample, candidates: structuredClone(candidates) as SampleAnswer['candidates'],
          items: W.sample.items.filter(item => item.candidate < candidates.length).map(item => ({ ...item, state: 'done', reason: null, result: item.result ?? { text: 'A new candidate description.' } })) };
      }
      return {...run('finished', 2, 0), runId: 'sample-one'};
    },
    sampleResults: async () => {
      W.sampleReads = (W.sampleReads ?? 0) + 1;
      if (W.sampleRefusal) throw new Error(`Error invoking remote method 'mediawell:task-sampleResults': BrowseRefused: ${W.sampleRefusal}`);
      return W.sample ? structuredClone(W.sample) : ({...run('finished',2,0),runId:'sample-one',candidates:[{model:{source:'multiwell',id:'generation'},instruction:'First instructions'},{model:{source:'multiwell',id:'generation'},instruction:'Second instructions'}],items:[{path:'synthetic/picture.jpg',candidate:0,state:'done',reason:null,result:{text:'First candidate description'}},{path:'synthetic/picture.jpg',candidate:1,state:'done',reason:null,result:{text:'Second candidate description'}}]});
    },
    reviewItems: async (_vault:string,id:string) => W.queue ? (() => { calls.push(`review:${id}`); const items = id === W.tasks[0]?.id ? structuredClone(W.queue!) : [];
      // Someone else changes the first record after it was read: the next decision on it is refused.
      if (W.changeAfterRead && W.queue!.length) { W.changeAfterRead = false; W.queue![0].revision += '-changed'; W.queue![0].notes = 'Check bridge location against the map. The 1930 photograph shows it too.'; }
      const reading = W.tasks.find(task => task.id === id)?.output.kind === 'read_text';
      return { items, nextOffset: null, unreadable: 0, ...(reading ? { waitingTotal: items.length } : {}) }; })() : ({items:calls.includes(`decision:${id}:accept`) ? [] : [{path:'synthetic/picture.jpg',fingerprint:'synthetic-fingerprint',revision:'synthetic-revision',entries:{description:{active:{text:'Accepted earlier description',model:'Earlier local model'}}},proposals:[{id:'proposal-one',field:'description',text:'Proposed new description',model:'Synthetic model',instruction_version:'instruction-v2',generated_at:'2026-11-04',task:id}]}],nextOffset:null,unreadable:0}),
    decideProposal: async (_vault:string,id:string,path:string,proposal:string,action:string,revision:string,text?:string) => {
      if (!W.queue) { calls.push(`decision:${id}:${action}`); return {saved:true}; }
      calls.push(`decision:${id}:${path.split('/').pop()}:${action}:${revision}`); await delay(30);
      const at = W.queue.findIndex(item => item.path === path && item.proposals.some(p => p.id === proposal));
      const refused = (why: string) => new Error(`Error invoking remote method 'mediawell:task-decideProposal': BrowseRefused: ${why}`);
      if (at < 0) throw refused('This proposal changed or was already reviewed. Refresh the results.');
      if (W.queue[at].revision !== revision) throw refused('The record changed since it was shown. Refresh before deciding.');
      if (W.refuse?.includes(path)) throw refused('The original changed. This proposal cannot be accepted or edited.');
      if (action === 'edit') { W.queue[at].proposals[0].edited_text = text; W.queue[at].revision += '-edited'; }
      else {
        const [item] = W.queue.splice(at, 1);
        const reading = item.proposals.find(p => p.id === proposal)!;
        if (W.readingRecord && action === 'accept') W.readingRecord[path] = {
          field: reading.field, text: reading.text, model: reading.model, provider: reading.provider ?? null,
          instructionVersion: reading.instruction_version, generatedAt: reading.generated_at, recognition: reading.recognition,
        };
        W.cover.kinds.image!.waitingBy![id]--;
      }
      return {saved:true}; },
    archiveItems: async (vault: string, offset?: number, tag?: string, kinds?: string[]) => processedRead
      ? processedRead(vault, offset, tag)
      : ORG ? orgArchive(tag, kinds) : { items: [], categories: [], nextOffset: null, unreadable: 0 },
    ...organiseFake,
    run: async (_vault: string, id: string, target?: string | {sampleRunId: string}) => {
      if (typeof target === 'string') calls.push(`resume:${id}:${target}`);
      const sampleRunId = typeof target === 'object' ? target.sampleRunId : undefined;
      calls.push(sampleRunId ? `run:${id}:page:${sampleRunId}` : `run:${id}`);
      return sampleRunId ? W.pageRunAnswer ?? run('running', 0, 1) : typeof target === 'string' ? run('running', 0, 1) : { cancelled: true as const };
    },
    pause: async (_vault: string, id: string) => { calls.push(`pause:${id}`); return run('paused', 47, 81); }, stop: async (_vault: string, id: string) => { calls.push(`stop:${id}`); return run('stopped', 47, 81); },
    failures: async (_vault: string, id: string, offset = 0, reason?: ReasonFilter) => { calls.push(`failures:${id}:${offset}${reason === undefined ? '' : `:${JSON.stringify(reason)}`}`);
      return { failures: failedOf(id).filter(item => reason === undefined || matches(item.reason, reason)).slice(offset, offset + 200) }; },
    failureReasons: async (_vault: string, id: string) => { calls.push(`failureReasons:${id}`); const counted = new Map<string | null, number>();
      for (const item of failedOf(id)) counted.set(item.reason, (counted.get(item.reason) ?? 0) + 1);
      return [...counted].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count); },
    // The task's outstanding failures: in this fixture, those of its last run.
    outstandingFailures: async (_vault: string, id: string, offset = 0, reason?: ReasonFilter) => { calls.push(`outstanding:${id}:${offset}${reason === undefined ? '' : `:${JSON.stringify(reason)}`}`);
      if (W.deferFailures) await new Promise<void>((resolve, reject) => { HELD.push({ resolve, reject }); });
      return { failures: failedOf(W.tasks.find(t => t.id === id)?.lastRun?.runId ?? '').filter(item => reason === undefined || matches(item.reason, reason)).slice(offset, offset + 200) }; },
    outstandingReasons: async (_vault: string, id: string) => { calls.push(`outstandingReasons:${id}`); const counted = new Map<string | null, number>();
      for (const item of failedOf(W.tasks.find(t => t.id === id)?.lastRun?.runId ?? '')) counted.set(item.reason, (counted.get(item.reason) ?? 0) + 1);
      return [...counted].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count); },
    retryItems: async () => { throw new Error('The fixture retries through the onRetry of the view, not the bridge.'); },
    status: async () => run('running', 1, 1),
    makeSearchable: async () => { calls.push('makeSearchable'); return { state: 'queued' }; },
    find: async (vaults: string[], request: FindRequest) => {
      if (EXPLORE) {
        calls.push(`find:${request.method ?? 'meaning'}:${(request.kinds ?? []).join('+')}:${vaults.length}`);
        return EXPLORE(vaults, request);
      }
      if (request.method === 'names') {
        calls.push('find:names');
        const names = FOUND.hits.filter(hit => hit.name.toLowerCase().includes(request.query?.toLowerCase() ?? ''));
        return { hits: names.map(hit => ({ ...hit, text: null, place: {} })), method: 'names',
          vaults: [{ vault_id: hex(1), searched: true, names: { checked: 1240, matched: names.length, incomplete: false } }] };
      }
      if (request.method !== 'words') return FOUND;
      calls.push('find:words');
      return WORDS;
    },
  },
  modelShelf: {
    list: async () => ({ models: structuredClone(W.offered), withheld: structuredClone(W.withheld), states: { lmstudio: W.lm }, services: structuredClone(W.services) }),
    addKey: async (service: string, key: string) => { calls.push(`addKey:${service}:${key.length}`); if (W.keyAnswer.ok) W.services.find(entry => entry.id === service)!.key = true; return W.keyAnswer; },
    removeKey: async (service: string) => { calls.push(`removeKey:${service}`); W.services.find(entry => entry.id === service)!.key = false; return { ok: true }; },
  },
} as unknown as typeof window.archiveDesktop;

window.mediawellModels = { action: async (action: string, id?: string) => { if (action !== 'list') calls.push(`${action}:${id}`); return { version: 's', models: structuredClone(W.models) } as never; } };

window.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
  const path = String(input).replace(/^\/api\//, '');
  if (path === 'desktop/state') return respond({ version: 's', models: W.models, settings: { inference_mode: 'local' }, job: { state: 'idle', queued: 0, completed: 0 } });
  if (path === 'desktop/settings') return respond({ detail: HISTORY_REFUSAL }, 409);
  const asked = path.match(/^desktop\/models\/(download|cancel|remove)$/);
  if (asked && asked[1] === 'remove' && removeFails) return respond({ detail: 'A job is running.' }, 409);
  if (asked) { const id = JSON.parse(String(options?.body)).id; calls.push(`${asked[1]}:${id}`); if (asked[1] === 'remove') W.models = W.models.map(m => m.id === id ? { ...m, status: 'absent' } : m); if (asked[1] === 'download') W.models = W.models.map(m => m.id === id ? { ...m, status: 'downloading', downloaded_bytes: 0 } : m); return respond({ version: 's', models: W.models }); }
  return respond({ detail: `Unimplemented synthetic fixture: ${path}` }, 404);
}) as typeof fetch;

// ---- fake session and browse ----
const vaultView = (id: number, name: string, localOnly = true) => ({ vaultId: hex(id), name, createdAt: '2026-10-01', lastOpenedAt: null, localOnly, record: { name: `${name} record`, displayPath: '~/r', disk: null, state: 'available' as const },
  folders: [{ folderId: hex(id * 10), name: 'Interviews', displayPath: '~/Interviews', disk: null, state: 'available' as const, location: { locationId: hex(id * 10 + 1) } }] });
let here = vaultView(1, 'Housing histories');
const others = [vaultView(2, 'AI talks 2026'), vaultView(3, 'Family photos')];
const sessionOf = (): VaultSession => { const state = { local: W.localOnly };
  return { available: true, vaults: [here, ...others], listError: '', reload: async () => null, current: { view: { ...here, localOnly: state.local }, searchable: true }, opening: null, error: '', clearError() {}, notes: [], say() {}, dismiss() {},
    enter: async () => true, leave() {}, addFolder: async () => {}, relocate: async () => {}, chooseRecord: async () => {}, rename: async () => true, removeVault: async () => true,
    setLocalOnly: async (value: boolean) => { calls.push(`setLocalOnly:${value}`); return value; } } as unknown as VaultSession; };
const item = (name: string, kind: string, folder = '') => ({ id: `${kind}-${name}`, name, kind, folder });
const browseOf = (): BrowseController => ({ state: { collections: { [hex(21)]: { items: [item('Notes.pdf', 'document'), item('Keynote.mp4', 'video')] }, [hex(11)]: { items: [item('Interview 12.mp3', 'audio', ''), item('Interview 7.mp3', 'audio'), item('Letter.pdf', 'document'), ...Array.from({ length: 1237 }, (_, n) => item(`Scan ${n}.jpg`, 'image'))] } }, selectedIds: [] as string[] },
  group: { key: 'g', focus: null }, toggle: (id: string) => { calls.push(`select:${id}`); } }) as unknown as BrowseController;
const shellOf = () => ({ bindings: { palette: '⌘⇧P', cheat: '⌘/' }, onPalette() {}, onCheat() {}, onSettings() {}, heading: createRef<HTMLHeadingElement>(), findInput: createRef<HTMLInputElement>() });

const hit = (id: string, name: string, vault: number, over: Record<string, unknown> = {}): FindHit => ({ id, vault_id: hex(vault), path: `${hex(10)}/${name}`, name, kind: 'audio' as const, text: 'we talked about attention and memory in the lecture', place: { start: 1122, end: 1180 }, score: 0.02, similarity: 0.5, ...over } as FindHit);
let FOUND: FindAnswer = { hits: [], vaults: [] };
let WORDS: FindAnswer = { hits: [], vaults: [], method: 'words' };
let FIND_COVER: Record<string, EmbedCover> = {};
const cover = (audio: [number, number], image: [number, number] = [0, 0]): EmbedCover => ({ kinds: { audio: { items: audio[0], embedded: audio[1], changed: 0, waiting: audio[0] - audio[1], places: 0, words: 0 }, image: { items: image[0], embedded: image[1], changed: 0, waiting: image[0] - image[1], places: 0, words: 0 } },
  total: { items: 0, embedded: 0, changed: 0, waiting: 0, places: 0, words: 0 }, removed: 0, compatible: true });
const line = (vault: number, items: number, over: Record<string, unknown> = {}) => ({ vault_id: hex(vault), searched: items > 0, kinds: items ? { audio: { items, places: items * 3 } } : {}, ...over });
function found(name: string): FindAnswer {
  if (name === 'find-all') return { hits: [hit('a#1', 'Interview 12.mp3', 1), hit('b#1', 'Keynote.mp4', 2, { kind: 'video', place: { start: 1267 } }), hit('c#1', 'Notes.pdf', 2, { kind: 'document', place: { page: 1 }, path: `${hex(20)}/Notes.pdf` })], vaults: [line(1, 806), line(2, 212), line(3, 0, { searched: false, message: 'This vault is not open, or its record folder is not connected.' })] };
  if (name === 'find-some') return { hits: [hit('a#1', 'Interview 12.mp3', 1)], vaults: [line(1, 806), line(3, 0)] };
  if (name === 'find-none') return { hits: [], vaults: [line(1, 806)] };
  return { hits: [hit('a#1', 'Interview 12.mp3', 1), hit('a#2', 'Interview 7.mp3', 1, { place: { start: 134 } })], vaults: [line(1, 806, { dropped: 1 })] };
}

function words(name: string): FindAnswer {
  const cover = { vault_id: hex(1), searched: true, words: { records: 12, fields: { 'record:description': 10, note: 3, tag: 0 }, places: 340, passages: 0 } };
  const hits = name === 'find-words-none' ? [] : [
    hit('p#record:description', 'Canal-01.jpg', 1, { kind: 'image', place: {}, text: 'A footbridge crosses a canal.', match: { source: 'record:description', offsets: [[2, 12]] } }),
    hit('i#at-750', 'Interview 12.mp3', 1, { place: { start: 750, end: 755 }, text: 'We walked over the Footbridge.', match: { source: 'place', offsets: [[19, 29]] } })];
  return { hits, vaults: [cover], method: 'words', terms: ['footbridge'] };
}

// ---- drawing ----
let offered: Command[] = [];
const PICTURE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 125"><rect width="240" height="125" fill="#dbe8dd"/><path d="M0 65L40 40 85 60 130 25 240 56V125H0" fill="#90afa3"/><path d="M38 92Q120 30 205 90" fill="none" stroke="#59645c" stroke-width="12"/></svg>')}`;
/** Opens another vault in the same window, as the vault switcher does: same screen, same model work, new vault. */
let switchVault: (() => void) | null = null;
function ModelsHarness(props: { onShelf: (id?: string) => void; onProcessing: () => void; start?: ProcessView }) {
  const work = useModelWork(here.vaultId);
  const [view, setView] = useState<ProcessView>(props.start ?? WORKLIST);
  const [, redraw] = useState(0);
  switchVault = () => { here = vaultView(2, 'Second vault'); setView(WORKLIST); redraw(n => n + 1); };
  const session = sessionOf();
  return <ModelsScreen session={session} shell={shellOf()} work={work} view={view} pictures={SAMPLE_PICTURES} onView={next => { calls.push(`view:${next.at}`); setView(next); }} itemsLine={`${W.emb.total.items.toLocaleString('en-GB')} items`}
    status={<VaultStatus session={session} work={work} onWork={setView} />} onVaults={() => {}} onNew={() => {}} onSwitch={() => {}} onOpenProcess={id => { calls.push(`openProcess:${id}`); }} onFiles={() => { calls.push('files'); }} onShelf={props.onShelf} onProcessing={props.onProcessing}
    onRetry={ask => { calls.push(`retry:${ask.taskId}:${ask.runId}:${ask.paths.map(path => path.split('/').pop()).join('+')}`); }}
    onCommands={list => { offered = list; }} original={path => { const name = path.split('/').pop()!; return { name, previewUrl: PICTURE, open: () => { calls.push(`open:${name}`); } }; }} onExplore={() => { calls.push('explore'); }} onExploreWords={() => { calls.push('explore:words'); }} />;
}
/** Explore as the third place of the vault: the same window location, place switch and vault status as the others. */
function ExploreHarness(props: Omit<Parameters<typeof FindScreen>[0], 'session' | 'status' | 'itemsLine' | 'onVaults' | 'onNew' | 'onSwitch' | 'onFiles' | 'onModels'>) {
  const work = useModelWork(here.vaultId);
  const session = sessionOf();
  return <FindScreen {...props} session={session} status={<VaultStatus session={session} work={work} onWork={() => {}} />} itemsLine={`${W.emb.total.items.toLocaleString('en-GB')} items`}
    onVaults={() => { calls.push('vaults'); }} onNew={() => {}} onSwitch={() => {}} onFiles={() => { calls.push('files'); }} onModels={() => { calls.push('models'); }} />;
}
function InferenceSettingsHarness() {
  const [panel, setPanel] = useState<string | null>('inference');
  const desktop = useArchiveDesktop(setPanel, async () => {});
  return <DesktopPanel desktop={desktop} panel={panel} setPanel={setPanel} recordings={[]} />;
}

let root: ReturnType<typeof createRoot> | null = null;
function draw(scene: string) {
  W = world(scene);
  PREPARE.jobs = []; PREPARE.listeners.clear(); PREPARE.slow = scene === 'task-prepare-running'; PREPARE.lose = null; PREPARE.outcome = null; PREPARE.unrecorded = false; PREPARE.pending = false; PREPARE.active = { kind: 'bundled-base', groups: ['base'], identity: null };
  here = vaultView(1, scene === 'process-mixed' ? 'Research archive' : scene.startsWith('process-') || scene.startsWith('failures-') || scene.startsWith('triage-') || scene.startsWith('task-') || scene.startsWith('blocker-') || scene.startsWith('compare-') || scene.startsWith('searchable-') || scene.startsWith('explore-') || scene.startsWith('organise-') ? 'My pics' : 'Housing histories');
  recognitionModels = [];
  window.mediawellModels.recognition = scene === 'models-read-text' ? (async (action: string, input?: {repo?: string; revision?: string; id?: string}) => {
    if (action !== 'list') calls.push(`recognition:${action}:${JSON.stringify(input)}`);
    if (action === 'inspect') return OCR_MODEL;
    if (refuseRecognitionChange && (action === 'download' || action === 'remove')) {
      throw new Error(HISTORY_REFUSAL);
    }
    if (action === 'download') recognitionModels = [{ ...OCR_MODEL, status: 'ready', packages_ready: true, downloaded_bytes: OCR_MODEL.size_bytes }];
    if (action === 'remove') recognitionModels = [];
    return { suggestions: [OCR_MODEL], models: structuredClone(recognitionModels) };
  }) as NonNullable<typeof window.mediawellModels.recognition> : undefined;
  window.mediawellModels.polyscriptor = scene === 'models-polyscriptor' ? (async (action: string, input?: object) => {
    if (action === 'list') return { connections: [] };
    calls.push(`engine-server:${action}:${JSON.stringify(input)}`);
    if (action === 'refresh' || (action === 'check' && (input as { label: string }).label === 'Offline desk')) {
      throw new Error('BrowseRefused: Polyscriptor could not be reached. Check that the server is running and try again.');
    }
    const models = (input as { label: string }).label === 'Unprepared desk' ? PS_INVENTORY.map(model => ({ ...model, ready: false })) : PS_INVENTORY;
    const checked = { ...input, has_key: false, models };
    return action === 'save' ? { ...checked, id: PS_CONNECTION } : checked;
  }) as NonNullable<typeof window.mediawellModels.polyscriptor> : undefined;
  let transkribus: { id: string; email: string; models: { id: string; name: string }[] } | null = null;
  window.mediawellModels.transkribus = scene.startsWith('models-transkribus') ? (async (action: string, input?: unknown) => {
    if (action === 'check') {
      const account = input as { email: string; modelIds: string[]; planConfirmed: boolean };
      calls.push('transkribus:check:' + account.modelIds.join(',') + ':' + account.planConfirmed);
      transkribus = { id: 'tr-' + '1'.repeat(32), email: account.email, models: [{ id: '579509', name: 'Text Titan II' }] };
      return transkribus;
    }
    if (action === 'save') calls.push('transkribus:save:' + input);
    return { enabled: scene === 'models-transkribus', connection: action === 'save' ? transkribus : null };
  }) as NonNullable<typeof window.mediawellModels.transkribus> : undefined;
  offered = [];
  FOUND = found(scene);
  WORDS = words(scene);
  EXPLORE = scene.startsWith('explore-') ? exploreFind(scene) : null;
  ORG = scene.startsWith('organise-') || scene === 'explore-gallery' ? orgWorld(scene) : null;
  if (ORG && scene !== 'organise-empty') W.tasks.push(task('Suggest categories', ['image'], GEN, { output: { kind: 'tags', field: 'tags' } }));
  FIND_COVER = scene.startsWith('explore-') ? { [hex(1)]: EXPLORE_COVER } : !scene.startsWith('find-') ? {} : { [hex(1)]: cover([1240, 806], [100, 10]), [hex(2)]: cover([212, 212]), [hex(3)]: cover([8312, 0]) };
  if (scene === 'find-all') FIND_COVER[hex(2)] = cover([300, 212]);
  root?.unmount();
  document.getElementById('root')!.innerHTML = '';
  root = createRoot(document.getElementById('root')!);
  const wrap = (child: React.ReactNode) => root!.render(<div className="mw-app mw-view-folder" style={{ height: '100vh' }}>{child}</div>);
  if (scene === 'sample-offer-locations') {
    const offers = [
      ['primary', 'Primary reader', 'unreported'],
      ['local', 'Local reader', 'this-mac'],
      ['remote', 'Remote reader', 'leaves-this-mac'],
      ['unknown', 'Another reader', 'unreported'],
    ].map<OfferedModel>(([id, name, runs]) => ({
      source: 'fixture', id, name, runs, provider: 'Fixture desk', reads: ['image'], issue: null,
    }));
    wrap(<RecognitionSample sample={null} target={SAMPLE_PICTURES[0]} primary={offers[0]} offers={offers}
      selected={null} busy={false} pending={false} declinedModel={null} error=""
      choose={() => {}} compare={() => {}} back={() => {}} stop={() => {}} run={() => {}} />);
  }
  else if (scene.startsWith('triage-')) wrap(<ModelsHarness start={{ at: 'triage', taskId: scene.startsWith('triage-reading-') ? 'read-pictures' : 'describe-pictures' }} onShelf={() => {}} onProcessing={() => {}} />);
  else if (scene.startsWith('failures-')) wrap(<ModelsHarness start={{ at: 'failures', taskId: 'describe-pictures', ...(scene === 'failures-run' ? { runId: 'run1' } : {}) }} onShelf={() => {}} onProcessing={() => {}} />);
  else if (scene === 'inference-history-refusal') root.render(<InferenceSettingsHarness />);
  else if (scene.startsWith('models-')) root.render(<><style>{settingsStyles}</style><ModelsSettingsPage /></>);
  else if (scene.startsWith('searchable-')) wrap(<ModelsHarness start={{ at: 'searchable' }} onShelf={() => {}} onProcessing={() => {}} />);
  else if (ORG) wrap(<ExploreHarness browse={exploreBrowse()} shell={shellOf()} initial="" onOpenHere={it => { calls.push(`openHere:${it.name}`); }} onOpenElsewhere={() => {}}
    onMakeSearchable={() => { calls.push('makeSearchable?'); }} onReviewCategories={id => { calls.push(`triage:${id}`); }} />);
  else if (scene.startsWith('explore-')) wrap(<ExploreHarness browse={exploreBrowse()} shell={shellOf()} initial={scene === 'explore-processed' ? '' : scene === 'explore-names' ? 'canal' : scene === 'explore-none' ? 'zeppelin' : 'bridge'}
    initialMethod={scene === 'explore-words' ? 'words' : scene === 'explore-names' ? 'names' : 'meaning'} onOpenHere={(it, h) => { calls.push(`openHere:${it.name}`); }} onOpenElsewhere={(id, h) => { calls.push(`openElsewhere:${h.name}`); }} onMakeSearchable={() => { calls.push('makeSearchable?'); }} />);
  else if (scene.startsWith('work-') || scene.startsWith('process-') || scene.startsWith('blocker-') || scene.startsWith('task-') || scene.startsWith('compare-')) wrap(<ModelsHarness start={scene.startsWith('blocker-') ? { at: 'blocker' } : ['task-read-text-withheld', 'task-read-text-removed'].includes(scene) ? { at: 'task', taskId: 'read-the-notices' } : scene === 'task-waiting' ? { at: 'task', taskId: 'describe-pictures' } : ['task-read-text', 'task-read-text-retry', 'task-read-text-one-model'].includes(scene) ? { at: 'task' } : scene.startsWith('task-') ? { at: 'task', starter: 'describe' } : scene.startsWith('compare-') ? { at: 'compare', taskId: 'describe-pictures', runId: 'sample-one' } : undefined} onShelf={id => { calls.push(`shelf:${id ?? ''}`); }} onProcessing={() => { calls.push('processing'); }} />);
  else if (scene.startsWith('shelf-')) wrap(<ShelfScreen shell={shellOf()} focusId={null} onBack={() => { calls.push('back'); }} onProcessing={() => { calls.push('processing'); }} />);
  else wrap(<ExploreHarness browse={browseOf()} shell={shellOf()} initial={scene === 'find-this' ? 'interview' : 'attention and memory'} onOpenHere={(it, h) => { calls.push(`openHere:${it.name}:${h?.place.start ?? h?.place.page ?? ''}`); }}
    onOpenElsewhere={(id, h) => { calls.push(`openElsewhere:${id.slice(-1)}:${h.name}`); }} onMakeSearchable={() => { calls.push('makeSearchable?'); }} />);
}

// ---- checks ----
const chips = () => [...document.querySelectorAll('[data-failures] .chip')].map(b => (b.textContent ?? '').replace(/\s+/g, ' ').trim());
const chip = async (label: string) => { const b = [...document.querySelectorAll<HTMLButtonElement>('[data-failures] .chip')].find(entry => entry.textContent?.replace(/\s+/g, ' ').trim().startsWith(label)); if (!b) throw new Error(`no chip ${label}`); b.click(); await delay(80); };
const failureRows = () => [...document.querySelectorAll('[data-failure-row]')].map(li => (li.textContent ?? '').replace(/\s+/g, ' '));
const tickFailed = async (name: string) => { const li = [...document.querySelectorAll('[data-failure-row]')].find(entry => entry.querySelector('b')?.textContent === name); li?.querySelector<HTMLInputElement>('input')!.click(); await delay(40); };
const retryLine = () => (document.querySelector('[data-retry-count]')?.textContent ?? '').trim();
const reviewButton = () => document.querySelector<HTMLButtonElement>('[data-retry-confirm]')!;
const text = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');
const buttons = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].filter(b => (b.textContent ?? '').trim() === label || b.getAttribute('aria-label') === label);
const click = async (label: string, nth = 0) => { const b = buttons(label)[nth]; if (!b) throw new Error(`no button ${label}`); b.click(); await delay(60); };
const until = async (test: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (test()) return true; await delay(40); } return test(); };
const failures: string[] = [];
const check = (ok: boolean, what: string) => { if (!ok) failures.push(what); };
/** The media filter of Explore, as a person changes it. */
const media = async (value: string) => { const el = document.querySelector<HTMLSelectElement>('select[aria-label="Media"]')!; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value); el.dispatchEvent(new Event('change', { bubbles: true })); await delay(80); };
const setValue = (el: HTMLInputElement, value: string) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); };

async function checks() {
  {
    // Earlier readings: each row says only the dates the record holds, and names the ones it does not.
    const made = (completed_at: string, more: Partial<EarlierReading['recognition']> = {}): EarlierReading['recognition'] =>
      ({ model_name: 'Ukrainian hands', model_id: 'uk', connection_label: 'Second desk', engine: 'Engine', completed_at, destination: 'http://10.0.0.12:8766', method: 'engine', ...more });
    const rows: EarlierReading[] = [
      { text: 'Saturday market\nOld quay', acceptedAt: '2026-11-26T12:00:00Z', replacedAt: '2026-11-27T12:00:00Z', recognition: made('2026-11-25T12:00:00Z') },
      { text: 'Read only', acceptedAt: null, replacedAt: '2026-11-26T12:00:00Z', recognition: made('2026-11-24T12:00:00Z', { model_name: 'LightOnOCR 2', connection_label: '', destination: 'This Mac' }) },
      { text: '', acceptedAt: null, replacedAt: null, recognition: made('2026-11-21T12:00:00Z', { model_name: 'Qwen2.5-VL 3B', connection_label: '', destination: '' }) },
      { text: 'Gone', acceptedAt: '2026-11-20T12:00:00Z', replacedAt: null, recognition: made('2026-11-19T12:00:00Z', { unavailable: true }) },
      { text: 'Imported', acceptedAt: null, replacedAt: '2026-11-19T12:00:00Z', recognition: made('2026-11-18T12:00:00Z', { method: 'page_xml_import' }) },
      { text: 'No dates', acceptedAt: null, replacedAt: null, recognition: made('not a date') },
    ];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    flushSync(() => root.render(<EarlierReadings earlier={rows} more={1} />));
    const lines = [...host.querySelectorAll('.rp-earlier-row summary')].map(row => [row.querySelector('b')?.textContent, row.querySelector('span')?.textContent]);
    check(JSON.stringify(lines) === JSON.stringify([
      ['Accepted 26 Nov 2026 · replaced 27 Nov 2026', 'Ukrainian hands · Second desk'],
      ['Read 24 Nov 2026 · replaced 26 Nov 2026', 'LightOnOCR 2 · this Mac · acceptance date not recorded'],
      ['Read 21 Nov 2026', 'Qwen2.5-VL 3B · this Mac · acceptance and replacement dates not recorded'],
      ['Accepted 20 Nov 2026', 'Ukrainian hands · Second desk · replacement date not recorded'],
      ['Imported 18 Nov 2026 · replaced 19 Nov 2026', 'PAGE XML file, imported · acceptance date not recorded'],
      ['Earlier reading', 'Ukrainian hands · Second desk · dates not recorded'],
    ]), `Earlier reading rows say only the recorded dates: ${JSON.stringify(lines)}`);
    const earlier = host.querySelector<HTMLDetailsElement>('.rp-earlier');
    check(earlier?.querySelector('summary')?.textContent === 'Earlier readings (7)' && earlier.open === false &&
      [...host.querySelectorAll<HTMLDetailsElement>('.rp-earlier-row')].every(row => !row.open), 'Earlier readings start closed and count the older ones');
    const texts = [...host.querySelectorAll('.rp-earlier-text')].map(node => node.textContent);
    check(texts[0] === 'Saturday market\nOld quay' && texts[2] === 'No text found' && texts[3] === 'This reading is unavailable.', 'Earlier texts are plain, empty and unavailable readings say so');
    const notes = [...host.querySelectorAll('.rp-earlier > p.small')].map(node => node.textContent);
    check(JSON.stringify(notes) === JSON.stringify(['Read only. Search uses the accepted reading above.', '1 older reading is kept in the record folder.',
      'Readings accepted before MultiWell recorded acceptance dates show the date they were read instead.']), 'Earlier readings explain search, older readings and missing dates');
    check(!host.querySelector('.rp-earlier button'), 'Earlier readings offer no buttons');
    flushSync(() => root.render(<EarlierReadings earlier={rows.slice(0, 1)} more={3} />));
    check([...host.querySelectorAll('.rp-earlier > p.small')].map(node => node.textContent).join('|') === 'Read only. Search uses the accepted reading above.|3 older readings are kept in the record folder.',
      'Dated readings need no note about missing dates');
    const provenance = (acceptedAt?: string | null) => {
      flushSync(() => root.render(<RecognitionProvenance value={{ ...made('2026-11-27T12:00:00Z'), model_version: null, instruction_revision: '' }} acceptedAt={acceptedAt} earlier={[]} />));
      return [...host.querySelectorAll('.rp-facts:first-child dt')].map(node => node.textContent).join(',');
    };
    check(provenance('2026-11-27T12:00:00Z') === 'Model,Connection,Where it ran,Read on,Accepted on' && host.textContent?.includes('27 Nov 2026') === true && !host.querySelector('.rp-earlier'),
      'An accepted reading with its date shows Accepted on, and no empty Earlier readings');
    check(provenance(null) === 'Model,Connection,Where it ran,Read on', 'Without a recorded date, Accepted on is left out');
    root.unmount();
    host.remove();
  }
  {
    const offer = (source: string, runs: string, label?: string) => ({ source, id: 'm', name: 'M', reads: ['image'], runs, provider: label ? null : 'Provider', issue: null,
      ...(label ? { recognition_connection: { id: 'c', label, engine: 'E', material: [], scripts: [] } } : {}) }) as unknown as OfferedModel;
    const rows: [Parameters<typeof whatRunDoes>[0], OfferedModel, string | null][] = [
      ['keeps', offer('transkribus', 'leaves-this-mac', 'Transkribus'), 'Run on this page puts this reading in Review results. The page is not sent to Transkribus again and no more credits are used.'],
      ['keeps', offer('polyscriptor', 'leaves-this-mac', 'Lab server'), 'Run on this page puts this reading in Review results. The page is not sent to Lab server again.'],
      ['keeps', offer('mlx-recognition', 'this-mac'), 'Run on this page puts this reading in Review results. The page is not read again.'],
      ['sends', offer('polyscriptor', 'leaves-this-mac', 'Lab server'), 'Run on this page sends this page to Lab server again and reads it afresh. You are asked before it is sent. The new reading may differ from the one above.'],
      ['sends', offer('openai', 'leaves-this-mac'), 'Run on this page sends this page to Provider again and reads it afresh. You are asked before it is sent. The new reading may differ from the one above.'],
      ['reads', offer('mlx-recognition', 'this-mac'), 'Run on this page reads the page again on this Mac. Nothing is sent. The new reading may differ from the one above.'],
      ['waiting', offer('transkribus', 'leaves-this-mac', 'Transkribus'), 'A reading of this page is already waiting in Review results, so Run on this page does not read it again.'],
      [null, offer('polyscriptor', 'leaves-this-mac', 'Lab server'), null],
      [undefined, offer('polyscriptor', 'leaves-this-mac', 'Lab server'), null],
    ];
    for (const [kind, model, words] of rows) check(whatRunDoes(kind, model) === words, `Sample footer for ${kind} on ${model.source}`);
  }
  const scene = async (name: string, ready: string) => { calls.length = 0; sampled.length = 0; edits.length = 0; draw(name); check(await until(() => text().includes(ready)), `${name}: never showed "${ready}"`); if(name.startsWith('work-') || name.startsWith('process-')) check(await until(()=>!!document.querySelector('.pt-row button:not(:disabled)')),`${name}: task coverage did not load`); };
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-outcome="${id}"]`);
  const rowText = (id: string) => (row(id)?.textContent ?? '').replace(/\s+/g, ' ');
  const act = async (id: string, label: string) => { const b = [...(row(id)?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(entry => entry.textContent === label); if (!b) throw new Error(`no ${label} on ${id}`); b.click(); await delay(100); };
  const status = () => (document.querySelector('.aw-status-l')?.textContent ?? '').replace(/\s+/g, ' ');
  await scene('models-transkribus-off', 'Transkribus is not available in this version of MultiWell yet.');
  check(buttons('Add Transkribus…').length === 0, 'Live access is off by default');
  await scene('models-transkribus', 'Add Transkribus');
  await click('Add Transkribus…');
  const recognitionApi = document.querySelector('[data-purpose="recognition-apis"]')!;
  check(buttons('Sign in and check access')[0].disabled, 'Account plan confirmation is required before sign-in');
  setValue(recognitionApi.querySelector('input[type="email"]')!, 'fixture@example.invalid');
  setValue(recognitionApi.querySelector('input[type="password"]')!, 'synthetic-fixture');
  recognitionApi.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  await delay(60);
  await click('Sign in and check access');
  check(text().includes('Text Titan II') && calls.includes('transkribus:check:579509:true') &&
    !calls.some(call => call.startsWith('transkribus:save:')), 'Sign-in shows the checked model and awaits Save connection');
  await click('Save connection');
  check(text().includes('Session saved in macOS Keychain') && calls.includes('transkribus:save:tr-' + '1'.repeat(32)),
    'Saving the checked connection shows the READ-COOP account');

  await scene('models-polyscriptor', 'Add engine server');
  await click('Add engine server…');
  const engineSection = document.querySelector('[data-purpose="engine-servers"]')!;
  const engineForm = engineSection.querySelector('.mw-recognition-add')!;
  const fieldBounds = [...engineForm.querySelectorAll('label')].map(label => label.getBoundingClientRect());
  check(fieldBounds.length === 3 && fieldBounds.every(rect => rect.width >= 300) &&
    new Set(fieldBounds.map(rect => rect.top)).size === 3, 'Engine server labels are full-width and stacked in Settings');
  check(!engineForm.querySelector('select') && engineForm.textContent?.includes(
    'MultiWell asks you before every send to this server, including when the address is on this Mac. A vault set to Local only cannot use it.') === true,
    'The standing notice explains the send rule inside the form');
  const nameInput = engineForm.querySelector('input')!;
  check(nameInput.value === '' && nameInput.placeholder === 'For example: Polyscriptor on my desk' &&
    buttons('Check connection')[0].disabled && buttons('Save connection')[0].disabled,
    'Engine server needs a name and a check before saving');
  setValue(nameInput, 'Offline desk');
  await click('Check connection');
  const refusal = engineForm.querySelector('[role="alert"]');
  check(refusal?.textContent === 'Polyscriptor could not be reached. Check that the server is running and try again.' &&
    refusal.getBoundingClientRect().top >= buttons('Save connection')[0].getBoundingClientRect().bottom &&
    buttons('Save connection')[0].disabled, 'Check refusal appears below the form actions');
  setValue(nameInput, 'Unprepared desk');
  await click('Check connection');
  check(engineForm.querySelector('[role="status"]')?.textContent ===
    'Connected, but no model is ready. Prepare a model that reads full pages on the server, then check again.' &&
    buttons('Save connection')[0].disabled, 'A server with only unready models cannot be saved from the form');
  setValue(nameInput, 'Reading desk');
  await click('Check connection');
  check(engineForm.querySelector('[role="status"]')?.textContent === 'Connected. 1 model is ready on this server.' &&
    engineForm.textContent?.includes('CRNN-CTC · checkpoint-1 · reads full pages · handwriting · Cyrillic · Ready') === true,
    'Check shows the offered model and readiness');
  check(buttons('Check again').length === 1 && !buttons('Save connection')[0].disabled &&
    getComputedStyle(buttons('Save connection')[0]).backgroundColor !== getComputedStyle(buttons('Check again')[0]).backgroundColor,
    'Saving becomes the primary action after a successful check');
  await click('Save connection');
  const savedServer = engineSection.querySelector('article')!;
  check(savedServer.querySelector('small')?.textContent === 'Polyscriptor · http://127.0.0.1:8766 · asks before every send' &&
    calls.some(call => call.startsWith('engine-server:save:') &&
    call.includes('Reading desk') && call.includes('127.0.0.1:8766') && !call.includes('"local"')),
    'The saved row explains the page permission rule and the form still sends local: false');
  await click('Check connection');
  check(!!savedServer.querySelector('[role="alert"]') && !engineSection.querySelector(':scope > [role="alert"]'),
    'A saved server check refusal belongs to that row');

  await scene('sample-offer-locations', 'Choose a model to read the same page.');
  const optionLabels = [...document.querySelectorAll('.pt-recognition-controls option')].map(option => option.textContent?.trim());
  check(optionLabels.join('|') === 'Local reader · Fixture desk · this Mac|Remote reader · Fixture desk · leaves this Mac|Another reader · Fixture desk',
    'Compare with shows a place only when the offer reports one');
  check(document.querySelector('[aria-labelledby="sample-candidate-A"] .small')?.textContent === 'Fixture desk',
    'Reading A leaves an unreported place unspecified');

  await scene('inference-history-refusal', 'Save inference settings');
  await click('Save inference settings');
  check(document.querySelector('[role="alert"]')?.textContent?.includes(HISTORY_REFUSAL) === true,
    'Inference Settings shows the full history refusal and recovery text');

  await scene('models-read-text', 'Add local Read text model');
  await click('Add local Read text model…');
  await click('Check size and licence');
  check(text().includes('715,000,000 bytes') && text().includes('Apache-2.0') && text().includes(OCR_REVISION), 'Read text Settings shows size, licence and pinned revision before download');
  check(!calls.some(c => c.startsWith('recognition:download')), 'Reading public model metadata did not start a download');
  refuseRecognitionChange = true;
  await click('Download model');
  const recognitionSection = document.querySelector('[data-purpose="read-text"]')!;
  const recognitionAlert = () => recognitionSection.querySelector('[role="alert"]')?.textContent;
  check(recognitionAlert() === HISTORY_REFUSAL, 'Read text add shows the full history refusal and recovery text');
  refuseRecognitionChange = false;
  await click('Download model');
  check(calls.includes(`recognition:download:${JSON.stringify({ repo: OCR_MODEL.repo, revision: OCR_REVISION })}`), 'Read text Settings sends the reviewed pin on download');
  (recognitionSection.querySelector('article button') as HTMLButtonElement).click();
  await delay(60);
  refuseRecognitionChange = true;
  await click('Remove model');
  check(recognitionAlert() === HISTORY_REFUSAL, 'Read text remove shows the full history refusal and recovery text');
  refuseRecognitionChange = false;
  await click('Remove model');
  check(calls.includes(`recognition:remove:${JSON.stringify({ id: OCR.id })}`), 'Read text Settings removes the selected local model on confirmation');

  const select = (element: HTMLSelectElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('change', { bubbles: true }));
  };
  await scene('task-read-text-withheld', 'This task cannot run while this vault is Local only.');
  check(text().includes('Choose a model on this Mac above'), 'The Local only notice points to the model list above');
  check([...document.querySelectorAll('select option')].some(option => (option as HTMLOptionElement).disabled &&
    option.textContent?.includes('Reading desk · leaves this Mac — not offered while this vault is Local only')),
    'Withheld connection appears only as a disabled option');
  await scene('task-read-text-removed', "This task's model is no longer offered");
  check(text().includes('Choose another model above.'), 'The removed connection notice points to the model list above');
  await scene('process-read-text-withheld', 'Church Slavonic · Reading desk · leaves this Mac · not offered while this vault is Local only');
  check(!text().includes(PS_CONNECTION), 'Worklist uses saved display names, without the model identifier');
  await scene('task-read-text-none', 'Define the work');
  select(document.querySelector<HTMLSelectElement>('.pt-task-main select')!, 'read_text');
  check(await until(() => !!document.querySelector('[data-requirement]') && buttons('Open Models in Settings…').some(button => !button.disabled)),
    'No available recognition models gives a Settings action');
  await scene('task-polyscriptor', 'Define the work');
  select(document.querySelector<HTMLSelectElement>('.pt-task-main select')!, 'read_text');
  check(await until(() => document.querySelectorAll('.pt-task-needs select').length === 2), 'Read text offers a connection before the engine model');
  const [connection, model] = [...document.querySelectorAll<HTMLSelectElement>('.pt-task-needs select')];
  select(connection, PS_CONNECTION);
  await delay(60);
  select(model, `${PS_MODEL.source}:${PS_MODEL.id}`);
  await delay(60);
  check(text().includes('Reads full pages · handwriting · Cyrillic'), 'The chosen model shows its declared capabilities');
  await click('Save for later');
  check(W.tasks.some(task => task.output.kind === 'read_text' && task.model.source === PS_MODEL.source && task.model.id === PS_MODEL.id),
    'The saved task carries the exact Polyscriptor model reference');

  await scene('task-remote-read-text', 'Define the work');
  select(document.querySelector<HTMLSelectElement>('.pt-task-main select')!, 'read_text');
  check(await until(() => text().includes('OpenAI · leaves this Mac')), 'Read text labels the external vision connection');
  const [remoteConnection, remoteModel] = [...document.querySelectorAll<HTMLSelectElement>('.pt-task-needs select')];
  select(remoteConnection, 'openai');
  await delay(60);
  select(remoteModel, 'openai:gpt-4o-mini');
  await delay(60);
  await click('Save for later');
  check(W.tasks.some(task => task.output.kind === 'read_text' && task.model.source === 'openai'),
    'An eligible external vision model can be saved for Read text');

  await scene('task-read-text', 'Define the work');
  await until(() => document.querySelectorAll('.pt-task-needs select option').length > 1);
  select(document.querySelector<HTMLSelectElement>('.pt-task-main select')!, 'read_text');
  await delay(60);
  check(!document.querySelector('[data-requirement]') && text().includes('Choose a model to try a sample or save the task.') &&
    buttons('Run on 65 pictures')[0]?.disabled === true, 'Available models prompt for a choice without a setup warning');
  select(document.querySelector<HTMLSelectElement>('.pt-task-needs label:first-of-type select')!, 'local');
  await delay(60);
  const recognitionOffers = document.querySelector<HTMLSelectElement>('.pt-task-needs label:last-of-type select')!;
  check([...recognitionOffers.options].filter(option => !option.disabled).map(option => option.value).join() === `${OCR.source}:${OCR.id}`, 'The Read text picker lists only offers for Read text that run on this Mac');
  select(recognitionOffers, `${OCR.source}:${OCR.id}`);
  const scopePicker = [...document.querySelectorAll<HTMLSelectElement>('.pt-task-main select')].find(node => node.labels?.[0].textContent?.startsWith('Works on'))!;
  select(scopePicker, 'both');
  const picturePicker = [...document.querySelectorAll<HTMLSelectElement>('.pt-task-main select')].find(node => node.labels?.[0].textContent?.startsWith('Try the sample on'))!;
  check(picturePicker.value === SAMPLE_PICTURES[0].path, 'Read text shows the first picture as the default');
  select(picturePicker, SAMPLE_PICTURES[1].path);
  await delay(60);
  await click(buttons('Try on a sample').length ? 'Try on a sample' : 'Try on one picture');
  const chosenScope = W.tasks.find(task => task.output.kind === 'read_text')?.scope;
  check(chosenScope?.type === 'kind' && JSON.stringify(chosenScope.kinds) === JSON.stringify(['image', 'pdf']) && sampleTargets.at(-1)?.path === SAMPLE_PICTURES[1].path, 'Trying a chosen picture retains the task’s mixed scope');
  const comparison = () => document.querySelector('[aria-label="Try on a sample"]');
  const readyToCompare = await until(() => !!comparison()?.querySelector('img') && buttons('Use this model for the task').length === 1);
  check(readyToCompare, 'Comparison presents the source and Reading A alongside Reading B');
  check(comparison()?.querySelector('select option')?.textContent?.trim() === 'Church Slavonic · Reading desk · this Mac',
    'Compare with shows the model, connection and place');
  check(comparison()?.textContent?.includes('second.jpg') === true, 'Comparison identifies the selected picture');
  check(comparison()?.textContent?.includes('<b>Amber lighthouse</b>\nPaper boat') === true && !comparison()?.querySelector('p b'),
    'Comparison preserves literal model text and line breaks');
  check(buttons('Accept reading').length === 0 && !calls.some(call => call.startsWith('acceptSample:')), 'Comparison offers no direct acceptance');
  if (readyToCompare) {
    await click('Read with this model');
    check(await until(() => buttons('Use this model for the task').length === 2), 'Both completed readings can be selected');
    check(comparison()?.textContent?.includes('First line\nSecond line') === true && comparison()?.textContent?.includes('Reading desk · this Mac') === true,
      'A reading with no geometry shows its text and connection');
    check(!comparison()?.querySelector('.pt-recognition-controls'),
      'With every offered model read, Reading B offers no empty list of other models');
    buttons('Use this model for the task')[1].click();
    await delay(0);
    const chosenAtOnce = { words: comparison()?.textContent?.includes('This task will use Church Slavonic.') === true,
      run: buttons('Run on this page')[0]?.disabled === false, pressed: buttons('Use this model for the task')[1].getAttribute('aria-pressed') === 'true' };
    check(chosenAtOnce.words && chosenAtOnce.run && chosenAtOnce.pressed, `Choosing Reading B shows the choice and enables Run at once ${JSON.stringify(chosenAtOnce)}`);
    await delay(60);
    check(comparison()?.textContent?.includes('This task will use Church Slavonic.') === true, 'The comparison identifies the chosen model');
    check(!comparison()?.querySelector('.pt-recognition-footer-words p'), 'A reading the engine has not described adds no second line to the footer');
    await click('Back to task');
    check([...document.querySelectorAll<HTMLSelectElement>('.pt-task-needs select')].some(node => node.value === `${PS_MODEL.source}:${PS_MODEL.id}`),
      'Returning to the task lifts the chosen model into its form');
    check(text().includes('This task now uses Church Slavonic. Not saved yet.'), 'The draft reports the chosen model');
    await click('Save for later');
    check(edits.at(-1)?.changes.model?.id === PS_MODEL.id, 'Saving the task carries the chosen model reference');
  }

  await scene('task-read-text', 'Define the work');
  select(document.querySelector<HTMLSelectElement>('.pt-task-main select')!, 'read_text');
  await delay(60);
  select(document.querySelector<HTMLSelectElement>('.pt-task-needs label:first-of-type select')!, 'local');
  await delay(60);
  select(document.querySelector<HTMLSelectElement>('.pt-task-needs label:last-of-type select')!, `${OCR.source}:${OCR.id}`);
  const mixed = [...document.querySelectorAll<HTMLSelectElement>('.pt-task-main select')].find(node => node.labels?.[0].textContent?.startsWith('Works on'))!;
  select(mixed, 'both');
  const pdfPicker = [...document.querySelectorAll<HTMLSelectElement>('.pt-task-main select')].find(node => node.labels?.[0].textContent?.startsWith('Try the sample on'))!;
  select(pdfPicker, SAMPLE_PICTURES[2].path);
  await delay(60);
  await click(buttons('Try on a sample').length ? 'Try on a sample' : 'Try on one PDF page');
  check(sampleTargets.at(-1)?.path === SAMPLE_PICTURES[2].path && sampleTargets.at(-1)?.page === 1, 'Trying a PDF submits one page separately from the saved scope');
  if (await until(() => buttons('Use this model for the task').length > 0)) {
    W.secondReadingFails = true;
    await click('Read with this model');
    check(await until(() => comparison()?.textContent?.includes('The model timed out.') === true), 'The failed reading is confined to its own panel');
    check(comparison()?.textContent?.includes('Amber lighthouse') === true && buttons('Use this model for the task').length === 1, 'Reading A can still be used after Reading B times out');
    W.secondReadingFails = false;
    W.declineSecondReading = true;
    await click('Try again');
    check(await until(() => text().includes('Not sent. You said no to sending this page to Reading desk.') &&
      buttons('Ask again').some(button => !button.disabled)), 'Declining a send settles Reading B and offers Ask again');
    check(buttons('Stop').length === 0, 'No Stop control remains after declining the send');
    W.declineSecondReading = false;
    W.timeOutSecondReading = true;
    await click('Ask again');
    check(await until(() => comparison()?.textContent?.includes(PAGE_QUESTION_TIMEOUT) === true &&
      buttons('Ask again').some(button => !button.disabled)), 'A timed-out comparison question offers Ask again');
    W.timeOutSecondReading = false;
    // Baseline offers Try again. Continue the fixture to exercise page-run recovery too.
    await click(buttons('Ask again').length ? 'Ask again' : 'Try again');
    check(await until(() => buttons('Use this model for the task').length === 2), 'Reading B can be tried again without losing Reading A');
    await click('Use this model for the task');
    W.pageRunAnswer = { runId: 'ended-page', state: 'stopped', reason: PAGE_QUESTION_TIMEOUT, cancelled: true, timedOut: true };
    await click('Run on this page');
    check(await until(() => comparison()?.textContent?.includes(PAGE_QUESTION_TIMEOUT) === true &&
      buttons('Ask again').some(button => !button.disabled)), 'A timed-out page run offers Ask again');
    W.pageRunAnswer = { runId: 'paused-page', state: 'paused', reason: `${PAGE_QUESTION_TIMEOUT} ${KEPT_PAGE}`,
      cancelled: true, timedOut: true };
    await click(buttons('Ask again').length ? 'Ask again' : 'Run on this page');
    check(await until(() => comparison()?.textContent?.includes(KEPT_PAGE) === true &&
      buttons('Resume').some(button => !button.disabled)) && buttons('Ask again').length === 0,
      'A paused page run with a known job offers Resume');
    W.pageRunAnswer = undefined;
    await click(buttons('Resume').length ? 'Resume' : 'Run on this page');
    check(calls.includes('resume:new-task:paused-page') && calls.includes('view:running'), 'Resume uses the same page run');
    check(calls.includes('run:new-task:page:sample-one'), 'Run on this page uses the queue with the sample page');
  } else {
    check(false, 'The comparison offers the PDF reading and can queue the chosen model on that page');
  }
  await scene('task-read-text-one-model', 'Define the work');
  select(document.querySelector<HTMLSelectElement>('.pt-task-main select')!, 'read_text');
  await delay(60);
  select(document.querySelector<HTMLSelectElement>('.pt-task-needs label:first-of-type select')!, 'local');
  await delay(60);
  select(document.querySelector<HTMLSelectElement>('.pt-task-needs label:last-of-type select')!, `${OCR.source}:${OCR.id}`);
  await delay(60);
  await click('Try on a sample');
  check(await until(() => comparison()?.textContent?.includes('Add another Read text model in Settings to compare.') === true),
    'Reading B says what to add when there is no second model');
  check(!comparison()?.querySelector('.pt-recognition-controls'), 'With no second model, Reading B offers no empty list');
  await scene('task-read-text-retry', 'Define the work');
  select(document.querySelector<HTMLSelectElement>('.pt-task-main select')!, 'read_text');
  await delay(60);
  select(document.querySelector<HTMLSelectElement>('.pt-task-needs label:first-of-type select')!, 'local');
  await delay(60);
  select(document.querySelector<HTMLSelectElement>('.pt-task-needs label:last-of-type select')!, `${OCR.source}:${OCR.id}`);
  await delay(60);
  await click('Try on a sample');
  check(await until(() => text().includes('The first reader could not read this page.') &&
    buttons('Try again').some(button => !button.disabled)), 'Failed Reading A offers Try again in its panel');
  await click('Try again');
  check(await until(() => comparison()?.textContent?.includes('Amber lighthouse') === true), 'Retrying Reading A keeps its sample view');
  await click('Read with this model');
  check(await until(() => buttons('Use this model for the task').length === 2), 'The second reading is ready to choose');
  await click('Use this model for the task', 1);
  select(document.querySelector<HTMLSelectElement>('.pt-recognition-controls select')!,
    JSON.stringify([PS_ALTERNATIVE.source, PS_ALTERNATIVE.id]));
  await delay(60);
  await click('Read with this model');
  check(await until(() => comparison()?.textContent?.includes('Third reader’s words') === true &&
    comparison()?.textContent?.includes('Choose the model this task should use.') === true),
    'Replacing the chosen Reading B clears the choice and shows only the new Reading B');
  check(comparison()?.textContent?.includes('Amber lighthouse') === true && buttons('Run on this page')[0]?.disabled === true,
    'Replacing Reading B keeps Reading A and requires a new choice');
  check(sampled.at(-1)?.length === 1 && JSON.stringify(sampled.at(-1)).includes(PS_ALTERNATIVE.id),
    'The replacement asks for only the third model');
  // Process and triage: real task configuration and review, no implicit run.
  await scene('work-fresh', 'Process and triage');
  check(document.querySelectorAll('.pt-row').length === 4, 'one worklist contains the four starter outcomes');
  check(!document.querySelector('.mx-ban'), 'no stacked running, waiting or review banners');
  check(!!document.querySelector('input[type=checkbox]:checked'), 'vault remains local only');
  await act('starter:describe', 'Try a sample');
  check(!!document.querySelector('[aria-label="Sample comparison"]'), 'Try a sample opens the sample comparison');
  check(!calls.some(c=>c.startsWith('create:')||c.startsWith('run:')||c.startsWith('sample:')), 'opening the comparison creates and runs nothing');
  await click('Review full run');
  check(!!document.querySelector('[aria-label="Define the work"]'), 'Review full run opens the starter task view');
  check(!calls.some(c=>c.startsWith('create:')||c.startsWith('run:')||c.startsWith('sample:')), 'opening configuration creates and runs nothing');
  check(text().includes('610 pictures in Housing histories'), 'configured picture task uses real coverage count');
  const alternative=document.querySelector<HTMLTextAreaElement>('textarea[name=alternative]')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(alternative,'Compare another description');alternative.dispatchEvent(new Event('input',{bubbles:true}));await delay(60);
  await click('Save for later');
  check(calls.includes('create:Describe pictures') && !calls.some(c=>c.startsWith('run:')||c.startsWith('sample:')), 'Save persists task without running it');
  await click('Try on 5 pictures');
  check(await until(()=>text().includes('First candidate description') && text().includes('Second candidate description')), 'sample results are compared side by side');
  check(calls.includes('sample:describe-pictures:2'), 'comparison submits both explicit instruction candidates');
  await click('Compare side by side');
  check(calls.includes('view:compare') && await until(()=>!!document.querySelector('[aria-label="Sample comparison"]') && text().includes('First candidate description') && text().includes('Second candidate description')), 'the sample results open in the side-by-side comparison');
  check(document.querySelector<HTMLTextAreaElement>('textarea[name=instruction-B]')?.value === 'Second instructions', 'the comparison columns take the candidates that were tried');
  await click('Review full run');
  await click('Run on reviewed pictures');
  check(calls.includes('run:describe-pictures'), 'explicit Run uses saved task scope');
  check(await until(()=>text().includes('Nothing was sent, and the task did not run.')), 'native run refusal is visible');
  await click('Review proposals');
  check(calls.includes('view:triage') && await until(()=>text().includes('Accepted earlier description') && text().includes('Proposed new description')), 'accepted record and candidate appear side by side in triage');
  check(text().includes('Synthetic model') && text().includes('instruction-v2'), 'candidate retains model and instruction attribution');
  await click('Accept this proposal');
  check(await until(()=>calls.includes('decision:describe-pictures:accept')), 'review calls the scoped proposal decision');
  await scene('work-usual', 'Process and triage');
  row('starter:describe')!.querySelector<HTMLButtonElement>('.pt-name')!.click(); await delay(100);
  const instructions=document.querySelector<HTMLTextAreaElement>('textarea[name=instruction]')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(instructions,'Changed instructions');instructions.dispatchEvent(new Event('input',{bubbles:true}));await delay(60);
  await click('Save for later');check(calls.includes('edit:describe-pictures'), 'existing task edits use only editable spec fields');
  await scene('work-row-identity', 'Process and triage');
  let sameNameRows=[...document.querySelectorAll<HTMLElement>('.pt-row')].filter(row=>row.querySelector('.pt-name')?.textContent==='Describe pictures');
  check(sameNameRows.length===2,'same-name saved tasks both remain accessible');
  // The picture starter is the task that describes pictures (ticket 17 follow-up: bound by its work, not its name); the
  // same-name task that describes PDFs keeps its own row after it.
  check(!!sameNameRows[0]?.textContent?.includes('Gemma 3 12B') && !!sameNameRows[0]?.textContent?.includes('3 proposals awaiting review'),'the picture starter row is the task that describes pictures, with its own model and review queue');
  check(!!sameNameRows[1]?.textContent?.includes('Qwen2.5-VL 7B') && !!sameNameRows[1]?.textContent?.includes('260'),'the same-name PDF task keeps its edited model and PDF scope count');
  sameNameRows[1]?.querySelector<HTMLButtonElement>('.pt-name')?.click();await delay(100);
  check(document.querySelector<HTMLTextAreaElement>('textarea[name=instruction]')?.value==='Read PDF pages','duplicate-name row opens its distinct saved task');
  await click('Back to worklist');
  sameNameRows=[...document.querySelectorAll<HTMLElement>('.pt-row')].filter(row=>row.querySelector('.pt-name')?.textContent==='Describe pictures');
  sameNameRows[0]?.querySelector<HTMLButtonElement>('.pt-name')?.click();await delay(100);
  check(document.querySelector<HTMLTextAreaElement>('textarea[name=instruction]')?.value==='Describe pictures separately','starter opens its bound saved task');
  await click('Review proposals'); await until(()=>buttons('Accept this proposal').length>0); await click('Accept this proposal');
  check(await until(()=>calls.includes('decision:picture-description:accept')) && !calls.includes('decision:pdf-description:accept'),'same-name task review preserves exact task authority');
  await scene('work-running', 'Process and triage');
  check(await until(()=>buttons('Pause').length>0 && buttons('Stop').length>0), 'running row has pause and stop');
  await click('Stop');check(calls.includes('stop:run1'), 'Stop calls captured run');
  // Process and triage opens on a worklist: what was done, what failed, what can run next (contract `process`).
  const noPanelWords = (name: string) => { check(!/Configure \/ review/.test(text()), `${name}: no "Configure / review" text remains`); check(!document.querySelector('.pt-panel'), `${name}: the worklist is drawn without opening a panel`); };
  await scene('process-attention', 'Work on this archive');
  noPanelWords('attention');
  check(/^Describe pictures/.test(rowText('starter:describe')) && rowText('starter:describe').includes('Qwen2.5-VL 3B · on this Mac') && rowText('starter:describe').includes('65 pictures') && rowText('starter:describe').includes('0 accepted · 65 failed'), 'attention: the row names the outcome, then the model, scope and counts');
  check(rowText('searchable').includes('70 items') && rowText('searchable').includes('0 searchable · blocked') && !!buttons('Show blocker').length, 'attention: the search row says it is blocked');
  check(rowText('starter:transcribe').includes('No recordings in this scope') && rowText('starter:transcribe').includes('Choose files'), 'attention: speech says where recordings come from');
  check([...document.querySelectorAll('.pt-row')].map(r => r.getAttribute('data-outcome')).join() === 'starter:describe,starter:scans,searchable,starter:transcribe', 'attention: outcomes include Read text for pictures in the drawn order');
  check(await until(() => /Previous run of Describe pictures: 65 pictures failed, 0 results\. Cause not reported\./.test(text())), 'attention: the pane lists the failed run and says the cause was not reported');
  check(/Make searchable by meaning cannot start\. Another job is using the worker/.test(text()), 'attention: the pane lists the blocked search plan');
  check(text().includes('Read the words on pictures and scanned pages.') && buttons('Set up Read text').length === 2, 'attention: the next useful step is named');
  check(status() === 'My pics · 0 of 70 searchable by meaning · Records: My pics record · Describe pictures · Another vault · 18 of 65 complete', `attention: bottom status reads vault, coverage, record and the confirmed blocking job (${status()})`);
  check(document.querySelectorAll('.aw-bar').length === 1 && document.querySelectorAll('.mx-fbar').length === 1 && !document.querySelector('.mx-ban,.mw-banner'), 'attention: two top bars, no banner');
  await act('starter:describe', 'See 65 failures');
  check(await until(() => text().includes('Failed items · Describe pictures') && document.querySelectorAll('.pt-failures li').length === 65), '"See 65 failures" switches to the list of failed items');
  check(await until(() => text().includes('65 pictures failed and are not done yet')) && chips().join('|') === 'All failures 65|Cause not reported 65', `failures unknown: says how many, and that the cause was not reported (${chips().join('|')})`);
  check(failureRows().every(row => row.includes('Cause not reported.')) && !text().includes(GENERIC_REASON), 'failures unknown: no row invents a cause');
  check(calls.includes('view:failures') && calls.includes('outstanding:describe-pictures:0') && calls.includes('outstandingReasons:describe-pictures') && !calls.some(c => c.startsWith('run:') || c.startsWith('create:') || c.startsWith('retry:')), 'failures: See 65 failures reads the task\'s outstanding failures and changes nothing');
  await click('Back to worklist');
  check(!!row('starter:describe') && !document.querySelector('.pt-failures'), 'Back to worklist returns to the worklist');
  // Failed items — targeted recovery (contract `failures`: reported, retry).
  await scene('failures-reported', 'failed and are not done yet');
  check(await until(() => chips().length === 3 && failureRows().length === 65), 'reported: the reasons and the rows are read');
  check(chips().join('|') === `All failures 65|Cause not reported 60|${CHANGED_REASON.replace(/\.$/, '')} 5`, `reported: one chip per reason the engine gave, with counts; both catch-alls are one chip (${chips().join('|')})`);
  check(retryLine() === '0 displayed items selected for retry' && reviewButton().disabled, 'retry: nothing is checked at first, and zero disables the review');
  await chip(CHANGED_REASON.replace(/\.$/, ''));
  check(await until(() => failureRows().length === 5) && failureRows().every(row => row.includes(CHANGED_REASON)) && calls.includes(`outstanding:describe-pictures:0:${JSON.stringify(CHANGED_REASON)}`), 'reported: the reason filter changes the visible rows, asked of the engine');
  await tickFailed('Canal-02.jpg'); await tickFailed('Canal-04.jpg');
  check(retryLine() === '2 displayed items selected for retry' && !reviewButton().disabled, `retry: the count follows the checks (${retryLine()})`);
  await tickFailed('Canal-02.jpg');
  check(retryLine() === '1 displayed item selected for retry', 'retry: unchecking lowers the count');
  await click('Open original', 3);
  check(calls.includes('open:Canal-04.jpg'), 'reported: Open original opens that row\'s original');
  reviewButton().click(); await delay(60);
  check(calls.includes('retry:describe-pictures:null:Canal-04.jpg') && !calls.some(c => c.startsWith('run:')), 'retry: Review selected retry hands on only the checked, shown item, and runs nothing itself');
  await chip('Cause not reported');
  check(await until(() => failureRows().length === 60) && failureRows().every(row => row.includes('Cause not reported.')) && (calls.includes(`outstanding:describe-pictures:0:${JSON.stringify([UNKNOWN_REASON, GENERIC_REASON])}`) || calls.includes(`outstanding:describe-pictures:0:${JSON.stringify([GENERIC_REASON, UNKNOWN_REASON])}`)), 'reported: Cause not reported asks for both catch-alls and shows no invented cause');
  check(retryLine() === '0 displayed items selected for retry' && reviewButton().disabled, 'retry: a change of reason clears the checks, so nothing hidden is retried');
  await click('Check all 60 shown');
  check(retryLine() === '60 displayed items selected for retry', 'retry: check all counts what is shown');
  calls.length = 0; reviewButton().click(); await delay(60);
  check(calls.length === 1 && calls[0].split(':')[3].split('+').length === 60 && !calls[0].includes('Canal-'), 'retry: the shown 60 go on for review, none of the other reason');
  // One run's own list, as the running and recovery views open it: read from that run, retried as that run's.
  await scene('failures-run', 'could not be done in this run');
  check(await until(() => failureRows().length === 65) && calls.includes('failures:run1:0') && calls.includes('failureReasons:run1') && !calls.some(c => c.startsWith('outstanding')), 'run: a view named by its run reads that run\'s failures');
  await tickFailed('Canal-01.jpg'); reviewButton().click(); await delay(60);
  check(calls.includes('retry:describe-pictures:run1:Canal-01.jpg'), 'run: its retry names the run');
  // Review finding (Sol, P2): a superseded reason's reply, answered last, never replaces the rows or errors of the current one.
  await scene('failures-reported', 'failed and are not done yet');
  await until(() => chips().length === 3 && failureRows().length === 65);
  W.deferFailures = true; HELD.length = 0;
  await chip(CHANGED_REASON.replace(/\.$/, ''));
  await chip('Cause not reported');
  const [older, newer] = HELD;
  check(!!older && !!newer && HELD.length === 2, `superseded: both requests are held (${HELD.length})`);
  newer?.resolve(); await delay(80);
  check(await until(() => failureRows().length === 60) && failureRows().every(row => row.includes('Cause not reported.')), 'superseded: the current reason\'s rows are shown');
  older?.resolve(); await delay(80);
  check(failureRows().length === 60 && failureRows().every(row => row.includes('Cause not reported.')), `superseded: the older reply, answered last, is dropped (${failureRows().length} rows)`);
  HELD.length = 0;
  await chip('All failures');
  await chip(CHANGED_REASON.replace(/\.$/, ''));
  const [failed, current] = HELD;
  current?.resolve(); await delay(80);
  check(await until(() => failureRows().length === 5), 'superseded: the changed-source rows are shown');
  failed?.reject(new Error('engine did not answer')); await delay(80);
  check(!document.querySelector('[data-failures] [role=alert]') && failureRows().length === 5, 'superseded: an older request\'s error is dropped');
  W.deferFailures = false;
  await scene('process-mixed', 'Work on this archive');
  noPanelWords('mixed');
  check(rowText('starter:describe').includes('1,480 pictures') && rowText('starter:scans').includes('2,181 PDFs') && rowText('searchable').includes('4,461 items') && rowText('starter:transcribe').includes('5 recordings'), 'mixed: the 4,461-item archive keeps readable, formatted counts');
  check(rowText('starter:describe').includes('Not run yet') && !!row('starter:describe')?.querySelector('button.vs-btn') && rowText('starter:transcribe').includes('Choose scope') && rowText('searchable').includes('Show blocker'), 'mixed: every row has its direct action');
  check(status().startsWith('Research archive · 0 of 4,461 searchable by meaning · Records: Research archive record'), 'mixed: bottom status uses formatted counts');
  await act('starter:transcribe', 'Choose scope');
  check(await until(() => text().includes('Parakeet TDT 0.6B v3') && text().includes('5 recordings in Research archive')
    && text().includes('Output: Transcript') && !calls.includes('processing')), 'speech opens a vault task scoped to recordings');
  await scene('process-speech', 'Work on this archive');
  await click('Choose recordings');
  check(await until(() => text().includes('Output: Transcript') && !calls.includes('processing')), 'speech recommendation opens the same vault task');
  await scene('process-speech-saved', 'Work on this archive');
  await click('Choose recordings');
  check(await until(() => document.querySelector<HTMLInputElement>('[name=name]')?.value === 'Interview transcripts'),
    'speech recommendation reopens the saved task after package preparation');
  await scene('process-review', 'Work on this archive');
  noPanelWords('review');
  check(rowText('starter:describe').includes('12 proposals awaiting review · 53 remaining') && !!buttons('Review 12 proposals').length, 'review: proposals and remaining work are counted, Review is direct');
  check(text().includes('12 proposed descriptions are ready.'), 'review: the worklist says proposals are ready');
  await act('starter:describe', 'Review 12 proposals');
  check(calls.includes('view:triage') && await until(() => !!document.querySelector('.tq') && text().includes('Proposed new description')), 'review: Review opens the triage queue of that task');
  await scene('process-read-text-legacy', 'Work on this archive');
  check(rowText('task:read-scanned-text').includes('Read scanned text (description task)') &&
    rowText('task:read-scanned-text').includes('2 proposals awaiting review'), 'The legacy saved task and its waiting proposals remain visible');
  check(rowText('starter:scans').includes('Read text on pictures and scanned pages') &&
    rowText('starter:scans').includes('Set up Read text'), 'The new starter is offered separately');
  await act('starter:scans', 'Set up Read text');
  check(await until(() => text().includes('Output: Read text') && !!document.querySelector('.pt-task-needs select')),
    'The starter opens the Read text form without choosing a model');
  await scene('process-fresh', 'Work on this archive');
  noPanelWords('fresh');
  check(rowText('starter:describe').includes('65 pictures') && rowText('starter:describe').includes('Not run yet') && !!buttons('Try a sample').length, 'fresh: the outcome and its scope are visible, with Try a sample');
  check(!document.querySelector('[data-attention]') && text().includes('Read the words on pictures and scanned pages.'), 'fresh: no attention notices, one suggested first task');
  check(rowText('searchable').includes('0 searchable · 70 to do') && rowText('searchable').includes('Check and run'), 'fresh: search row offers Check and run');
  await act('starter:describe', 'Try a sample');
  check(await until(() => !!document.querySelector('[aria-label="Sample comparison"]') && text().includes('65 pictures in My pics')), 'fresh: the suggested task opens its sample comparison with the real scope');
  check(!calls.some(c => c.startsWith('create:') || c.startsWith('run:') || c.startsWith('sample:')), 'fresh: opening the suggestion creates and runs nothing');
  await click('Try on 5 pictures');
  check(await until(() => calls.some(c => c.startsWith('sample:'))) && calls.filter(c => c.startsWith('create:') || c.startsWith('sample:')).join() === 'create:Describe pictures,sample:describe-pictures:1', 'fresh: trying an unsaved starter saves it first, then tries one candidate');
  check(!calls.some(c => c.startsWith('run:') || c.startsWith('edit:')), 'fresh: trying a sample runs nothing on the vault');
  await scene('process-fresh', 'Work on this archive');
  await act('searchable', 'Check and run');
  check(await until(() => text().includes('Run reviewed work') && text().includes('Current coverage: 0 of 70 items.')) && !calls.includes('makeSearchable'), 'fresh: Check and run opens the search plan without running');
  // Define the work — say what you need (contract `task`: ready, needs, saved).
  const on = (label: string) => buttons(label).some(b => !b.disabled);
  const aside = () => (document.querySelector('[aria-label="What this needs"]')?.textContent ?? '').replace(/\s+/g, ' ');
  const changes = (c: string) => /^(create|edit|run|sample|download|cancel|remove):/.test(c);
  await scene('task-ready', 'Define the work');
  check(await until(() => text().includes('65 pictures in My pics')), 'task ready: the scope names the eligible pictures of this vault');
  check(text().includes('70 captured originals; only supported pictures are eligible for this task.'), 'task ready: eligibility is counted from coverage');
  check(document.querySelector<HTMLTextAreaElement>('textarea[name=instruction]')?.value.startsWith('Describe this picture') === true && !!document.querySelector('input[name=name]'), 'task ready: name and instruction are editable, filled from the starter');
  check(!!document.querySelector('.pt-task-main select') && document.querySelector<HTMLInputElement>('.pt-check input')?.checked === true, 'task ready: output kind and review setting are in the main column');
  check(on('Try on 5 pictures') && on('Run on reviewed pictures') && on('Save for later') && on('Change scope'), 'task ready: Try on 5, Run on reviewed pictures, Save for later and Change scope');
  check(aside().includes('Qwen2.5-VL 3B') && aside().includes('Available on this Mac') && aside().includes('Nothing leaves this Mac'), 'task ready: model, inputs and this Mac are secondary facts');
  check(!document.querySelector('[data-requirement]') && !buttons('Review requirement').length && !/set ?up|download|prepar|GB\b/i.test(aside()), 'task ready: a ready model shows no setup step');
  check(!calls.some(changes), 'task ready: opening the task changes and runs nothing');
  await click('Change scope'); check(!!document.querySelector('.pt-task-scope select'), 'task ready: Change scope offers the scope');
  const sampleRefusal = 'This vault is not open, or its record folder is not connected.';
  W.sampleRefusal = sampleRefusal;
  await click('Try on 5 pictures');
  const sampleAlert = () => document.querySelector('.pt-task-main [role=alert]')?.textContent;
  check(await until(() => !!sampleAlert()) && sampleAlert() === sampleRefusal, 'task sample: shows the vault refusal without the IPC error text');
  // The sample comes back while it runs, then is gone (or was another vault's): its results go and it is not asked for again.
  W.sampleRefusal = undefined;
  W.sample = { ...run('running', 1, 1, { mode: 'sample', taskId: 'describe-pictures' }), runId: 'sample-one', candidates: [{ model: { source: 'multiwell', id: 'generation' }, instruction: 'First instructions' }],
    items: [{ path: 'synthetic/picture.jpg', candidate: 0, state: 'done', reason: null, result: { text: 'First candidate description' } }] };
  check(await until(() => text().includes('First candidate description'), 5000), 'task sample: a running sample is shown as it comes back');
  W.sampleRefusal = 'This run no longer exists.';
  check(await until(() => sampleAlert() === 'This run no longer exists.', 5000), 'task sample gone: says the run no longer exists');
  check(!text().includes('First candidate description') && !document.querySelector('[aria-label="Sample results"]'), 'task sample gone: its stale results are cleared');
  const taskReads = W.sampleReads; await delay(3500);
  check(W.sampleReads === taskReads, 'task sample gone: it is not asked for again');
  await scene('task-needs', 'Define the work');
  check(await until(() => aside().includes('Qwen2.5-VL 3B is not on this Mac yet.')), 'task needs: names the concrete requirement');
  check(!on('Try on 5 pictures') && !on('Run on reviewed pictures') && on('Save for later'), 'task needs: sample and run wait for the requirement; saving does not');
  check(!/\d[\d.,]*\s?(GB|MB|KB|bytes)\b|\b(minutes?|hours?|seconds?)\b/i.test(aside()) && aside().includes('Download size is not known here.'), 'task needs: no download size or time is invented');
  await click('Review requirement');
  check(calls.filter(c => c.startsWith('settings:')).join() === 'settings:models' && !calls.some(changes), 'task needs: Review requirement opens Settings models and changes nothing');
  await scene('task-packages', 'Define the work');
  check(await until(() => aside().includes('Qwen2.5-VL 3B is on this Mac, but the processing packages that run it are not ready: local_generation (mlx_vlm, mlx).')), 'task needs: model files and runnable processing are told apart');
  // Needs packages: prepare exactly those for this task, with the plan's bytes and consent, then Run is offered.
  await scene('task-prepare', 'Define the work');
  check(await until(() => buttons('Review what this task needs').length === 1), 'task prepare: the needs state offers to prepare for this task');
  check(!/\d[\d.,]*\s?(GB|MB|KB|bytes)\b|\b(minutes?|hours?|seconds?)\b/i.test(aside()), 'task prepare: before a review, no size or time is shown');
  check(!on('Run on reviewed pictures') && !on('Try on 5 pictures'), 'task prepare: Run and sample wait for the packages');
  await click('Review what this task needs');
  check(await until(() => /412,345,678 bytes/.test(aside())), 'task prepare: the review shows the plan\'s exact download bytes');
  check(calls.indexOf('create:Describe pictures') >= 0 && calls.indexOf('create:Describe pictures') < calls.indexOf('setup:inspect:here:describe-pictures'), 'task prepare: the task is saved, then its own preparation is planned by vault and task only');
  check(/not known until they are installed/.test(aside()) && !/\b(minutes?|hours?)\b/i.test(aside()), 'task prepare: unknown space stays unknown; no time is invented');
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>('.pt-prepare-ack input[type=checkbox]')];
  check(boxes().length === 3 && !on('Download and install for this task'), 'task prepare: three acknowledgements, and nothing can begin before them');
  boxes()[0].click(); boxes()[1].click(); await delay(60);
  check(!on('Download and install for this task'), 'task prepare: one acknowledgement missing still begins nothing');
  boxes()[2].click(); await delay(60);
  check(on('Download and install for this task') && !calls.some(c => c.startsWith('setup:begin')), 'task prepare: acknowledged, the person still chooses to begin');
  await click('Download and install for this task');
  check(calls.includes('setup:begin:installed-size-unknown,memory-unqualified,prepare-for-task'), 'task prepare: begin carries exactly the acknowledged codes');
  check(await until(() => on('Use the prepared packages')), 'task prepare: a verified preparation offers Use');
  check(!calls.some(c => /^(run|sample):/.test(c)), 'task prepare: preparing runs nothing');
  await click('Use the prepared packages');
  check(calls.includes('setup:activate') && await until(() => /nothing runs on its own/.test(aside())), 'task prepare: activation says the task does not run by itself');
  check(await until(() => on('Run on reviewed pictures')), 'task prepare: after activation, Run is offered');
  await delay(300);
  check(!calls.some(c => /^(run|sample):/.test(c)), 'task prepare: no run after activation until the person presses Run');
  await click('Run on reviewed pictures');
  check(calls.includes('run:describe-pictures'), 'task prepare: Run runs that task');
  // Lost replies are resolved from the setup state, never by asking again.
  const reviewAndTick = async () => { await until(() => buttons('Review what this task needs').length > 0); await click('Review what this task needs'); await until(() => boxes().length === 3); for (const box of boxes()) box.click(); await delay(60); };
  const count = (prefix: string) => calls.filter(c => c.startsWith(prefix)).length;
  await scene('task-prepare', 'Define the work'); PREPARE.lose = 'begin';
  await reviewAndTick(); await click('Download and install for this task');
  check(await until(() => /reply was lost/.test(aside())) && !on('Download and install for this task'), 'lost begin: says the reply was lost and offers no second begin');
  await click('Check the preparation');
  check(await until(() => buttons('Resume').length === 1), 'lost begin: checking finds the begun preparation and shows its own controls');
  check(!buttons('Download and install for this task').length && !document.querySelector('.pt-prepare-ack') && count('setup:begin') === 1, 'lost begin: the old plan and acknowledgements are retired, so the preparation cannot be begun twice');
  await scene('task-prepare', 'Define the work');
  await reviewAndTick(); PREPARE.lose = 'activate'; await click('Download and install for this task');
  await until(() => on('Use the prepared packages')); await click('Use the prepared packages');
  check(await until(() => /reply was lost/.test(aside())) && !on('Use the prepared packages'), 'lost activation: says the reply was lost and offers no second Use');
  await click('Check the preparation');
  check(await until(() => /nothing runs on its own/.test(aside())) && !buttons('Use the prepared packages').length, 'lost activation: checking completes the activation from the state');
  check(await until(() => on('Run on reviewed pictures')), 'lost activation: readiness is read again, so Run is offered');
  check(count('setup:activate') === 1 && !calls.some(c => /^(run|sample):/.test(c)), 'lost activation: activation is not asked again, and nothing runs');
  // A lost `activated-unrecorded` reply: the switch happened, its record was not saved, and main still reports the
  // pending intent. The running prepared environment is this preparation's, so checking completes the activation.
  await scene('task-prepare', 'Define the work');
  await reviewAndTick(); PREPARE.lose = 'activate'; PREPARE.unrecorded = true; await click('Download and install for this task');
  await until(() => on('Use the prepared packages')); await click('Use the prepared packages');
  check(await until(() => /reply was lost/.test(aside())), 'lost unrecorded activation: says the reply was lost');
  await click('Check the preparation');
  check(await until(() => /nothing runs on its own/.test(aside())) && !/still switching/.test(aside()), 'lost unrecorded activation: completes from the running environment despite the pending intent');
  check(/record could not be saved/.test(aside()), 'lost unrecorded activation: says the record was not saved');
  check(await until(() => on('Run on reviewed pictures')) && count('setup:activate') === 1 && !calls.some(c => /^(run|sample):/.test(c)), 'lost unrecorded activation: Run is offered, activation is not asked again, nothing runs');
  // A run of this task that waited for what it needs carries on through Run, which the person presses.
  await scene('task-waiting', 'Define the work');
  check(await until(() => !!document.querySelector('[data-waiting]') && on('Run on reviewed pictures')), 'task waiting: the waiting run is named and Run is offered');
  check(!buttons('Review what this task needs').length && !calls.some(c => /^(run|sample|setup:begin|setup:activate)/.test(c)), 'task waiting: a ready task offers no preparation and runs nothing by itself');
  await click('Run on reviewed pictures');
  check(calls.includes('run:describe-pictures'), 'task waiting: Run resumes through the task\'s own run');
  await scene('task-saved', 'Define the work');
  check(await until(() => on('Save for later')), 'task saved: Save is offered');
  await click('Save for later');
  check(await until(() => text().includes('Saved. Nothing has run.')), 'task saved: says it saved and nothing has run');
  check(calls.includes('create:Describe pictures') && !calls.some(c => /^(run|sample):/.test(c)), 'task saved: Save makes no run or sample call');
  check(on('Run on reviewed pictures') && on('Review proposals'), 'task saved: Run stays a separate choice; proposals go to triage');
  await click('Back to worklist');
  check(await until(() => rowText('starter:describe').includes('Not run yet')), 'task saved: the worklist says the task has not run');
  // Settings · Models (contract `models`: available, missing, lmoff).
  const groups = () => [...document.querySelectorAll('.mw-model-purpose')].map(group => group.getAttribute('data-purpose')).join();
  const group = (id: string) => [...document.querySelectorAll(`[data-purpose=${id}] .mw-model-setting`)].map(row => (row.textContent ?? '').replace(/\s+/g, ' '));
  await scene('models-available', 'Pictures, scanned pages and text');
  check(await until(() => groups() === 'pictures,text,search,speech'), `settings models: grouped by purpose (${groups()})`);
  check(group('pictures')[0]?.startsWith('Qwen2.5-VL 3B') && group('pictures').every(row => /Available/.test(row)) && group('pictures').some(row => row.includes('Qwen2.5-VL 7B') && row.includes('LM Studio')), 'available: built-in and LM Studio picture models are available');
  check(group('search')[0]?.includes('EmbeddingGemma 2') && group('speech')[0]?.includes('Parakeet') && group('text')[0]?.includes('Mistral Small 3'), 'available: search, speech and text models in their own purpose');
  check(buttons('Remove…').length === 3 && !buttons('Get · 3.1 GB').length && !/total|GB in/i.test(text()) && !text().includes('LM Studio not running'), 'available: nothing to get, no totals, no LM Studio note');
  await scene('models-missing', 'Pictures, scanned pages and text');
  check(await until(() => group('pictures').length === 3) && group('pictures')[2].startsWith('Qwen2.5-VL 3B') && group('pictures')[2].includes('Not on this Mac yet'), 'missing: available models first, the missing one says so');
  check(buttons('Get · 3.1 GB').length === 1 && !/total|GB in/i.test(text()), 'missing: Get uses the engine\'s size, no totals');
  check(group('search')[0]?.includes('Model files are on this Mac; the processing packages that run it are not ready: local_search (sentence-transformers)'), 'missing: model files and runnable processing are told apart');
  check(group('text')[0]?.includes('LM Studio could not load Mistral Small 3.'), 'missing: an LM Studio model says the reason LM Studio gave');
  await scene('models-lmoff', 'Pictures, scanned pages and text');
  check(await until(() => text().includes('LM Studio not running: built-in models remain available.')), 'lmoff: says LM Studio is not running and built-in models remain');
  check(groups() === 'pictures,search,speech' && [...group('pictures'), ...group('search'), ...group('speech')].every(row => row.includes('Available on this Mac')), 'lmoff: the built-in models are still available');
  // Blocked work names the job holding the worker, with safe next actions (contract `blocker`, ticket 06).
  const blockerState = () => document.querySelector('[data-blocker-state]')?.getAttribute('data-blocker-state');
  const anyEnabled = (label: string) => buttons(label).some(b => !b.disabled);
  const twoBars = (name: string) => check(document.querySelectorAll('.aw-bar').length === 1 && document.querySelectorAll('.mx-fbar').length === 1 && !document.querySelector('.mx-ban,.mw-banner'), `${name}: two top bars, no banner`);
  await scene('blocker-active', 'Current worker status');
  check(await until(() => blockerState() === 'active'), 'blocker active: the view reads the job');
  check(text().includes('Make searchable is waiting') && text().includes('My pics · 70 items') && text().includes('This task has not started.'), 'blocker active: the blocked task is named apart from the job');
  check(text().includes('Read scanned text') && text().includes('Research archive · this Mac') && text().includes('18 of 120 complete') && text().includes('Last update: 10:42.'), 'blocker active: task, vault, progress and last update');
  check(!!document.querySelector('progress[value="18"][max="120"]'), 'blocker active: progress is drawn from the counts');
  check(anyEnabled('Show job') && anyEnabled('Pause job') && anyEnabled('Queue this work') && anyEnabled('Refresh status'), 'blocker active: Show job, Pause job and Queue this work are offered');
  check(!/run-|\/made-up|\.pdf|\.jpg/.test(text()), 'blocker active: no run id, path or item name of another vault');
  twoBars('blocker active');
  await click('Pause job');
  check(calls.includes('pauseBlocking') && await until(() => text().includes('Asked the job in Research archive to pause after the item it is on.')), 'blocker active: Pause job asks main to pause the job it reads');
  await click('Queue this work');
  check(calls.includes('makeSearchable'), 'blocker active: Queue this work queues Make searchable');
  await click('Show job');
  check(calls.includes(`openProcess:${hex(4)}`), "blocker active: Show job opens the other vault's Process");
  await click('Back to this task');
  check(calls.includes('view:searchable') && await until(() => buttons('Show which job').length === 1) && buttons('Run reviewed work').every(b => b.disabled), 'searchable blocked: Run stays off and Show which job leads to the blocker');
  await click('Show which job');
  check(calls.includes('view:blocker') && await until(() => blockerState() === 'active'), 'searchable blocked: Show which job opens the blocker view');
  await scene('blocker-closed', 'Current worker status');
  await until(() => blockerState() === 'active'); await click('Pause job');
  check(await until(() => text().includes('Open Research archive to pause its work.')) && !text().includes('Asked the job'), 'blocker closed: a pause of a vault that is not open is refused in words');
  await scene('blocker-none', 'Current worker status');
  check(await until(() => blockerState() === 'none') && text().includes('No active job found') && anyEnabled('Review and retry'), 'blocker none: no worker, Review and retry');
  check(!buttons('Pause job').length && !buttons('Queue this work').length && !buttons('Show job').length, 'blocker none: nothing to pause or queue behind');
  await click('Review and retry'); check(calls.includes('view:searchable') && anyEnabled('Run reviewed work'), 'blocker none: Review and retry returns to the task');
  await scene('blocker-unknown', 'Current worker status');
  check(await until(() => blockerState() === 'unknown') && text().includes('Cannot confirm the worker') && text().includes('Last update unavailable.'), 'blocker unknown: says the worker cannot be confirmed');
  check(!buttons('Pause job').length && !buttons('Queue this work').length && !buttons('Show job').length && !buttons('Review and retry').length && anyEnabled('Refresh status'), 'blocker unknown: Refresh only; nothing can start');
  await click('Refresh status'); check(!calls.includes('makeSearchable') && !calls.includes('pauseBlocking'), 'blocker unknown: refreshing starts nothing');
  await scene('blocker-queued', 'Current worker status');
  check(await until(() => blockerState() === 'queued') && text().includes('Make searchable is queued') && text().includes('Queued, not running.'), 'blocker queued: the task says it is queued, not running');
  check(text().includes('Make searchable in My pics waits behind Read scanned text; not running.') && text().includes('18 of 120 complete'), 'blocker queued: names the job it waits behind');
  check(!buttons('Queue this work').length && anyEnabled('Pause job'), 'blocker queued: no second queue; the job can still be paused');
  check(await until(() => status().includes('Make searchable · queued')), 'blocker queued: the bottom status says queued');
  // Review finding 2: only the whole-vault task is Make searchable; a queued part-vault embedding task is not, in either order.
  for (const [order, expected] of [['blocker-order-1', 'active'], ['blocker-order-2', 'active'], ['blocker-order-3', 'queued']] as const) {
    await scene(order, 'Current worker status');
    check(await until(() => blockerState() === expected), `${order}: the state follows the whole-vault task (${expected}, saw ${blockerState()})`);
    check(expected === 'active' ? anyEnabled('Queue this work') && text().includes('Make searchable is waiting') : !buttons('Queue this work').length && text().includes('Make searchable is queued'), `${order}: Queue is offered only when Make searchable itself is not queued`);
  }
  // Sample comparison — choose before running (contract `compare`: instructions, models, failed).
  const column = (letter: string) => document.querySelector<HTMLElement>(`.pc-col[data-column="${letter}"]`);
  const colText = (letter: string) => (column(letter)?.textContent ?? '').replace(/\s+/g, ' ');
  const chooser = (letter: string) => buttons(`Choose ${letter}`)[0];
  const sampleRef = () => document.querySelector('[data-sample-ref]')?.textContent ?? '';
  const pickSample = async (file: string) => { const select = document.querySelector<HTMLSelectElement>('select[data-sample]')!; const option = [...select.options].find(o => o.textContent === file)!;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, option.value); select.dispatchEvent(new Event('change', { bubbles: true })); await delay(60); };
  const typeIn = async (name: string, value: string) => { const box = document.querySelector<HTMLTextAreaElement>(`textarea[name="${name}"]`)!; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, value); box.dispatchEvent(new Event('input', { bubbles: true })); await delay(60); };
  const noWrites = () => !calls.some(c => /^(create|edit|run|decision):/.test(c));
  await scene('compare-instructions', 'Sample comparison — choose before running');
  check(await until(() => colText('A').includes('A footbridge crosses a canal.') && colText('B').includes('A footbridge beside trees.')), 'compare instructions: both candidates show their output for the same original');
  check(sampleRef() === 'Canal-01.jpg · original picture' && !!document.querySelector('.pc-source img'), 'compare instructions: the source preview and reference name the original');
  check(colText('A').includes('Qwen2.5-VL 3B · this Mac') && colText('B').includes('Qwen2.5-VL 3B · this Mac') && document.querySelector<HTMLTextAreaElement>('textarea[name=instruction-B]')?.value === 'Include legible writing; never infer names.', 'compare instructions: the same model with its own instruction in each column');
  check(!!column('B')?.querySelector('[data-no-second]') && colText('B').includes('No second local model is available'), 'compare instructions: with no LM Studio model the second column says so');
  check(buttons('Use chosen candidate')[0]?.disabled === true && text().includes('No candidate chosen. Samples stay outside the record.'), 'compare instructions: nothing is chosen until the person chooses');
  await pickSample('Street-02.jpg');
  check(sampleRef() === 'Street-02.jpg · original picture' && colText('A').includes('two parked bicycles') && colText('B').includes('Bakery') && !colText('A').includes('canal') && !colText('B').includes('beside trees'), 'compare instructions: changing the sample updates both columns and the source reference');
  await click('Open full original');
  check(calls.includes('open:Street-02.jpg'), 'compare instructions: Open full original opens the selected original');
  await click('Choose B');
  check(chooser('B')?.getAttribute('aria-pressed') === 'true' && column('B')!.classList.contains('on') && buttons('Use chosen candidate')[0]?.disabled === false && text().includes('Selected candidate B.'), 'compare instructions: choosing B enables Use chosen candidate');
  await click('Use chosen candidate');
  check(calls.includes('view:task') && await until(() => !!document.querySelector('[aria-label="Define the work"]')), 'compare instructions: Use chosen candidate opens the task draft');
  check(document.querySelector<HTMLTextAreaElement>('textarea[name=instruction]')?.value === 'Include legible writing; never infer names.' && /Candidate B .*not saved/.test(document.querySelector('[data-draft]')?.textContent ?? ''), 'compare instructions: the draft holds B, marked not saved');
  check(noWrites() && !edits.length, 'compare instructions: Use chosen makes no edit call');
  await click('Save for later');
  check(await until(() => edits.length === 1) && edits[0].id === 'describe-pictures' && edits[0].changes.instruction === 'Include legible writing; never infer names.' && JSON.stringify(edits[0].changes.model) === JSON.stringify(GEN), 'compare instructions: Save makes one edit with the chosen instruction and model');
  check(await until(() => text().includes('Saved. Nothing has run.')) && calls.filter(c => c.startsWith('edit:')).length === 1 && !calls.some(c => c.startsWith('run:') || c.startsWith('sample:')), 'compare instructions: saving runs nothing');
  await scene('compare-models', 'Sample comparison — choose before running');
  check(await until(() => colText('B').includes('A footbridge beside trees.')), 'compare models: both candidates show');
  check(colText('A').includes('Qwen2.5-VL 3B · this Mac') && colText('B').includes('Qwen2.5-VL 7B · this Mac') && document.querySelector<HTMLSelectElement>('select[name=model-B]')?.value === 'lmstudio:qwen-vl-7b' && !column('B')?.querySelector('[data-no-second]'), 'compare models: the second column has its own LM Studio model');
  await typeIn('instruction-B', 'Include legible writing.');
  check(colText('B').includes('Changed since this sample was tried.') && chooser('B')?.disabled === true, 'compare models: a changed candidate cannot be chosen until it is tried');
  await click('Try again on the same sample');
  check(await until(() => sampled.length === 1) && JSON.stringify(sampled[0]) === JSON.stringify([{ model: GEN, instruction: 'Describe visible objects and mark uncertainty.' }, { model: { source: 'lmstudio', id: 'qwen-vl-7b' }, instruction: 'Include legible writing.' }]), 'compare models: trying sends both candidates, each with its own model and instruction');
  check(await until(() => chooser('B')?.disabled === false) && noWrites(), 'compare models: the tried candidate can be chosen; nothing was written');
  await click('Choose B'); await click('Use chosen candidate');
  check(await until(() => !!document.querySelector('[aria-label="Define the work"]')) && document.querySelector<HTMLSelectElement>('.pt-task-needs select')?.value === 'lmstudio:qwen-vl-7b' && document.querySelector<HTMLTextAreaElement>('textarea[name=instruction]')?.value === 'Include legible writing.', 'compare models: the draft takes the chosen model and instruction');
  check(!edits.length, 'compare models: Use chosen makes no edit call');
  await click('Save for later');
  check(await until(() => edits.length === 1) && JSON.stringify(edits[0].changes.model) === JSON.stringify({ source: 'lmstudio', id: 'qwen-vl-7b' }) && edits[0].changes.instruction === 'Include legible writing.', 'compare models: Save makes one edit with the chosen model');
  await scene('compare-failed', 'Sample comparison — choose before running');
  check(await until(() => colText('A').includes('A footbridge crosses a canal.') && colText('B').includes('Candidate failed on this original: LM Studio could not load Qwen2.5-VL 7B.')), 'compare failed: the successful output stays visible beside the failure and its reason');
  check(chooser('B')?.disabled === true && chooser('A')?.disabled === false && colText('B').includes('Failed on 3 of 3 sample pictures; it cannot be chosen.'), 'compare failed: the failed candidate cannot be chosen');
  chooser('B')?.click(); await delay(60);
  check(buttons('Use chosen candidate')[0]?.disabled === true && text().includes('No candidate chosen.'), 'compare failed: pressing the failed candidate chooses nothing');
  await pickSample('Letter-03.jpg');
  check(sampleRef() === 'Letter-03.jpg · original picture' && colText('A').includes('A handwritten letter') && colText('B').includes('Candidate failed'), 'compare failed: changing the sample updates both columns');
  check(noWrites(), 'compare failed: nothing was written');
  await scene('compare-gone', 'Sample comparison — choose before running');
  check(await until(() => colText('A').includes('A footbridge crosses a canal.')), 'compare gone: a running sample is shown');
  W.sampleRefusal = 'This run no longer exists.';
  check(await until(() => text().includes('This run no longer exists.'), 5000), 'compare gone: says the run no longer exists');
  check(!text().includes('A footbridge crosses a canal.') && !colText('B').includes('A footbridge beside trees.'), 'compare gone: its stale results are cleared');
  const compareReads = W.sampleReads; await delay(3500);
  check(W.sampleReads === compareReads, 'compare gone: it is not asked for again');
  // Triage — keep, edit or reject (contract `triage`).
  const entry = (file: string) => [...document.querySelectorAll<HTMLLIElement>('.tq-list li')].find(li => li.textContent?.includes(file));
  const tick = async (file: string) => { entry(file)!.querySelector<HTMLInputElement>('input[type=checkbox]')!.click(); await delay(60); };
  const pick = async (file: string) => { entry(file)!.querySelector<HTMLButtonElement>('.tq-pick')!.click(); await delay(60); };
  const tag = (file: string) => entry(file)?.querySelector('.tq-tag')?.textContent ?? '';
  const bulkLine = () => document.querySelector('[data-bulk-count]')?.textContent ?? '';
  const decisions = () => calls.filter(c => c.startsWith('decision:'));
  const typeInto = async (value: string) => { const box = document.querySelector<HTMLTextAreaElement>('.tq-proposal textarea')!; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, value); box.dispatchEvent(new Event('input', { bubbles: true })); await delay(60); };
  const enabled = (label: string) => buttons(label).length > 0 && !buttons(label)[0].disabled;
  await scene('triage-reading-first', 'Accept this reading');
  check(text().includes('In the record now') && text().includes('This reading') &&
    text().includes('No reading of this picture has been accepted yet.') && enabled('Discard this reading') &&
    !document.querySelector('.tq-note'), 'first reading shows both choices and the empty record');
  const reviewGeometry = (fixture: Document, width: number) => {
    const screen = fixture.querySelector('.tq')!;
    const image = screen.querySelector('img')!.getBoundingClientRect();
    const reading = screen.querySelector('.tq-proposal')!.getBoundingClientRect();
    const reviewControls = ['Canal-01.jpg', 'Open original', 'Accept this reading', 'Discard this reading'];
    const focusOrder = [...screen.querySelectorAll<HTMLButtonElement>('button')]
      .filter(button => !button.disabled && button.tabIndex >= 0 && button.getClientRects().length &&
        fixture.defaultView?.getComputedStyle(button).visibility === 'visible' &&
        !button.closest('[inert]'))
      // Positive tab indices take precedence. Buttons with index zero stay in tree order.
      .sort((a, b) => (a.tabIndex || Infinity) - (b.tabIndex || Infinity))
      .map(button => button.textContent?.trim())
      .filter(label => reviewControls.includes(label ?? ''));
    check(screen.scrollWidth <= screen.clientWidth && reading.left >= image.right && image.width >= (width === 1440 ? 480 : 300),
      `Review original and reading fit side by side at ${width}px`);
    check(focusOrder.join('|') === reviewControls.join('|'), `Review tab order at ${width}px (${focusOrder.join(', ')})`);
    const heading = screen.querySelector('h2')!.getBoundingClientRect();
    const bars = [...fixture.querySelectorAll('.mw-top, .aw-bar, .mx-fbar, .vf-places')]
      .filter(bar => bar.getClientRects().length && bar.getBoundingClientRect().bottom <= heading.top);
    check(bars.filter(bar => !bars.some(other => other !== bar && other.contains(bar))).length <= 2,
      `At most two bars above Review results at ${width}px`);
  };
  reviewGeometry(document, 1440);
  const narrowReview = document.createElement('iframe');
  narrowReview.style.cssText = 'position:absolute;left:-1100px;width:1000px;height:800px';
  narrowReview.src = '#triage-reading-first';
  document.body.append(narrowReview);
  const readyReview = await until(() => !!narrowReview.contentDocument?.querySelector('.tq-proposal'));
  check(readyReview, 'The narrower Review fixture loads');
  if (readyReview) reviewGeometry(narrowReview.contentDocument!, 1000);
  narrowReview.remove();
  const facts = document.querySelector('.tq-proposal .rp-facts');
  check([...facts?.querySelectorAll('dt') ?? []].map(node => node.textContent).join(',') === 'Model,Connection,Where it ran,Read on' &&
    facts?.textContent?.includes('Left this Mac, to Fixture desk') === true && facts.textContent.includes(
      new Date('2026-11-26').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })),
    'Engine reading provenance names the connection, where it ran and the local date');
  check(document.querySelector<HTMLDetailsElement>('.tq-proposal details')?.open === false &&
    document.querySelector('.tq-proposal details [title="' + 'a'.repeat(40) + '"]')?.textContent === 'aaaaaaaa',
    'Versions are shortened under the closed disclosure');
  await click('Show lines');
  check(await until(() => !!document.querySelector('.tq-page svg.px-overlay polygon')), 'Review draws the reported line beside its text');
  const line = document.querySelector<HTMLButtonElement>('.tq-page .px-line');
  line?.focus();
  check(await until(() => !!document.querySelector('.tq-page svg.px-overlay .focused')), 'Focus highlights the corresponding original line');
  await scene('triage-reading-replace', 'Replace the accepted reading with this one');
  await click('Keep the accepted reading, discard this one');
  check(await until(() => text().includes('Discarded. The record of Canal-01.jpg stays as it was.')) &&
    document.querySelector('.tq-accepted')?.textContent?.includes('Earlier reading') === true, 'discard keeps the earlier reading');
  for (const state of ['accepted', 'last']) {
    await scene(`triage-reading-${state}`, 'Accept this reading');
    check(document.querySelector('.tq-accepted p')?.textContent === 'No reading of this picture has been accepted yet.',
      `reading ${state}: the record is empty before accepting`);
    await click('Accept this reading');
    check(await until(() => text().includes('Accepted. This reading is now in the record of Canal-01.jpg, and Exact words can find it.') &&
      text().includes(state === 'last' ? 'Every reading of this task has been reviewed.' : '1 reading still waits for review.')),
      `reading ${state}: the outcome names the next step`);
    check(document.querySelector('.tq-accepted p')?.textContent === 'Cobalt harbour',
      `reading ${state}: In the record now shows the saved text after the queue refreshes`);
    check(enabled('Open Canal-01.jpg in Files') && enabled(state === 'last' ? 'Back to worklist' : 'Next reading'),
      `reading ${state}: the next action is available`);
  }

  {
    // Direct entry starts the queue and the worklist together. Deliver the queue first.
    const tasks = window.archiveDesktop!.tasks!;
    const list = tasks.list;
    let releaseList = () => {};
    const heldList = new Promise<void>(resolve => { releaseList = resolve; });
    tasks.list = async (...args) => { await heldList; return list(...args); };
    try {
      draw('triage-reading-stale');
      check(await until(() => document.querySelectorAll('.tq-pick').length === 2) &&
        !document.querySelector('.tq-subhead'), 'Review page arrives before the task list identifies it as Read text');
    } finally {
      tasks.list = list;
      releaseList();
    }
  }
  check(await until(() => document.querySelector('.tq-subhead')?.textContent === 'Read pictures · 2 readings wait for review'),
    `Review results counts the readings its list shows, after a run this window did not see finish (${document.querySelector('.tq-subhead')?.textContent})`);
  const picks = [...document.querySelectorAll<HTMLElement>('.tq-pick')];
  check(picks.map(node => node.textContent).join('|') === 'Tide notice.pdf · page 1|Tide notice.pdf · page 2' &&
    picks.every(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight + 1),
    `Each reading in the list shows its whole name and page (${picks.map(node => `${node.scrollWidth}/${node.clientWidth}`).join(', ')})`);

  await scene('triage-reading-long', 'Accept this reading');
  const longPick = document.querySelector<HTMLElement>('.tq-pick');
  const longTitle = document.querySelector<HTMLElement>('.tq-current h3');
  const label = LONG_READING_NAME + ' · page 1';
  check(longPick?.title === label && longPick.textContent === label && longTitle?.title === label &&
    [longPick.querySelector<HTMLElement>('span'), longTitle].every(node =>
      node && getComputedStyle(node).textOverflow === 'ellipsis' && getComputedStyle(node).whiteSpace !== 'normal' &&
      node.scrollWidth > node.clientWidth) && longPick.scrollWidth <= longPick.clientWidth + 1,
    'A long PDF name fits the Review list and header, with the full name on hover and the page number kept in the list.');

  {
    // Leaving for another vault while Review results is still reading its queue: the late reply must not upset the new vault's load.
    const tasks = window.archiveDesktop!.tasks!;
    const { reviewItems, coverage } = tasks;
    let releaseReview = () => {}, releaseCover = () => {};
    const heldReview = new Promise<void>(resolve => { releaseReview = resolve; });
    const heldCover = new Promise<void>(resolve => { releaseCover = resolve; });
    tasks.reviewItems = (async (...args: Parameters<NonNullable<typeof reviewItems>>) => { await heldReview; return reviewItems!(...args); }) as typeof reviewItems;
    tasks.coverage = (async (vault: string) => { if (vault === hex(2)) { calls.push(`coverage:${vault}`); await heldCover; } return coverage(vault); }) as typeof coverage;
    try {
      await scene('triage-reading-switch', 'Review results');
      check(await until(() => !!document.querySelector('.tq-subhead')), 'switch: Review results opens with its queue read pending');
      switchVault!();
      check(await until(() => calls.includes(`coverage:${hex(2)}`)), 'switch: the second vault starts loading');
      releaseReview();
      await delay(100);
      releaseCover();
      check(await until(() => !!document.querySelector('.pt-row button:not(:disabled)')) && !text().includes("Reading this vault's task coverage"),
        'A queue read that ends after switching vaults leaves the new vault’s task list loaded');
    } finally {
      releaseReview(); releaseCover();
      tasks.reviewItems = reviewItems; tasks.coverage = coverage;
    }
  }

  await scene('triage-pending', 'Does this belong in the record?');
  check(await until(() => !!entry('Market-03.jpg')), 'triage: the queue lists the proposals');
  check(text().includes('12 to review') && text().includes('Describe pictures · 12 waiting') && text().includes('List topics · 3 waiting'), 'triage: a task switcher with waiting counts');
  check(document.querySelector('.tq-source')?.textContent?.includes('Canal-01.jpg') === true && enabled('Open original'), 'triage: the current item shows its source and Open original');
  check(/^Accepted description/.test(document.querySelector('.tq-accepted')?.textContent ?? '') && document.querySelector('.tq-note')?.textContent?.includes('Check bridge location against the map.') === true
    && /Qwen2\.5-VL 3B · on this Mac · instruction version observation-first v2 · 4 November 2026/.test(document.querySelector('.tq-proposal small')?.textContent ?? ''), 'triage: accepted field, the note and the proposal with model, instruction version and date stay apart');
  check(!document.querySelector('.tq-note textarea,.tq-note input'), 'triage: the person note is read only');
  check(bulkLine().startsWith('0 proposals selected') && !enabled('Accept checked (0)') && !enabled('Reject checked (0)'), 'triage: zero checked disables both bulk actions');
  await tick('Canal-01.jpg'); await tick('Street-02.jpg');
  check(bulkLine().startsWith('2 proposals selected') && enabled('Accept checked (2)') && enabled('Reject checked (2)'), 'triage: the bulk count follows the checks');
  await pick('Street-02.jpg'); await typeInto('A terraced street in the rain.');
  check(bulkLine().startsWith('1 proposal selected') && /1 checked proposal is left out/.test(bulkLine()) && enabled('Accept checked (1)'), 'triage: an unsaved edit leaves its proposal out of the checked scope');
  check(!enabled('Accept this proposal') && enabled('Save edit for review'), 'triage: Accept waits until the edit is saved');
  await click('Save edit for review');
  check(await until(() => tag('Street-02.jpg') === 'Edited' && text().includes('Edit saved. It stays waiting until you accept it.')), 'triage: a saved edit stays pending');
  check(decisions().join() === 'decision:describe-pictures:Street-02.jpg:edit:revision-2' && enabled('Accept this proposal') && enabled('Reject this proposal'), 'triage: the edit is one decision and the item can still be decided');
  check(document.querySelector<HTMLTextAreaElement>('.tq-proposal textarea')?.value === 'A terraced street in the rain.' && text().includes('Edited by you. Not in the record until you accept it.'), 'triage: the edited text is shown as still a proposal');
  await click('Accept this proposal');
  check(await until(() => tag('Street-02.jpg') === 'Accepted') && decisions()[1] === 'decision:describe-pictures:Street-02.jpg:accept:revision-2-edited', 'triage: the edited proposal is accepted at the revision shown after the edit');
  check(text().includes('Decision saved: accepted into this item\'s record. Only this proposal changed; 3 proposals still waiting on this page.'), 'triage: decided says this item only, not that the queue is done');
  check(tag('Canal-01.jpg') === '' && tag('Market-03.jpg') === '' && decisions().length === 2, 'triage: a decision updates only its item');
  check(bulkLine().startsWith('1 proposal selected'), 'triage: the other check survives a decision');
  await click('Next proposal');
  check(entry('Market-03.jpg')?.classList.contains('on') === true && enabled('Accept this proposal'), 'triage: Next proposal moves to the next waiting item');
  // Commands: Accept, Reject and Next are offered while they can act, and do what the buttons do.
  check(['triage-accept', 'triage-reject', 'triage-next'].every(id => offered.some(c => c.id === id)), 'triage: Accept, Reject and Next are offered as commands');
  offered.find(c => c.id === 'triage-next')!.run(); await delay(80);
  offered.find(c => c.id === 'triage-next')!.run(); await delay(80);
  check(entry('Canal-01.jpg')?.classList.contains('on') === true, 'triage: the Next command moves on, past the decided item, from the top');
  offered.find(c => c.id === 'triage-reject')!.run();
  check(await until(() => tag('Canal-01.jpg') === 'Rejected') && decisions()[2] === 'decision:describe-pictures:Canal-01.jpg:reject:revision-1' && tag('Market-03.jpg') === '', 'triage: the Reject command rejects the current proposal only');
  check(bulkLine().startsWith('0 proposals selected'), 'triage: a decided proposal leaves the checked scope');
  // Bulk: one call per checked proposal with its own shown revision; one refusal leaves the others saved.
  await scene('triage-pending', 'Does this belong in the record?'); await until(() => !!entry('Harbour-04.jpg'));
  await tick('Canal-01.jpg'); await tick('Market-03.jpg'); await tick('Harbour-04.jpg');
  await click('Accept checked (3)');
  check(await until(() => text().includes('Accepted 2 of 3 checked proposals. 1 proposal was not saved; each says why.')), 'triage: bulk reports the outcome of each');
  check(decisions().join() === 'decision:describe-pictures:Canal-01.jpg:accept:revision-1,decision:describe-pictures:Market-03.jpg:accept:revision-3,decision:describe-pictures:Harbour-04.jpg:accept:revision-4', 'triage: bulk is the existing decision per checked proposal, in order, with each shown revision');
  check(tag('Canal-01.jpg') === 'Accepted' && tag('Market-03.jpg') === 'Accepted' && tag('Harbour-04.jpg') === 'Not saved' && tag('Street-02.jpg') === '', 'triage: the refusal affects only its own item, and the unchecked item is untouched');
  await pick('Harbour-04.jpg');
  check(text().includes('Not saved: The original changed. This proposal cannot be accepted or edited.') && bulkLine().startsWith('1 proposal selected'), 'triage: the refused item says why and stays checked');
  // Conflict: a record changed since it was shown blocks decisions on that item until it is reloaded.
  await scene('triage-conflict', 'Does this belong in the record?'); await until(() => !!entry('Canal-01.jpg'));
  await tick('Canal-01.jpg'); await click('Accept this proposal');
  check(await until(() => text().includes('The record changed since it was shown.')) && tag('Canal-01.jpg') === 'Record changed', 'triage conflict: the refusal is shown on the item');
  check(!buttons('Accept this proposal').length && !buttons('Reject this proposal').length && document.querySelector<HTMLTextAreaElement>('.tq-proposal textarea')?.disabled === true, 'triage conflict: decisions on the item are disabled');
  check(bulkLine().startsWith('0 proposals selected') && entry('Canal-01.jpg')!.querySelector<HTMLInputElement>('input')!.disabled && !offered.some(c => c.id === 'triage-accept' || c.id === 'triage-reject'), 'triage conflict: the item leaves the checked scope and its commands are withdrawn');
  await click('Reload latest record');
  check(await until(() => !text().includes('The record changed since it was shown.') && text().includes('The 1930 photograph shows it too.')), 'triage conflict: Reload latest record shows the newer record');
  await click('Accept this proposal');
  check(await until(() => tag('Canal-01.jpg') === 'Accepted') && decisions().join() === 'decision:describe-pictures:Canal-01.jpg:accept:revision-1,decision:describe-pictures:Canal-01.jpg:accept:revision-1-changed', 'triage conflict: after reload the decision uses the newer revision');
  await scene('triage-empty', 'No proposals waiting for this task.');
  check(text().includes('Review is complete for this task.') && enabled('Organise accepted records') && !buttons('Accept checked (0)').length && text().includes('List topics · 3 waiting'), 'triage empty: says review is complete and keeps organisation and other tasks');
  await click('Organise accepted records'); check(calls.includes('explore'), 'triage empty: Organise accepted records opens Explore');
  // Shelf
  await scene('shelf-usual', 'External services');
  check(buttons('Remove').length === 3 && /7\.1 GB in MultiWell's own models/.test(text()), 'shelf: three installed, 7.1 GB');
  check(!/Candidate, not available yet/.test(text()) && !document.querySelector('[data-part=legend]'), 'model management contains no candidate backlog or legend');
  check(/Loaded in LM Studio/.test(text()) && /Qwen2\.5-VL 7B/.test(text()), 'shelf: LM Studio models listed');
  check(buttons('Add key…').length === 4 && /No key added/.test(text()), 'shelf: four services, no key');
  await click('Remove', 1);
  check(/switches off Find and Ask in every vault/.test(text()) && buttons('Remove it').length === 1 && buttons('Keep it').length === 1, 'shelf: Remove asks first and names what stops');
  check(!calls.some(c => c.startsWith('remove:')), 'shelf: nothing removed before the answer');
  check(/shared Hugging Face cache/.test(text()) && /would have to download it again/.test(text()), 'shelf: the question says the model is in the shared cache');
  await click('Keep it'); check(!/switches off Find and Ask/.test(text()) && !calls.some(c => c.startsWith('remove:')), 'shelf: Keep it changes nothing');
  await click('Remove', 1); await click('Remove it'); check(calls.includes('remove:embedding'), 'shelf: Remove it removes');
  check(await until(() => /Not installed/.test(text())), 'shelf: the row then says Not installed');
  removeFails = true; await scene('shelf-usual', 'External services'); await click('Remove', 0); await click('Remove it'); await delay(400);
  check(/MultiWell could not do that\. Nothing was changed\./.test(text()), 'shelf: a refused removal stays on screen after the refresh'); removeFails = false;
  await scene('shelf-fresh', 'No MultiWell models are on this Mac yet');
  check(buttons('Get').length === 3 && /0\.0 GB in MultiWell's own models/.test(text()), 'shelf fresh: three Get, 0 GB');
  await click('Get', 0); check(calls.includes('download:transcription'), 'shelf: Get downloads');
  await scene('shelf-downloading', 'carries on while you work');
  check(/1\.0 GB of 2\.5 GB/.test(text()) && buttons('Cancel').length === 1, 'shelf downloading: progress and Cancel');
  await scene('shelf-packages', 'cannot run');
  check(buttons('Check processing setup').length === 1 && /mlx_vlm/.test(text()), 'shelf packages: says which parts and offers Prepare this Mac');
  await click('Check processing setup'); check(calls.includes('processing'), 'Prepare this Mac opens processing');
  await scene('shelf-failed', 'Download failed');
  check(buttons('Try again').length === 1 && /Check the network and free space/.test(text()), 'shelf failed: Try again');
  await scene('shelf-lmoff', 'LM Studio is not running');
  check(buttons('Check again').length === 1 && !/Loaded in LM Studio/.test(text()), 'shelf lmoff: note, Check again, no model listed');
  await scene('shelf-keyadded', 'Key added');
  check(/held in the macOS Keychain/.test(text()) && /Leaves this Mac/.test(text()) && buttons('Remove key').length === 1 && buttons('Add key…').length === 3, 'shelf keyadded: row says so');
  await click('Remove key'); check(calls.includes('removeKey:openai'), 'Remove key deletes it');
  await scene('shelf-addkey', 'External services'); await click('Add key…', 0);
  check(/Add an OpenAI key/.test(text()) && /macOS Keychain on this Mac, never in the record/.test(text()), 'addkey: names the company, where it is held');
  const field = document.querySelector<HTMLInputElement>('input[type=password]')!; check(!!field, 'addkey: the key field is hidden');
  check(/the key alone is sent to OpenAI to check it works; no items are sent/.test(text()), 'addkey: says what is sent');
  setValue(field, 'sk-made-up-0123456789'); await delay(40);
  await click('Save key'); check(calls.includes('addKey:openai:21'), 'Save key sends the key to main');
  check(await until(() => !document.querySelector('[role=dialog]') && /Key added/.test(text())), 'addkey: dialog closes, row says Key added');
  check(!document.body.innerHTML.includes('sk-made-up'), 'addkey: the key is nowhere in the page afterwards');
  await scene('shelf-keyfailed', 'External services'); await click('Add key…', 0);
  setValue(document.querySelector<HTMLInputElement>('input[type=password]')!, 'sk-wrong-0123456789'); await delay(40); await click('Save key');
  check(await until(() => /OpenAI did not accept this key/.test(text())), 'keyfailed: says not accepted'); check(/Nothing was saved/.test(text()) && buttons('Save key').length === 1 && buttons('Cancel').length === 1, 'keyfailed: nothing saved, can try again or cancel');
  await click('Cancel'); check(!document.querySelector('[role=dialog]') && buttons('Add key…').length === 4, 'keyfailed: Cancel leaves no key');
  // Find
  await scene('find-this', 'Searched');
  check(/Searched 816 items of 1,340 in Housing histories\./.test(text()) && /Housing histories: 524 items are not searchable yet\./.test(text()), 'find this: says what was searched and what was not');
  await media('picture');
  check(await until(() => /Searched 10 pictures of 100 in Housing histories\./.test(text())), 'find this: under Pictures, counts only the pictures searched');
  check(/90 pictures are not searchable yet/.test(text()) && !/816|1,340|524/.test(text()), 'find this: under Pictures, nothing of other kinds is counted');
  await media('all');
  check(!document.querySelector('[data-part=vaulttag]'), 'find this: no vault names on results');
  check(/left out because the file changed or moved/.test(text()), 'find this: says results were dropped');
  check(/at 18:42/.test(text()) && /at 02:14/.test(text()), 'find this: results name their moment');
  document.querySelectorAll<HTMLButtonElement>('.mx-hit [data-anchor]')[0].click(); await delay(40);
  check(calls.includes('openHere:Interview 12.mp3:1122'), 'find this: opens at the exact moment');
  await click('Add to selection'); check(calls.some(c => c.startsWith('select:')), 'find this: adds to a selection');
  check(!/in the name/.test(text()), 'find this: by meaning does not mix in file names');
  await click('File names');
  check(await until(() => /File names of 1,240 items in Housing histories checked/.test(text())) &&
    calls.includes('find:names') && [...document.querySelectorAll('[data-anchor]')].map(button => button.textContent).join('|') === 'Open recording|Open recording',
    'find this: names use the engine listing and open files without a timed anchor');
  await scene('find-all', 'Searched');
  await click('All vaults');
  check(/Searched 1,028 items in 2 vaults\./.test(text()), 'find all: counts add up across searched vaults');
  check(/AI talks 2026: 88 items are not searchable yet\./.test(text()) && /Housing histories: 524 items are not searchable yet\./.test(text()), 'find all: each vault says what was not searched');
  check(document.querySelectorAll('[data-part=vaulttag]').length >= 2 && /AI talks 2026/.test(text()), 'find all: results name their vault');
  check(/Family photos is not searched: This vault is not open/.test(text()), 'find all: names the vault that was not searched and why');
  document.querySelectorAll<HTMLButtonElement>('.mx-hit [data-anchor]')[1].click(); await delay(40);
  check(calls.some(c => c.startsWith('openElsewhere:2')), 'find all: a result of another vault opens that vault');
  const elsewhere = locate(browseOf(), others[0] as never, `${hex(20)}/Notes.pdf`);
  check(elsewhere?.name === 'Notes.pdf', 'a result of another open vault resolves by folder id');
  check(locate(browseOf(), here as never, 'Interviews/Interview 12.mp3') === null && locate(browseOf(), here as never, `${hex(10)}/Interview 12.mp3`)?.name === 'Interview 12.mp3', 'a path resolves by folder id and not by folder name');
  await scene('find-some', 'not searched');
  check(/Family photos is not searched/.test(text()) && buttons('Make Family photos searchable…').length === 0, 'find some: no Make-searchable offer for a vault that is not this one');
  await scene('find-none', 'Nothing found');
  check(/does not show it is not there/.test(text()), 'find none: does not claim absence');
  for (const name of ['find-words', 'find-words-none']) {
    await scene(name, 'Searched');
    await click('Exact words');
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Find"]')!;
    setValue(input, 'footbridge'); await delay(20);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await delay(120);
    check(calls.includes('find:words'), `${name}: Exact words asks the engine for words`);
    check(await until(() => /Exact words searched in descriptions and notes of 12 records and 340 passages of text and transcripts, in Housing histories\./.test(text())), `${name}: the summary names the fields and counts searched`);
  }
  check(/No exact match in descriptions and notes of 12 records and 340 passages/.test(text()) && /does not show the words are not there/.test(text()) && !/Nothing found/.test(text()), 'find words none: does not claim absence');
  await scene('find-words', 'Searched');
  await click('Exact words');
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Find"]')!;
  setValue(input, 'footbridge'); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  check(await until(() => document.querySelectorAll('.mx-hit mark').length === 2), 'find words: results arrive with their marks');
  check([...document.querySelectorAll('.mx-hit mark')].map(mark => mark.textContent).join('|') === 'footbridge|Footbridge', 'find words: the engine\'s offsets mark the words');
  check(/Canal-01\.jpg in description/.test(text()) && /Interview 12\.mp3 at 12:30/.test(text()), 'find words: each result names its field or moment');
  await searchChecks(scene);
  await organiseChecks(scene);
  await processedDataChecks(scene);
  await processedCategoryChangeCheck(scene);
  document.getElementById('result')!.textContent = failures.length ? `FAIL\n${failures.join('\n')}` : 'PASS';
}

// ---- Make searchable and Explore (ticket 12: contracts `searchable` and `explore`) ----
// My pics: 70 items, 65 pictures without a description, nothing searchable by meaning yet (the walkthrough's synthetic counts).
function searchWorld(w: World, name: string): World {
  w.cover = { kinds: kinds(0, 0, 65, 0, 5), unreadable_records: 0 };
  const embed = (items: number, embedded = 0, words = 0) => ({ items, embedded, changed: 0, waiting: items - embedded, places: embedded, words });
  w.emb = { kinds: { image: embed(65), document: embed(5) }, total: embed(70), removed: 0, compatible: true };
  w.plan = { ...w.plan, items: 70, toDo: { image: 65, document: 5 }, coverage: w.emb, blocked: null, blocker: null, queueable: false, model: { ...w.plan.model, name: 'EmbeddingGemma 2' } };
  if (name === 'searchable-text') {
    w.cover.kinds.image!.fields = { description: 5 }; w.cover.kinds.document!.fields = { description: 2, transcript: 1 };
    w.emb = { kinds: { image: embed(65), document: embed(5, 3, 3) }, total: embed(70, 3, 3), removed: 0, compatible: true }; w.plan.coverage = w.emb;
  }
  if (name === 'searchable-blocked') {
    const at = new Date(); at.setHours(10, 42, 0, 0);
    w.plan.blocker = { operation: 'task', vaultId: hex(4), vaultName: 'Research archive', taskName: 'Read scanned text', updatedAt: at.toISOString(), state: 'processing', phase: 'task', completed: 18, queued: 120 };
    w.plan.blocked = 'Read scanned text in another vault is running (18 of 120 items). Availability is checked automatically.'; w.plan.queueable = true;
  }
  if (name === 'searchable-setup') {
    w.models[1] = own('embedding', 'EmbeddingGemma 2', 1.5, 'absent');
    w.plan.model = { ...w.plan.model, status: 'absent', downloadBytes: 1.5 * GB }; w.plan.blocked = 'Download EmbeddingGemma 2 first.';
    w.tasks = [task('Make searchable', ['image'], { source: 'multiwell', id: 'embedding' }, { id: 'make-searchable', scope: { type: 'vault' }, review: false, output: { kind: 'embedding', field: 'embedding' } })];
  }
  if (name === 'searchable-packages') {
    w.models[1] = own('embedding', 'EmbeddingGemma 2', 1.5, 'ready', { packages_ready: false, package_detail: 'local_search (sentence-transformers)' });
    w.plan.blocked = 'EmbeddingGemma 2 cannot run on this Mac yet: its parts are missing.';
    w.tasks = [task('Make searchable', ['image'], { source: 'multiwell', id: 'embedding' }, { id: 'make-searchable', scope: { type: 'vault' }, review: false, output: { kind: 'embedding', field: 'embedding' } })];
  }
  if (name === 'searchable-localoff') w.localOnly = false;
  if (name === 'searchable-remote') { w.localOnly = false; w.plan = { ...w.plan, runs: 'another-computer' as never, leaves: true as never }; }
  return w;
}
// Explore over My pics: four results the drawing names, one of each anchor; what each kind has made searchable.
const EXPLORE_COVER: EmbedCover = { kinds: {
  image: { items: 40, embedded: 8, changed: 0, waiting: 32, places: 8, words: 0 }, pdf: { items: 12, embedded: 1, changed: 0, waiting: 11, places: 4, words: 1 },
  document: { items: 8, embedded: 1, changed: 0, waiting: 7, places: 2, words: 1 }, audio: { items: 10, embedded: 2, changed: 0, waiting: 8, places: 6, words: 2 } },
  total: { items: 70, embedded: 12, changed: 0, waiting: 58, places: 20, words: 4 }, removed: 0, compatible: true };
const EXPLORE_HITS: FindHit[] = [
  hit('c#1', 'Canal-01.jpg', 1, { kind: 'image', place: {}, text: 'A footbridge crosses a canal.', match: { source: 'record:description', offsets: [[6, 12]] } }),
  hit('n#4', 'Notes.pdf', 1, { kind: 'pdf', place: { page: 4 }, text: 'The bridge was rebuilt beside the old crossing.', match: { source: 'place', offsets: [[4, 10]] } }),
  hit('w#2', 'Workshop.pptx', 1, { kind: 'document', place: { slide: 2 }, text: 'Bridges and crossings' }),
  hit('i#760', 'Interview-01.wav', 1, { kind: 'audio', place: { start: 760, end: 770 }, text: 'We walked over the bridge.', match: { source: 'place', offsets: [[19, 25]] } })];
let EXPLORE: ((vaults: string[], request: FindRequest) => FindAnswer) | null = null;
function exploreFind(name: string) {
  return (vaults: string[], request: FindRequest): FindAnswer => {
    const wanted = (kind: string) => !request.kinds || request.kinds.includes(kind as never);
    if (request.method === 'names') {
      const matches = [
        hit('here-1', 'Canal-01.jpg', 1, { kind: 'image', place: {}, text: null }),
        hit('here-2', 'Canal-02.jpg', 1, { kind: 'image', place: {}, text: null }),
        hit('there-1', 'Canal-03.jpg', 2, { kind: 'image', place: {}, text: null }),
      ].filter(entry => wanted(entry.kind) && vaults.includes(entry.vault_id));
      return { hits: matches, method: 'names', vaults: vaults.map(id => id === hex(3)
        ? { vault_id: id, searched: false, message: 'Its folders are not connected.' }
        : { vault_id: id, searched: true, names: {
          checked: request.kinds ? 1 : id === hex(1) ? 6 : 4,
          matched: matches.filter(hit => hit.vault_id === id).length,
          incomplete: id === hex(2),
        } }) };
    }
    const words = request.method === 'words';
    const none = name === 'explore-none' || request.query === 'zeppelin';
    // Exact words find the literal word only: "Bridges" on the slide is not "bridge".
    const hits = none ? [] : EXPLORE_HITS.filter(entry => wanted(entry.kind) && (!words || entry.match)).map(entry => words ? entry : { ...entry, match: undefined });   // meaning hits carry no match
    const kindsHeld = Object.fromEntries(Object.entries(EXPLORE_COVER.kinds).filter(([kind]) => wanted(kind)).map(([kind, line]) => [kind, { items: line!.embedded, places: line!.places }]));
    const pictures = wanted('image'), papers = wanted('pdf') || wanted('document'), spoken = wanted('audio');
    const cover = { records: (pictures ? 8 : 0) + (papers ? 1 : 0), fields: { 'record:description': (pictures ? 8 : 0) + (papers ? 1 : 0), note: pictures ? 2 : 0 }, places: (papers ? 6 : 0) + (spoken ? 6 : 0), passages: 0 };
    return { hits, method: words ? 'words' : 'meaning', vaults: vaults.map(id => id === hex(1) ? { vault_id: id, searched: true, ...(words ? { words: cover } : { kinds: kindsHeld }) }
      : { vault_id: id, searched: false, message: 'This vault is not open, or its record folder is not connected.' }) };
  };
}
const exploreBrowse = (): BrowseController => ({ state: { collections: { [hex(11)]: { items: [item('Canal-01.jpg', 'image'), item('Canal-02.jpg', 'image'), item('Street-02.jpg', 'image'), item('Notes.pdf', 'pdf'), item('Workshop.pptx', 'document'), item('Interview-01.wav', 'audio')] } }, selectedIds: [] as string[] },
  group: { key: 'g', focus: null }, toggle: (id: string) => { calls.push(`select:${id}`); } }) as unknown as BrowseController;

async function searchChecks(scene: (name: string, ready: string) => Promise<void>) {
  const review = (part: string) => (document.querySelector(`[data-review="${part}"]`)?.textContent ?? '').trim();
  const coverage = () => (document.querySelector('.mx-ex-side [data-part=coverage]')?.textContent ?? '').replace(/\s+/g, ' ');
  const rows = () => [...document.querySelectorAll('.mx-ex-main .mx-hit')];
  const anchors = () => [...document.querySelectorAll<HTMLButtonElement>('.mx-hit [data-anchor]')].map(b => b.textContent);
  const countLine = () => document.querySelector('[data-part=count]')?.textContent ?? '';
  const enabled = (label: string) => buttons(label).some(b => !b.disabled);
  const status = () => (document.querySelector('.aw-status-l')?.textContent ?? '').replace(/\s+/g, ' ').trim();

  // Make searchable — by meaning (contract `searchable:meaning`).
  await scene('searchable-meaning', 'Run review');
  check(await until(() => text().includes('Current coverage: 0 of 70 items.')), 'searchable meaning: the meaning card says its coverage from the engine');
  check(/Uses extracted document text, pictures, sampled video frames and transcripts/.test(text()) && /Literal text inside readable records and transcripts/.test(text()), 'searchable: both cards say what they read');
  check(review('scope') === 'My pics · 70 items to check', `searchable meaning: scope includes pictures without prior descriptions (${review('scope')})`);
  check(review('model') === 'EmbeddingGemma 2 · on this Mac' && /^Not measured on this Mac yet/.test(review('time')) && review('leaves') === 'No', 'searchable meaning: model on this Mac, time not promised, nothing leaves');
  check(await until(() => enabled('Run reviewed work')) && !buttons('Show which job').length && !buttons('Review requirement').length, 'searchable meaning: Run is offered and no gate shows');
  await click('Run reviewed work');
  check(calls.includes('makeSearchable'), 'searchable meaning: Run reviewed work starts Make searchable');
  // Exact words (contract `searchable:text`).
  await scene('searchable-text', 'Run review');
  await click('Exact words');
  check(await until(() => text().includes('Record text: descriptions in 7 records and transcripts in 1 record. Notes and tags: not counted until you search.')), 'searchable text: record fields are counted from the record');
  check(text().includes('Text inside items: 3 of 70 items have words in the search index.'), 'searchable text: words inside items come from the engine\'s words count');
  check(review('model') === 'None: exact words need no model' && review('leaves') === 'No' && !buttons('Run reviewed work').length, 'searchable text: no model, nothing to run, nothing leaves');
  check(review('scope') === 'My pics · 70 items to check; 60 pictures need usable descriptions', 'searchable text: the scope counts the pictures still without descriptions');
  await click('Explore exact words');
  check(calls.includes('explore:words'), 'searchable text: Explore exact words opens Explore on exact words');
  // Blocked: a job claims the worker (contract `searchable:blocked`).
  await scene('searchable-blocked', 'Run review');
  check(await until(() => buttons('Show which job').length === 1) && /A job claims the worker/.test(text()) && buttons('Run reviewed work').every(b => b.disabled), 'searchable blocked: Run stays off; the gate names a job');
  await click('Show which job');
  check(calls.includes('view:blocker'), 'searchable blocked: Show which job opens the blocker view');
  // Setup: the search model is missing (contract `searchable:setup`).
  await scene('searchable-setup', 'Run review');
  check(await until(() => buttons('Get the search model in Settings…').length === 1) && /Required processing is unavailable\. Download EmbeddingGemma 2 first\./.test(text()), 'searchable setup: the requirement is named in the engine\'s words');
  check(!buttons('Show which job').length && buttons('Run reviewed work').every(b => b.disabled) && review('model') === 'EmbeddingGemma 2 · not on this Mac yet · About 1.5 GB to download', 'searchable setup: no job is claimed and the weight download is shown');
  await click('Get the search model in Settings…');
  check(calls.includes('settings:models'), 'searchable setup: the missing model opens Settings Models');
  // searchable:setup with the search packages missing: prepared for this vault's own search task, from the gate.
  await scene('searchable-packages', 'Run review');
  check(await until(() => buttons('Review what this task needs').length === 1) && !!document.querySelector('[data-gate="setup"] .pt-prepare'), 'searchable packages: the setup gate offers to prepare the search task\'s packages');
  await click('Review what this task needs');
  check(await until(() => calls.includes('setup:inspect:here:make-searchable')) && await until(() => /412,345,678 bytes/.test(text())), 'searchable packages: planned by vault and the search task only, with the plan\'s exact bytes');
  check(!calls.some(c => /^(create|run|sample|makeSearchable)/.test(c)) && buttons('Run reviewed work').every(b => b.disabled), 'searchable packages: reviewing saves and runs nothing; Run waits');
  // Content leaves this Mac: No only when it is true.
  await scene('searchable-localoff', 'Run review');
  check(await until(() => review('leaves') === 'No'), 'searchable: with Local only off, a model on this Mac still sends nothing');
  await scene('searchable-remote', 'Run review');
  check(await until(() => review('model').includes('another-computer')) && review('leaves') !== 'No' && /Not confirmed/.test(review('leaves')), 'searchable: when the work may leave this Mac, No is not claimed');

  // Explore — by meaning (contract `explore:semantic`).
  await scene('explore-meaning', 'Searched');
  check(document.querySelector('[data-part=method] button[aria-pressed=true]')?.textContent === 'By meaning' && buttons('Exact words').length === 1 && buttons('File names').length === 1, 'explore meaning: the three methods, By meaning chosen');
  check(coverage().includes('By meaning · My pics · all media') && coverage().includes('Searched 12 items of 70 in My pics.') && coverage().includes('My pics: 58 items are not searchable yet.'), `explore meaning: coverage names method, vault, media and counts (${coverage()})`);
  check(rows().length === 4 && countLine() === '4 results.', 'explore meaning: four rows and their count');
  check(anchors().join('|') === 'Open picture|Open page 4|Open slide 2|Open at 12:40', `explore meaning: each result has its explicit anchor (${anchors().join('|')})`);
  await media('picture');
  check(await until(() => rows().length === 1) && countLine() === '1 result.' && calls.includes(`find:meaning:image:1`), 'explore meaning: Pictures changes the rows and the count');
  check(coverage().includes('By meaning · My pics · pictures') && coverage().includes('Searched 8 pictures of 40 in My pics.') && rows().length > 0, 'explore meaning: coverage stays beside the results, counted for pictures');
  await click('Open picture');
  check(calls.includes('openHere:Canal-01.jpg'), 'explore meaning: Open picture opens the picture');
  await media('document');
  check(await until(() => rows().length === 2) && anchors().join('|') === 'Open page 4|Open slide 2' && coverage().includes('Searched 2 documents of 20 in My pics.'), 'explore meaning: Documents and slides shows pages and slides');
  await click('Open slide 2');
  check(calls.includes('openHere:Workshop.pptx'), 'explore meaning: Open slide 2 opens the presentation');
  await media('recording');
  check(await until(() => anchors().join('|') === 'Open at 12:40') && countLine() === '1 result.', 'explore meaning: Recordings shows the moment');
  await click('Process missing coverage');
  check(calls.includes('makeSearchable?'), 'explore meaning: Process missing coverage opens Make searchable');
  check([...document.querySelectorAll('[data-part=views] button')].map(b => `${b.textContent}:${b.getAttribute('aria-pressed')}`).join() === 'Files:false,Process and triage:false,Explore:true', 'explore: the toolbar is the vault\'s three places, Explore pressed');
  check(await until(() => status() === 'My pics · 12 of 70 searchable by meaning · Records: My pics record'), `explore: the bottom status is the vault status (${status()})`);
  check(!!document.querySelector('.mx-ex-side input[aria-label="Find"]') && !document.querySelector('.aw-find'), 'explore: the search box is in the content, beside method and scope');
  await click('Process and triage'); check(calls.includes('models'), 'explore: Process and triage is one click away');
  // Exact words (contract `explore:text`).
  await scene('explore-words', 'Exact words searched');
  check(calls.includes('find:words::1') && document.querySelector('[data-part=method] button[aria-pressed=true]')?.textContent === 'Exact words', 'explore words: opens on Exact words and asks the engine for words');
  check(coverage().includes('Exact words · My pics · all media') && coverage().includes('Exact words searched in descriptions and notes of 9 records and 12 passages of text and transcripts, in My pics.'), `explore words: coverage names fields and counts (${coverage()})`);
  check(rows().length === 3 && countLine() === '3 results.' && anchors().join('|') === 'Open picture|Open page 4|Open at 12:40', 'explore words: literal matches with their anchors');
  await media('picture');
  check(await until(() => rows().length === 1) && coverage().includes('Exact words searched in descriptions and notes of 8 records, in My pics.') && countLine() === '1 result.', 'explore words: Pictures changes rows, count and coverage');
  // File names (contract `explore:names`).
  await scene('explore-names', 'File names of');
  check(coverage().includes('File names · My pics · all media') && coverage().includes('File names of 6 items in My pics checked. No text inside records was searched.'), `explore names: coverage says only names were checked (${coverage()})`);
  check(rows().length === 2 && anchors().join('|') === 'Open picture|Open picture' && countLine() === '2 results.' &&
    calls.includes('find:names::1'), 'explore names: This vault asks the engine for file names and shows its two matching names');
  check(enabled('All vaults'), 'explore names: All vaults is enabled');
  await click('All vaults');
  check(await until(() => rows().length === 3) && calls.includes('find:names::3'), 'explore names: All vaults asks for every vault');
  check([...document.querySelectorAll('[data-part=vaulttag]')].map(node => node.textContent).join('|') === 'My pics|My pics|AI talks 2026',
    'explore names: every multi-vault result names its vault');
  check(coverage().includes('Family photos is not searched: Its folders are not connected.') &&
    coverage().includes('AI talks 2026: The file name listing did not finish.'), 'explore names: away and incomplete vaults have separate coverage');
  if (anchors().length === 3) {
    await click('Open picture', 2);
    check(calls.includes('openElsewhere:Canal-03.jpg'), 'explore names: the other vault result opens there');
  }
  const target = [...document.querySelectorAll<HTMLLabelElement>('[data-part=scope] details label')].find(label => label.textContent === 'Family photos');
  const checkbox = target?.querySelector('input');
  check(!!checkbox && !checkbox.disabled, 'explore names: Choose vaults is enabled');
  checkbox?.click();
  check(await until(() => calls.includes('find:names::2') && !coverage().includes('Family photos')), 'explore names: the chosen scope asks for two vaults');
  await media('recording');
  check(await until(() => !!document.querySelector('[data-part=none]')) && rows().length === 0 &&
    coverage().includes('File names of 2 recordings in 2 vaults checked.'), 'explore names: Recordings leaves no rows and keeps coverage');
  await click('Broaden and search again');
  check(await until(() => rows().length === 3) && document.querySelector<HTMLSelectElement>('select[aria-label="Media"]')!.value === 'all', 'explore names: Broaden returns to all vaults and all media');
  // No results (contract `explore:none`).
  await scene('explore-none', 'No result within this scope');
  check(/Check coverage before concluding absence/.test(text()) && /Nothing found in the 12 items searched\. That does not show it is not there\./.test(text()), 'explore none: says so without claiming absence');
  check(coverage().includes('By meaning · My pics · all media') && coverage().includes('Searched 12 items of 70 in My pics.'), 'explore none: scope and coverage stay');
  check(enabled('Broaden and search again') && enabled('Process missing coverage'), 'explore none: offers Broaden and Process missing coverage');
  await click('Broaden and search again');
  check(await until(() => calls.includes('find:meaning::3')) && /all 3 vaults/.test(coverage()) && /is not searched: This vault is not open/.test(coverage()), 'explore none: Broaden searches every vault and says which were not searched');
  await click('Exact words');
  check(await until(() => /No exact match in descriptions and notes of 9 records/.test(text())) && !!document.querySelector('[data-part=none]') && coverage().includes('Exact words · all 3 vaults · all media'), 'explore none: Exact words keeps the scope and says what it searched');
  await click('Process missing coverage');
  check(calls.includes('makeSearchable?'), 'explore none: Process missing coverage opens Make searchable');
}

// ---- Organise and a saved gallery (ticket 14: contracts `organise` categories, gallery, empty and `explore:gallery`) ----
const pick = async (label: string, value: string) => { const el = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value); el.dispatchEvent(new Event('change', { bubbles: true })); await delay(80); };
const orgRowOf = (name: string) => document.querySelector<HTMLElement>(`.og-row[data-path$="/${name}"]`);
const tagsOf = (el: Element | null, by: string) => [...(el?.querySelectorAll(`.og-row-head .og-tag[data-by=${by}]`) ?? [])].map(tag => tag.textContent);
const within = async (el: HTMLElement | null, label: string) => { const b = [...(el?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(entry => entry.textContent === label); if (!b) throw new Error(`no ${label}`); b.click(); await delay(80); };
const tiles = () => [...document.querySelectorAll('.og-saved article b')].map(b => b.textContent);
const orgStatus = () => document.querySelector('[data-org-status]')?.textContent ?? '';
async function intoOrganise() { await click('Organise accepted records'); await until(() => text().includes('Organise — reusable ways into the archive')); }

async function organiseChecks(scene: (name: string, ready: string) => Promise<void>) {
  // Categories (contract `organise:categories`): several memberships per item, the person's apart from the model's.
  await scene('organise-categories', 'Saved views');
  check(/No saved gallery yet/.test(text()) && !/not available yet/.test(text().replace('Adding moments to a playlist is not available yet.', '')), 'organise: Explore offers saved views and no longer says organisation is not available');
  await intoOrganise();
  check(['Categories', 'Playlist', 'Gallery'].every(label => buttons(label).some(b => b.getAttribute('role') === 'tab')) && buttons('Categories')[0].getAttribute('aria-pressed') === 'true', 'organise: three tabs, Categories first');
  check(await until(() => !!orgRowOf('Canal-01.jpg')), 'organise categories: items are listed with their categories');
  check(tagsOf(orgRowOf('Canal-01.jpg'), 'person').join() === 'Waterways,Bridges' && tagsOf(orgRowOf('Canal-01.jpg'), 'model').join() === 'bridge', `organise categories: Canal-01.jpg belongs to two of the person's categories and one accepted from a model (${tagsOf(orgRowOf('Canal-01.jpg'), 'person')})`);
  check(text().includes('One item can belong to several categories.'), 'organise categories: says an item can belong to several');
  check(!!document.querySelector('.mx-fbar') && document.querySelectorAll('.aw-bar').length <= 1, 'organise: a view of the Explore place, no extra top bar');
  // Add a category to Street-02.jpg: only the person's tags go to the engine, with the record's revision.
  await within(orgRowOf('Street-02.jpg'), 'Edit categories');
  check(await until(() => !!document.querySelector('[data-part=edit-categories] input')), 'organise categories: the editor opens with the record read');
  setValue(document.querySelector<HTMLInputElement>('[data-part=edit-categories] input')!, 'Night'); await delay(40);
  await click('Add'); await click('Save categories');
  check(await until(() => calls.includes('setCategories:Street-02.jpg:Streets+Night:r0')), `organise categories: Save sends the person's categories and the revision shown (${calls.filter(c => c.startsWith('setCategories')).join()})`);
  check(await until(() => tagsOf(orgRowOf('Street-02.jpg'), 'person').join() === 'Streets,Night') && orgStatus().includes('Categories saved for Street-02.jpg.'), 'organise categories: the saved categories are read back and said');
  // A record changed since it was shown is a conflict with a way to reload; the model's categories stay out of it.
  await within(orgRowOf('Canal-01.jpg'), 'Edit categories');
  check(await until(() => /Accepted from a model's suggestions: bridge\. These change only in triage\./.test(text())), 'organise categories: model categories are shown apart and are not editable here');
  ORG!.records[`${hex(10)}/Canal-01.jpg`] = 'r-elsewhere';
  await click('Remove Bridges'); await click('Save categories');
  check(await until(() => text().includes(STALE_RECORD)) && buttons('Reload this record').length === 1, 'organise categories: a stale record is refused in words, with Reload this record');
  check(tagsOf(orgRowOf('Canal-01.jpg'), 'person').join() === 'Waterways,Bridges', 'organise categories: nothing changed on a conflict');
  await click('Reload this record');
  check(await until(() => buttons('Save categories').length === 1), 'organise categories: the record is read again');
  await click('Remove Bridges'); await click('Save categories');
  check(await until(() => calls.includes('setCategories:Canal-01.jpg:Waterways:r-elsewhere')) && await until(() => tagsOf(orgRowOf('Canal-01.jpg'), 'model').join() === 'bridge'), 'organise categories: after reloading the change is saved; the model category stays');
  await click('Review suggested categories');
  check(calls.includes('triage:suggest-categories'), 'organise categories: Review suggested categories opens triage for the tags task');
  await click('Playlist');
  check(text().includes('No playlist yet.') && !text().includes('not available yet'), 'organise playlist: an empty vault says there is no playlist yet and how to add one');

  // Gallery (contract `organise:gallery`): a name keeps category, kind and layout; an empty name cannot be saved.
  await click('Gallery');
  check(buttons('Save gallery')[0]?.disabled === true && text().includes('Give the gallery a name to save it.'), 'organise gallery: an empty name cannot be saved');
  await pick('Gallery category', 'Waterways'); await pick('Gallery media', 'picture');
  check(await until(() => calls.includes('archive:Waterways:image')) && await until(() => document.querySelectorAll('.og-main article').length === 2), 'organise gallery: the preview asks for the category and kind');
  check(document.querySelector('[data-part=gallery-words]')?.textContent === 'Pictures · Waterways · gallery', 'organise gallery: says what the gallery holds');
  setValue(document.querySelector<HTMLInputElement>('[data-org-name]')!, '   '); await delay(40);
  check(buttons('Save gallery')[0].disabled, 'organise gallery: a name of spaces is no name');
  setValue(document.querySelector<HTMLInputElement>('[data-org-name]')!, 'Canals and bridges'); await delay(40);
  check(buttons('Open in Explore')[0].disabled, 'organise gallery: nothing to open before it is saved');
  await click('Save gallery');
  const sent = calls.find(c => c.startsWith('saveOrganisation:'));
  check(sent === `saveOrganisation:${JSON.stringify({ type: 'gallery', name: 'Canals and bridges', filter: { category: 'Waterways', kinds: ['image'] }, layout: 'gallery' })}:null`, `organise gallery: Save sends the name, category, kind and layout with the revision shown (${sent})`);
  check(await until(() => orgStatus().includes('Saved “Canals and bridges”')) && !!document.querySelector('.og-list-saved li'), 'organise gallery: saved, and listed');
  await click('Open in Explore');
  check(await until(() => document.querySelector('[data-saved-name]')?.textContent === 'Canals and bridges'), 'explore gallery: Open in Explore reopens it by its name');
  check(await until(() => tiles().join() === 'Canal-01.jpg,Canal-02.jpg') && document.querySelector('.og-saved [data-layout]')?.getAttribute('data-layout') === 'gallery', `explore gallery: its category, kind and layout (${tiles()})`);
  check(document.querySelector<HTMLSelectElement>('select[aria-label="Media"]')!.value === 'picture' && /My pics · pictures/.test(document.querySelector('[data-part=searchscope]')?.textContent ?? ''), 'explore gallery: Explore\'s media and coverage line follow the gallery\'s kind');
  // Change it to a list; someone else's save in between is a conflict, said in words, with a reload.
  await click('Change organisation');
  check(await until(() => document.querySelector<HTMLInputElement>('[data-org-name]')?.value === 'Canals and bridges') && buttons('Save changes').length === 1, 'organise gallery: Change organisation opens it to change');
  await click('List');
  ORG!.revision = 'rev-elsewhere';
  await click('Save changes');
  check(await until(() => orgStatus() === STALE_ORG) && buttons('Reload saved organisation').length === 1, 'organise gallery: a stale revision is a conflict with a sentence and Reload');
  await click('Reload saved organisation'); await delay(60);
  await click('Save changes');
  check(await until(() => calls.some(c => c.startsWith('saveOrganisation:') && c.includes('"id":"f') && c.includes('"layout":"list"') && c.endsWith(':rev-elsewhere'))), 'organise gallery: after reloading the change saves under the new revision, keeping its id');
  await click('Open in Explore');
  check(await until(() => document.querySelector('.og-saved [data-layout]')?.getAttribute('data-layout') === 'list'), 'explore gallery: reopens as the list it was saved as');
  await click('Close gallery');
  check(await until(() => [...document.querySelectorAll('[data-part=saved-views] button[data-gallery]')].length === 1), 'explore: the closed gallery is a saved view again');
  // Remove asks first, then removes; records are not touched.
  await intoOrganise(); await click('Gallery');
  await within(document.querySelector('.og-list-saved li'), 'Remove');
  await click('Remove “Canals and bridges”');
  check(await until(() => calls.some(c => c.startsWith('removeOrganisation:'))) && await until(() => text().includes('No saved organisation yet. Name your first view.')), 'organise: Remove asks, removes, and the empty state returns');

  // Empty (contract `organise:empty`): nothing saved, and no task suggests categories.
  await scene('organise-empty', 'Saved views');
  await intoOrganise(); await click('Gallery');
  check(await until(() => text().includes('No saved organisation yet. Name your first view.')), 'organise empty: says nothing is saved yet');
  await click('Categories');
  check(buttons('Review suggested categories')[0]?.disabled === true && text().includes('No task in this vault suggests categories yet.'), 'organise empty: no tags task, so review is not offered');

  // A saved gallery reopened in Explore (contract `explore:gallery`).
  await scene('explore-gallery', 'Canals and bridges');
  const view = document.querySelector<HTMLButtonElement>('[data-part=saved-views] button[data-gallery]');
  check(!!view && /Pictures · Waterways · gallery/.test(view.textContent ?? ''), 'explore gallery: the saved view names what it holds');
  view?.click();
  check(await until(() => document.querySelector('[data-saved-name]')?.textContent === 'Canals and bridges' && tiles().join() === 'Canal-01.jpg,Canal-02.jpg'), 'explore gallery: reopens with its category, kind and layout');
  check(calls.includes('archive:Waterways:image'), 'explore gallery: asks the engine for its category and kind');
  await within(document.querySelector('.og-saved article'), 'Open original');
  check(calls.includes('openHere:Canal-01.jpg'), 'explore gallery: an item opens its original');
}

const PROCESSED_TAG = 'Clockwork orchards';
const FIRST_RECORD = 'An invented orchard record.';
const RECOVERED_RECORD = 'A second orchard record.';
const LATER_RECORD = 'A later orchard record.';
const PROCESSED_REFUSAL = 'The next batch of accepted records could not be read.';
const FIRST_REFUSAL = 'The first batch of accepted records could not be read.';
const processedPanel = () => document.querySelector<HTMLElement>('section[aria-label="Explore accepted records"]');
const processedCategory = () => processedPanel()?.querySelector('select');
const processedAlert = () => processedPanel()?.querySelector('[role="alert"]')?.textContent ?? '';
const processedButtons = (label: string) => buttons(label).filter(button => processedPanel()?.contains(button));

function chooseProcessedCategory(tag: string) {
  const select = processedCategory();
  if (!select) throw new Error('The processed-data category picker did not render.');
  select.value = tag;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

async function processedDataChecks(scene: (name: string, ready: string) => Promise<void>) {
  let refusedNext = false;
  let refuseFirst = false;
  const request = (offset: number, tag = PROCESSED_TAG) => `processed:${hex(1)}:${offset}:${tag}`;
  const reads = () => calls.filter(call => call.startsWith('processed:'));
  processedRead = async (vault, offset, tag) => {
    calls.push(`processed:${vault}:${offset}:${tag ?? ''}`);
    if (offset === 0 && !tag && refuseFirst) {
      refuseFirst = false;
      throw refusedBy('archiveItems', FIRST_REFUSAL);
    }
    if (offset === 25 && tag === PROCESSED_TAG && !refusedNext) {
      refusedNext = true;
      throw refusedBy('archiveItems', PROCESSED_REFUSAL);
    }
    const description = offset === 25 ? RECOVERED_RECORD : offset === 103 ? LATER_RECORD : FIRST_RECORD;
    return {
      items: offset === 71 ? [] : [orgRow(`Invented-orchard-${offset}.jpg`, 'image', [PROCESSED_TAG], [], description)],
      categories: [PROCESSED_TAG], nextOffset: offset === 0 ? 25 : offset === 25 ? 71 : offset === 71 ? 103 : null, unreadable: 0,
    };
  };
  try {
    await scene('explore-processed', FIRST_RECORD);
    chooseProcessedCategory(PROCESSED_TAG);
    check(await until(() => calls.includes(request(0)) && processedButtons('Next records').length === 1),
      'processed data: the selected category starts at offset 0 and offers Next records');
    await click('Next records');
    check(await until(() => processedAlert().includes(PROCESSED_REFUSAL)),
      'processed data: refusal is visible after selecting Next records');
    check(calls.includes(request(25)) && processedCategory()?.value === PROCESSED_TAG
      && processedButtons('Previous records').length === 1,
    'processed data: the bridge refused offset 25 in Clockwork orchards and Previous records remains');
    check(processedButtons('Retry this batch').length === 1,
      `processed data: refused offset 25 needs Retry this batch (alert: "${processedAlert()}" | Next records: ${processedButtons('Next records').length} | Retry this batch: ${processedButtons('Retry this batch').length})`);
    check(!text().includes('No matching accepted records in this batch.'),
      'processed data: a refused read does not claim the batch is empty');

    if (processedButtons('Retry this batch').length) {
      await click('Retry this batch');
      check(await until(() => text().includes(RECOVERED_RECORD) && processedButtons('Next records').length === 1),
        'processed data: retry shows the recovered row and offers its next cursor');
      check(reads().join('|') === [request(0, ''), request(0), request(25), request(25)].join('|')
        && processedCategory()?.value === PROCESSED_TAG && !processedAlert() && processedButtons('Retry this batch').length === 0
        && processedButtons('Previous records').length === 1,
      'processed data: retry asks for the same vault, category and offset and clears the refusal on success');
      await click('Next records');
      check(await until(() => reads().at(-1) === request(71)
        && text().includes('No matching accepted records in this batch. Continue to the next records.')),
      'processed data: Next records follows the recovered cursor to an empty batch with another page');
      check(!processedAlert() && processedButtons('Retry this batch').length === 0 && processedButtons('Next records').length === 1,
        'processed data: an empty batch with a cursor offers Next records, with no refusal or Retry this batch');
      await click('Next records');
      check(await until(() => reads().at(-1) === request(103) && text().includes(LATER_RECORD)),
        'processed data: the empty batch still leads to the next rows');
      await click('Previous records');
      check(await until(() => reads().at(-1) === request(71) && text().includes('No matching accepted records in this batch.')),
        'processed data: Previous records returns to the empty batch');
      await click('Previous records');
      check(await until(() => reads().at(-1) === request(25) && text().includes(RECOVERED_RECORD)),
        'processed data: Previous records returns to the recovered batch');
      await click('Previous records');
      check(await until(() => reads().at(-1) === request(0) && text().includes(FIRST_RECORD))
        && processedButtons('Previous records').length === 0,
      'processed data: retry leaves exactly one history entry for each forward step');
    }

    refuseFirst = true;
    await scene('explore-processed', FIRST_REFUSAL);
    check(processedAlert().includes(FIRST_REFUSAL) && processedButtons('Previous records').length === 0
      && processedButtons('Retry this batch').length === 1, 'processed data: a refused first batch offers Retry this batch');
    if (processedButtons('Retry this batch').length) {
      await click('Retry this batch');
      check(await until(() => text().includes(FIRST_RECORD) && processedButtons('Next records').length === 1)
        && reads().join('|') === [request(0, ''), request(0, '')].join('|') && processedButtons('Previous records').length === 0,
      'processed data: first-batch retry reads offset 0 again and leaves Previous records unavailable');
    }
  } finally {
    processedRead = undefined;
  }
}

async function processedCategoryChangeCheck(scene: (name: string, ready: string) => Promise<void>) {
  const otherTag = 'Tin gardens';
  const otherRecord = 'An invented garden record.';
  const categories = [PROCESSED_TAG, otherTag];
  let held = false;
  const pending: { release?: () => void } = {};
  processedRead = async (vault, offset, tag) => {
    calls.push(`processed:${vault}:${offset}:${tag ?? ''}`);
    const first = { items: [orgRow('Orchard.jpg', 'image', [PROCESSED_TAG], [], FIRST_RECORD)], categories, nextOffset: 25, unreadable: 0 };
    if (tag === otherTag) {
      return { items: [orgRow('Garden.jpg', 'image', [otherTag], [], otherRecord)], categories: [otherTag], nextOffset: null, unreadable: 0 };
    }
    if (offset !== 25) return first;
    if (!held) {
      held = true;
      throw refusedBy('archiveItems', PROCESSED_REFUSAL);
    }
    return new Promise<ArchivePage>(resolve => {
      pending.release = () => resolve({ ...first, items: [orgRow('Late-orchard.jpg', 'image', [PROCESSED_TAG], [], RECOVERED_RECORD)], nextOffset: 71 });
    });
  };
  try {
    await scene('explore-processed', FIRST_RECORD);
    chooseProcessedCategory(PROCESSED_TAG);
    check(await until(() => calls.includes(`processed:${hex(1)}:0:${PROCESSED_TAG}`) && processedButtons('Next records').length === 1),
      'processed data category switch: the first category offers Next records');
    await click('Next records');
    check(await until(() => processedAlert().includes(PROCESSED_REFUSAL)) && processedButtons('Retry this batch').length === 1,
      'processed data category switch: the refused batch can be retried');
    if (!processedButtons('Retry this batch').length) return;
    await click('Retry this batch');
    check(await until(() => !!pending.release), 'processed data category switch: retry is still awaiting a bridge reply');
    check([...processedCategory()?.options ?? []].some(option => option.value === otherTag),
      'processed data category switch: a different category remains selectable while the retry is pending');
    chooseProcessedCategory(otherTag);
    check(await until(() => calls.includes(`processed:${hex(1)}:0:${otherTag}`) && text().includes(otherRecord)),
      'processed data category switch: the new category starts at offset 0');
    pending.release?.();
    await delay(60);
    check(processedCategory()?.value === otherTag && text().includes(otherRecord) && !text().includes(RECOVERED_RECORD)
      && !processedAlert() && processedButtons('Previous records').length === 0 && processedButtons('Next records').length === 0,
    'processed data category switch: the late retry cannot replace the new category rows, cursor or history');
  } finally {
    pending.release?.();
    processedRead = undefined;
  }
}

const scene = location.hash.slice(1);
if (!scene || scene === 'check') void checks().catch(error => { document.getElementById('result')!.textContent = `FAIL\n${String(error)}\n${failures.join('\n')}`; });
else {
  draw(scene);
  // A screenshot of a triage state that follows a press: conflict and decided press Accept; pending checks one item.
  const box = () => document.querySelector<HTMLInputElement>('.tq-list input[type=checkbox]');
  if (scene === 'triage-conflict' || scene === 'triage-decided') void until(() => !!box()).then(() => { box()!.click(); return delay(60); }).then(() => buttons('Accept this proposal')[0]?.click());
  if (scene === 'triage-pending') void until(() => !!box()).then(() => box()!.click());
  // Sample comparison: models shows B chosen; draft is B promoted into the task view, not saved.
  if (scene === 'compare-models' || scene === 'compare-draft') void until(() => buttons('Choose B').some(b => !b.disabled)).then(() => { buttons('Choose B')[0].click(); return delay(60); })
    .then(() => { if (scene === 'compare-draft') buttons('Use chosen candidate')[0]?.click(); });
  // Organise: the categories, gallery and empty states; a saved gallery reopened in Explore.
  if (scene.startsWith('organise-')) void until(() => buttons('Organise accepted records').length > 0).then(() => buttons('Organise accepted records')[0].click()).then(() => delay(150)).then(() => {
    if (scene === 'organise-gallery') buttons('Edit')[0]?.click();
    if (scene === 'organise-empty') buttons('Gallery')[0]?.click(); });
  if (scene === 'explore-gallery') void until(() => !!document.querySelector('[data-part=saved-views] button[data-gallery]')).then(() => document.querySelector<HTMLButtonElement>('[data-part=saved-views] button[data-gallery]')!.click());
  if (scene === 'task-saved') void until(() => buttons('Save for later').some(b => !b.disabled)).then(() => buttons('Save for later')[0].click());
  // Failed items: retry shows the changed-source reason chosen and two of its rows checked.
  if (scene === 'failures-retry') void until(() => document.querySelectorAll('[data-failures] .chip').length === 3).then(() => chip(CHANGED_REASON.replace(/\.$/, '')))
    .then(() => until(() => document.querySelectorAll('[data-failure-row]').length === 5)).then(() => tickFailed('Canal-01.jpg')).then(() => tickFailed('Canal-03.jpg'));
  if (scene.startsWith('task-prepare-')) void (async () => {
    await until(() => buttons('Review what this task needs').length > 0); await click('Review what this task needs');
    await until(() => !!document.querySelector('.pt-prepare-ack'));
    if (scene === 'task-prepare-review') { document.querySelector<HTMLInputElement>('.pt-prepare-ack input')?.click(); return; }
    for (const box of document.querySelectorAll<HTMLInputElement>('.pt-prepare-ack input')) box.click();
    await delay(60); await click('Download and install for this task');
    if (scene === 'task-prepare-running') return;
    await until(() => buttons('Use the prepared packages').length > 0); await click('Use the prepared packages');
  })();
}
