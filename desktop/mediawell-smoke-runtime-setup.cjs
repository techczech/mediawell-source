'use strict';
// The hidden packaged-app check of processing setup (archive-smoke.cjs, modes runtime-setup
// and runtime-setup-restart). It drives the shipped seams only: the renderer's
// window.archiveDesktop.runtimeSetup bridge (through the real IPC handler and its sender
// check) and the typed content CLI over the owner-only socket. No test double, injected
// transport or forged receipt exists in this path: the packages are the pinned wheels the
// production transport downloads, installed by the bundled uv and health-checked by the
// bundled interpreter. Model files are never requested (no licence is accepted here).
// Results carry counts, identifiers and short synthetic labels only.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { cli, content, importMedia, mediaChecks, syntheticMedia, waitFor } = require('./mediawell-smoke-journeys.cjs');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const ROLES = ['embedding', 'transcription', 'generation'];
const GROUP_OF = { embedding: 'local_search', transcription: 'local_speech', generation: 'local_generation' };
const TERMINAL_BAD = new Set(['failed', 'interrupted', 'cancelled', 'retained', 'retired', 'unreadable']);
const BUSY = new Set(['queued', 'checking', 'downloading', 'measuring', 'installing', 'testing', 'recording']);

// What the bridge and the CLI must agree on for one plan. The plan handle is a per-call
// opaque identifier and differs by design; everything the person decides on must not.
function planFacts(plan) {
  return {
    review: plan.review, state: plan.state, canBegin: plan.canBegin, nothingToPrepare: plan.nothingToPrepare, alreadyActive: plan.alreadyActive,
    groups: plan.groups, active: plan.active, roles: Object.keys(plan.roles).sort(), acknowledge: plan.acknowledge,
    packages: { count: plan.packages.count, downloadBytes: plan.packages.downloadBytes, reusedBytes: plan.packages.reusedBytes, installedBytes: plan.packages.installedBytes },
    totals: plan.totals, models: Object.fromEntries(Object.entries(plan.models).map(([role, model]) => [role, model.state])),
    reasons: plan.reasons.map(reason => `${reason.severity}:${reason.code}`),
  };
}
function assertPlanParity(fromBridge, fromCli, what) {
  assert.match(fromBridge.plan, /^[a-f0-9]{32}$/, `${what}: the bridge plan handle is opaque.`);
  assert.match(fromCli.plan, /^[a-f0-9]{32}$/, `${what}: the CLI plan handle is opaque.`);
  assert.match(fromBridge.review, /^[a-f0-9]{64}$/);
  assert.deepEqual(planFacts(fromCli), planFacts(fromBridge), `${what}: the bridge and the CLI report different plan facts.`);
}
// The settled facts of a runtime setup state, without volatile timestamps.
function stateFacts(state) {
  return { active: state.active, running: state.running, pendingActivation: state.pendingActivation, jobs: state.jobs.map(job => ({ job: job.job, state: job.state, groups: job.groups, verified: job.packages.verified, total: job.packages.total })) };
}
function assertStateParity(fromBridge, fromCli, what) {
  assert.deepEqual(stateFacts(fromCli), stateFacts(fromBridge), `${what}: the bridge and the CLI report different setup states.`);
}
// A job that can no longer reach `verified` fails the check at once with its public reason.
function judge(job, expected) {
  if (TERMINAL_BAD.has(job.state)) throw new Error(`The preparation ended as ${job.state}${job.code ? ` (${job.code})` : ''} while waiting for ${expected}.`);
  return job.state === expected;
}

async function filesUnder(folder) {
  let count = 0;
  for (const entry of await fs.readdir(folder, { withFileTypes: true }).catch(() => [])) {
    count += entry.isDirectory() ? await filesUnder(path.join(folder, entry.name)) : 1;
  }
  return count;
}

function toolkit({ window, runtime, support }) {
  const js = code => window.webContents.executeJavaScript(code);
  const bridge = (operation, ...args) => js(`window.archiveDesktop.runtimeSetup.${operation}(${args.map(value => JSON.stringify(value)).join(',')})`);
  // An activation waits for an idle engine and restarts it, so it gets the longer bound.
  const viaCli = async (...args) => {
    const result = await cli(support, ['content', 'runtime-setup', ...args], args[0] === 'activate' ? 300_000 : 120_000);
    if (result.code !== 0 || result.json === null) throw new Error(`content runtime-setup ${args[0]} failed: ${result.error}`);
    return result.json;
  };
  const desktopState = () => js(`fetch('/api/desktop/state').then(r => r.json())`);
  const recordings = async () => (await js(`fetch('/api/recordings').then(r => r.json())`)).map(row => row.id).sort();
  const reconnected = async what => waitFor(() => runtime.state.status === 'ready' && window.webContents.getURL() === `${runtime.origin}/` && !window.webContents.isLoading(), 180_000, what);
  return { js, bridge, viaCli, desktopState, recordings, reconnected };
}

// Role readiness of the running engine: packages per role, and no model files anywhere.
async function readiness({ t, support, packages }) {
  const state = await t.desktopState();
  const rows = Object.fromEntries(state.models.map(model => [model.id, model]));
  for (const role of ROLES) {
    assert.ok(rows[role], `The engine reports the ${role} role.`);
    assert.equal(rows[role].packages_ready, packages.includes(role), `${role} packages_ready must be ${packages.includes(role)}.`);
    assert.equal(rows[role].status, 'absent', `${role} model files must stay absent: no licence was accepted and nothing was downloaded.`);
  }
  assert.equal(state.processing_ready, false, 'Processing is not ready while models are absent.');
  assert.equal(await filesUnder(path.join(support, 'models')), 0, 'No model file may exist in application support.');
  return Object.fromEntries(ROLES.map(role => [role, { packages_ready: rows[role].packages_ready, status: rows[role].status }]));
}

// Plan, begin, pause/resume, verify and activate one optional set of roles through the
// real bridge and CLI. Returns what happened, for the receipt.
async function prepareAndActivate({ t, window, runtime, support, roles, stage, exercisePause = true }) {
  const report = {};
  stage('runtime-setup-review');
  const bridged = await t.bridge('inspect', roles);
  const cliArgs = ['inspect', ...roles.flatMap(role => ['--role', role])];
  const cliPlan = await t.viaCli(...cliArgs);
  assertPlanParity(bridged, cliPlan, 'inspect');
  assert.equal(bridged.canBegin, true, 'Optional packages are offered for preparation.');
  assert.equal(bridged.nothingToPrepare, false);
  assert.equal(bridged.alreadyActive, false);
  assert.deepEqual(Object.keys(bridged.roles).sort(), [...roles].sort());
  assert.ok(bridged.groups.includes('base') && roles.every(role => bridged.groups.includes(GROUP_OF[role])), 'The plan names the base group and each selected role\'s group.');
  assert.ok(bridged.packages.downloadBytes > 0 && bridged.packages.count > 0, 'A plan that starts shows what it will download.');
  assert.deepEqual(Object.keys(bridged.models).sort(), [...roles].sort(), 'The plan lists the model of each selected role only.');
  for (const role of roles) assert.match(bridged.models[role].preparation, /Downloaded separately after accepting its licence in Models/, 'Models stay a separate, explicit licence step.');
  report.plan = { groups: bridged.groups, packages: bridged.packages.count, downloadBytes: bridged.packages.downloadBytes, installedBytes: bridged.packages.installedBytes, peakBytes: bridged.totals.peakAdditionalBytes, acknowledge: bridged.acknowledge, reasons: bridged.reasons.map(r => r.code) };

  // Refusals: a wrong review identity starts nothing; an incomplete acknowledgement starts nothing.
  const wrongReview = await t.bridge('begin', bridged.plan, 'f'.repeat(64), bridged.acknowledge);
  assert.equal(wrongReview.refused?.code, 'planChanged', 'A plan reviewed under another identity must not begin.');
  const unknown = await t.bridge('begin', '0'.repeat(32), bridged.review, bridged.acknowledge);
  assert.equal(unknown.refused?.code, 'planUnknown');
  if (bridged.acknowledge.length) {
    const unacknowledged = await t.bridge('begin', bridged.plan, bridged.review, []);
    assert.equal(unacknowledged.refused?.code, 'acknowledge', 'Every listed uncertainty must be acknowledged before preparation starts.');
  }
  await assert.rejects(t.bridge('inspect', ['bogus']), /./, 'The bridge refuses an unknown role.');
  const badCli = await cli(support, ['content', 'runtime-setup', 'inspect', '--role', 'bogus']);
  assert.notEqual(badCli.code, 0, 'The CLI refuses an unknown role.');
  assert.deepEqual((await t.bridge('state')).jobs, [], 'No refused request left a preparation behind.');
  report.refusals = { wrongReview: 'planChanged', unknownPlan: 'planUnknown', unacknowledged: bridged.acknowledge.length ? 'acknowledge' : 'not applicable (no uncertainty listed)', badRole: 'refused', badCliRole: 'refused' };

  // The renderer subscribes to pushed changes; the count proves progress arrives without polling.
  await t.js(`window.__setupPushes = []; window.__setupUnsubscribe = window.archiveDesktop.runtimeSetup.onChanged(state => window.__setupPushes.push((state.jobs[0]?.state || 'none') + ':' + (state.jobs[0]?.packages?.verified ?? 0))), true`);

  stage('runtime-setup-begin');
  // The person reviewed `bridged` and acknowledged exactly what it listed.
  const begun = await t.bridge('begin', bridged.plan, bridged.review, bridged.acknowledge);
  assert.ok(!begun.refused, `begin was refused: ${begun.refused?.code}`);
  const job = begun.job;
  assert.match(job, /^[A-Za-z0-9._-]+$/);
  const total = begun.packages.total;
  assert.equal(total, bridged.packages.count, 'The job prepares exactly the reviewed packages.');
  report.job = { total };

  const progress = async () => (await t.bridge('state')).jobs.find(candidate => candidate.job === job);
  if (exercisePause) {
    stage('runtime-setup-pause');
    // Pause as soon as the first package is verified, through the bridge; read it through the CLI.
    const downloading = await waitFor(async () => { const current = await progress(); return current && judge(current, 'downloading') && current.packages.verified >= 1 && current.packages.verified < total && current; }, 10 * 60_000, 'a first verified package');
    await t.bridge('pause', job);
    const paused = await waitFor(async () => { const seen = (await t.viaCli('state')).jobs.find(candidate => candidate.job === job); return seen && judge(seen, 'paused') && seen; }, 120_000, 'a paused preparation');
    assert.ok(paused.packages.verified < total, 'Pausing must interrupt the preparation before it finishes.');
    const verifiedAtPause = paused.packages.verified;
    // Resume through the CLI: verified packages are kept, not fetched again.
    const resumed = await t.viaCli('resume', job);
    assert.ok(!resumed.refused, `resume was refused: ${resumed.refused?.code}`);
    const after = await waitFor(async () => { const current = await progress(); return current && judge(current, 'downloading') && current; }, 120_000, 'a resumed download').catch(async error => { const current = await progress(); if (current && ['installing', 'testing', 'recording', 'verified'].includes(current.state)) return current; throw error; });
    assert.ok(after.packages.verified >= verifiedAtPause, 'Resuming keeps the packages already verified.');
    report.pauseResume = { observedWhileDownloading: downloading.packages.verified, verifiedAtPause, verifiedAfterResume: after.packages.verified, total };
  }
  stage('runtime-setup-progress');
  const verified = await waitFor(async () => { const current = await progress(); return current && judge(current, 'verified') && current; }, 40 * 60_000, 'a verified preparation');
  assert.equal(verified.packages.verified, total);
  assert.equal(verified.health?.ok, true, 'The prepared environment passed its import health check.');
  const pushes = await t.js(`window.__setupUnsubscribe(), window.__setupPushes`);
  assert.ok(pushes.length >= 2 && new Set(pushes).size >= 2, 'Progress reached the renderer as pushed changes.');
  report.progress = { pushed: pushes.length, distinct: new Set(pushes).size, installed: verified.installed ?? null, measured: verified.measured ?? null };
  assert.equal((await readiness({ t, support, packages: [] })).embedding.packages_ready, false, 'Nothing is active until the idle switch.');
  assertStateParity(await t.bridge('state'), await t.viaCli('state'), 'verified');

  stage('runtime-setup-activate');
  const before = runtime.engine?.pid;
  const outcome = await t.viaCli('activate', job);
  assert.equal(outcome.outcome, 'activated', `Activation ended as ${outcome.outcome}: ${outcome.detail}`);
  await t.reconnected('the Library after activation');
  assert.equal(runtime.selection?.kind, 'staged');
  assert.notEqual(runtime.engine?.pid, before, 'A different engine now serves the Library.');
  assert.equal(window.isVisible(), false);
  report.activation = { outcome: outcome.outcome, engineReplaced: true, kind: runtime.selection.kind };
  return { report, job, roles };
}

async function runtimeSetup({ window, runtime, support, root, stage }) {
  const t = toolkit({ window, runtime, support });
  const report = {};
  stage('runtime-setup-baseline');
  const state = await t.bridge('state');
  assert.equal(state.active.kind, 'bundled-base');
  assert.deepEqual(state.active.groups, ['base']);
  assert.deepEqual(state.jobs, []);
  assert.equal(state.running, null);
  assertStateParity(state, await t.viaCli('state'), 'baseline');
  // The same synthetic source stays through every switch below.
  const rows = await importMedia(support, await syntheticMedia(root));
  report.media = mediaChecks(rows);
  await waitFor(() => t.js(`document.querySelectorAll('.recording-row').length === 3`), 60_000, 'the three synthetic sources in the Library');
  const sources = await t.recordings();
  assert.equal(sources.length, 3);
  report.baseline = { active: state.active, sources: sources.length, readiness: await readiness({ t, support, packages: [] }) };

  const roles = ['embedding'];
  const prepared = await prepareAndActivate({ t, window, runtime, support, roles, stage });
  Object.assign(report, prepared.report);

  stage('runtime-setup-after');
  await waitFor(() => t.js(`document.querySelectorAll('.recording-row').length === 3`), 60_000, 'the Library after activation');
  assert.deepEqual(await t.recordings(), sources, 'The same synthetic sources serve the Library after the switch.');
  const library = await content(support, 'library');
  assert.deepEqual((library.sources || library).map(row => row.id).sort(), sources, 'The CLI sees the same synthetic sources.');
  const after = await t.bridge('state');
  assert.equal(after.active.kind, 'staged');
  assert.ok(after.active.groups.includes('base') && after.active.groups.includes(GROUP_OF.embedding));
  assert.equal(after.lastOutcome.outcome, 'activated');
  assertStateParity(after, await t.viaCli('state'), 'after activation');
  report.after = { active: after.active, readiness: await readiness({ t, support, packages: roles }), sources: sources.length };

  // What is active is covered; a different role is still offered, with whatever the first preparation left to reuse.
  const covered = await t.bridge('inspect', roles);
  assert.equal(covered.alreadyActive, true);
  assert.equal(covered.canBegin, false, 'An active runtime is not offered again.');
  const refusedAgain = await t.bridge('begin', covered.plan, covered.review, covered.acknowledge);
  assert.equal(refusedAgain.refused?.code, 'covered', 'Beginning a covered plan is refused.');
  const next = await t.bridge('inspect', ['transcription']);
  assertPlanParity(next, await t.viaCli('inspect', '--role', 'transcription'), 'second role');
  assert.equal(next.canBegin, true);
  report.covered = { alreadyActive: covered.alreadyActive, canBegin: covered.canBegin, refused: refusedAgain.refused.code };
  report.nextRole = { canBegin: next.canBegin, downloadBytes: next.packages.downloadBytes, reusedBytes: next.packages.reusedBytes };
  return report;
}

// A new launch on the root a runtime-setup run activated: the recorded environment starts
// by itself, the Library opens with the same synthetic sources, and nothing is offered again.
async function restart({ window, runtime, support, stage }) {
  const t = toolkit({ window, runtime, support });
  stage('runtime-setup-restart');
  const state = await t.bridge('state');
  assert.equal(state.active.kind, 'staged', 'The activated runtime is the one that starts.');
  assert.ok(state.active.groups.includes('base') && state.active.groups.includes(GROUP_OF.embedding));
  assert.equal(state.pendingActivation, false);
  assertStateParity(state, await t.viaCli('state'), 'restart');
  await waitFor(() => t.js(`document.querySelectorAll('.recording-row').length === 3`), 60_000, 'the Library after restart');
  const rows = await content(support, 'library');
  const covered = await t.bridge('inspect', ['embedding']);
  assert.equal(covered.alreadyActive, true);
  assert.equal(covered.canBegin, false);
  return { active: state.active, sources: (rows.sources || rows).length, readiness: await readiness({ t, support, packages: ['embedding'] }), receipts: state.receipts.map(r => r.event) };
}

module.exports = { runtimeSetup, restart, prepareAndActivate, toolkit, planFacts, assertPlanParity, stateFacts, assertStateParity, judge, GROUP_OF, ROLES, BUSY };
