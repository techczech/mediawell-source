'use strict';
// The real local-model journey of the hidden packaged-app check: the pinned catalogue
// models, local routes only, on the three synthetic bundled media. It uses the typed
// content seam for downloads (with licence acceptance by name), import, processing,
// search, a grounded answer, a whole-source summary, evidence and Markdown export.
// It records identifiers, counts, coverage and model revisions. The release claim is a
// grounded result: both operations must complete with cited, current evidence and full
// judged coverage, and that result must export. Reference checks are structural; they
// are not a judgement of factual accuracy or model quality.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { cli, content, importMedia, mediaChecks, syntheticMedia, waitFor } = require('./mediawell-smoke-journeys.cjs');

const HOUR = 60 * 60_000;
// Every state other than queued or running is final (complete, partial, no-answer, untrusted, ...).
const finished = state => typeof state === 'string' && !['queued', 'running'].includes(state);

// A successful grounded result: complete (no omission in this synthetic scope), with
// claims, each citing only evidence of this result, and every eligible span judged.
// Refusals (untrusted, no-answer, unsupported, failed, ...) fail the release gate.
function grounded(value, { eligible } = {}) {
  assert.equal(value.state, 'complete', `Research ${value.state}: ${String(value.message || '').slice(0, 200)}`);
  assert.ok(Array.isArray(value.claims) && value.claims.length > 0, 'A complete result has claims.');
  const known = new Set((value.evidence || []).map(e => e.id));
  const cited = new Set();
  for (const claim of value.claims) {
    assert.ok(typeof claim.text === 'string' && claim.text.trim(), 'Every claim has text.');
    assert.ok(Array.isArray(claim.evidence_ids) && claim.evidence_ids.length > 0, 'Every claim cites evidence.');
    for (const id of claim.evidence_ids) { assert.ok(known.has(id), 'Claims cite only evidence of this result.'); cited.add(id); }
  }
  const c = value.coverage || {};
  assert.ok(c.eligible_chunks > 0 && c.judged_chunks === c.eligible_chunks, 'Every eligible span was judged.');
  assert.deepEqual(c.omissions, [], 'No requested evidence was omitted.');
  if (eligible !== undefined) assert.equal(c.eligible_chunks, eligible, 'The whole declared scope was eligible.');
  return [...cited];
}

// The export of a grounded result keeps its state, its cited evidence and source hashes.
function exported(markdown, value, cited) {
  assert.match(markdown, /^State: complete$/m, 'The export is of the successful result.');
  for (const id of cited) {
    assert.ok(markdown.includes(`](#${id})`) && markdown.includes(`### ${id}\n`), 'Cited evidence is linked and listed.');
  }
  assert.ok((markdown.match(/source_hash: [0-9a-f]{64}/g) || []).length >= cited.length, 'Evidence keeps its source hash.');
}

async function result(support, id, timeout) {
  return waitFor(async () => { const value = await content(support, 'result', id); return finished(value.state) && value; }, timeout, `research ${id}`);
}

function describe(value) {
  return { id: value.id, state: value.state, message: String(value.message || '').slice(0, 300),
    claims: (value.claims || []).map(c => ({ text: String(c.text).slice(0, 240), evidence: c.evidence_ids, confidence: c.confidence })),
    abstention: value.abstention ?? null, coverage: value.coverage, model: value.provenance?.inference?.model ?? null };
}

// Every cited evidence item opens through the typed seam and is still current.
async function currentEvidence(support, value, cited) {
  const rows = [];
  for (const id of cited) {
    const evidence = await content(support, 'evidence', value.id, id);
    assert.equal(evidence.current, true, 'Cited evidence is current.');
    rows.push({ id, current: evidence.current, source: evidence.evidence?.source_id ?? null });
  }
  return rows;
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
  report.answer = describe(answer);
  const answerCited = grounded(answer);
  report.answer.evidence = await currentEvidence(support, answer, answerCited);
  stage('models-summary');
  const videoPassages = await content(support, 'passages', video);
  const summary = await content(support, 'summarise-source', '--source', video, '--instructions', 'Summarise what is said and shown.');
  const summarised = await result(support, summary.id, 30 * 60_000);
  report.summary = describe(summarised);
  // Whole-source scope: every indexed passage of the video is eligible and judged.
  const summaryCited = grounded(summarised, { eligible: videoPassages.length });
  report.summary.evidence = await currentEvidence(support, summarised, summaryCited);
  stage('models-export');
  report.export = [];
  for (const [value, cited] of [[answer, answerCited], [summarised, summaryCited]]) {
    const done = await content(support, 'export', value.id);
    const markdown = await fs.readFile(path.join(support, done.artifact), 'utf8');
    exported(markdown, value, cited);
    report.export.push({ result: value.id, state: value.state, artifact: done.artifact, bytes: Buffer.byteLength(markdown), citations: (markdown.match(/source_hash:/g) || []).length });
  }
  report.finished = new Date().toISOString();
  return report;
}

module.exports = { models, grounded, exported };
