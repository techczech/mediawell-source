'use strict';
// The real local-model journey of the hidden packaged-app check: the pinned catalogue
// models, local routes only, on the three synthetic bundled media. It uses the typed
// content seam for downloads (with licence acceptance by name), import, processing,
// search, a grounded answer, a whole-source summary, evidence and Markdown export.
// It records identifiers, counts, coverage and model revisions; it judges plumbing,
// not model quality.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { cli, content, importMedia, mediaChecks, syntheticMedia, waitFor } = require('./mediawell-smoke-journeys.cjs');

const HOUR = 60 * 60_000;
// Every state other than queued or running is final (complete, partial, no-answer, untrusted, ...).
const finished = state => typeof state === 'string' && !['queued', 'running'].includes(state);

async function result(support, id, timeout) {
  return waitFor(async () => { const value = await content(support, 'result', id); return finished(value.state) && value; }, timeout, `research ${id}`);
}

async function models({ runtime, support, root, stage }) {
  const report = { models: {}, started: new Date().toISOString() };
  const state = async () => (await runtime.request('/api/desktop/state')).json();
  const initial = await state();
  for (const model of initial.models) {
    stage(`model-${model.id}`);
    report.models[model.id] = { licence: model.licence, size_bytes: model.size_bytes, before: model.status };
    // A licence named wrongly is refused; the typed download then runs with the exact
    // licence even when verified cached bytes make the model ready already.
    const wrong = await cli(support, ['content', 'model-download', model.id, '--accept-licence', 'Not-' + model.licence]);
    assert.notEqual(wrong.code, 0, 'A download without the model licence is refused.');
    report.models[model.id].wrongLicenceRefused = true;
    {
      // The previous download process may still be exiting after it recorded "ready";
      // the engine refuses a second download until then, so the request is repeated.
      for (let attempt = 1; ; attempt++) {
        try { await content(support, 'model-download', model.id, '--accept-licence', model.licence); break; }
        catch (error) { if (attempt >= 20) throw error; await new Promise(resolve => setTimeout(resolve, 3000)); }
      }
    }
    report.models[model.id].downloadInvoked = true;
    const ready = await waitFor(async () => {
      const row = (await state()).models.find(item => item.id === model.id);
      if (row.status === 'error') throw new Error(`Model ${model.id} download failed: ${row.error}`);
      return row.status === 'ready' && row;
    }, 2 * HOUR, `model ${model.id}`);
    report.models[model.id].after = ready.status;
  }
  stage('models-import');
  const rows = await importMedia(support, await syntheticMedia(root));
  report.media = mediaChecks(rows);
  stage('models-process');
  const started = Date.now();
  await content(support, 'process', 'start');
  await waitFor(async () => {
    const library = await content(support, 'library');
    const failed = library.find(row => row.status === 'error');
    if (failed) throw new Error(`Processing failed for a synthetic ${failed.media_kind} source.`);
    return library.length === 3 && library.every(row => row.status === 'indexed') && library;
  }, HOUR, 'processing');
  report.processingSeconds = Math.round((Date.now() - started) / 1000);
  report.coverage = await content(support, 'coverage');
  stage('models-search');
  const search = await content(support, 'search', '--query', 'green lighthouse');
  const hits = search.hits || search.results || [];
  assert.ok(hits.length > 0, 'Search over real embeddings returns passages.');
  report.search = { query: 'green lighthouse', hits: hits.length, top: hits.slice(0, 3).map(hit => ({ source: hit.recording_id, kind: hit.media_kind, start: hit.start ?? null, end: hit.end ?? null, score: hit.score })) };
  // Evidence access: the still image by its passage, timed audio by an authenticated range.
  const image = report.media.image.id, audio = report.media.audio.id, video = report.media.video.id;
  const imagePassages = await content(support, 'passages', image);
  const frame = await runtime.request(`/api/frames/${imagePassages[0].id}`);
  assert.equal(frame.status, 200); await frame.body?.cancel();
  const range = await runtime.request(`/api/media/${audio}`, {});
  assert.ok([200, 206].includes(range.status)); await range.body?.cancel();
  report.evidenceAccess = { imageFrame: frame.status, timedMedia: range.status, imagePassageStart: imagePassages[0].start ?? null };
  stage('models-ask');
  const ask = await content(support, 'ask', '--query', 'What does the green lighthouse do, according to the harbour master?');
  const answer = await result(support, ask.id, 30 * 60_000);
  report.answer = { id: answer.id, state: answer.state, message: String(answer.message || '').slice(0, 300), claims: (answer.claims || []).map(c => ({ text: String(c.text).slice(0, 240), evidence: c.evidence_ids })), abstention: answer.abstention ?? null,
    coverage: answer.coverage, model: answer.provenance?.inference?.model ?? null };
  const cited = answer.claims?.flatMap(c => c.evidence_ids || [])[0] || answer.evidence?.[0]?.id;
  if (cited) {
    const evidence = await content(support, 'evidence', answer.id, cited);
    report.answer.evidence = { id: cited, current: evidence.current, source: evidence.evidence?.recording_id ?? evidence.recording_id ?? null };
  }
  stage('models-summary');
  const summary = await content(support, 'summarise-source', '--source', video, '--instructions', 'Summarise what is said and shown.');
  const summarised = await result(support, summary.id, 30 * 60_000);
  report.summary = { id: summarised.id, state: summarised.state, message: String(summarised.message || '').slice(0, 300), coverage: summarised.coverage, claims: (summarised.claims || []).map(c => String(c.text).slice(0, 240)), model: summarised.provenance?.inference?.model ?? null };
  stage('models-export');
  // Export the first result that produced claims (the summary or the answer).
  const exportable = [answer, summarised].find(r => ['complete', 'partial'].includes(r.state)) || summarised;
  const exported = await content(support, 'export', exportable.id);
  const markdown = await fs.readFile(path.join(support, exported.artifact), 'utf8');
  assert.match(markdown, /source_hash:/, 'The Markdown export keeps source-linked citations.');
  report.export = { result: exportable.id, state: exportable.state, artifact: exported.artifact, bytes: Buffer.byteLength(markdown), citations: (markdown.match(/source_hash:/g) || []).length };
  report.finished = new Date().toISOString();
  return report;
}

module.exports = { models };
