'use strict';
// Get started lifecycle and teaching example: persistence, isolation, verified
// removal, work guards, seed import, visibility and the typed content operations.
// Synthetic fixtures only, under .build; the engine is a recorded fake (labelled as
// such): these tests prove native lifecycle logic, not a live engine.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { assets, seed, fixture, fakeEngine, settings, start, snapshot, tree, plantEngineOutput } = require('./fixtures/teaching-fakes.cjs');
const load = () => import('../mediawell-teaching.mjs');

test('hide, show and tried persist across restart; tried is idempotent and bounded; requests are strict', async () => fixture(async support => {
  const { runtime } = fakeEngine(), visibility = settings();
  let teaching = await start(support, runtime, visibility);
  assert.deepEqual(await teaching.state(), { revision: 0, example: 'absent', project: 'library', hidden: false, tried: [], kind: null });
  assert.equal((await teaching.change({ action: 'hide' })).hidden, true);
  assert.deepEqual(visibility.writes, [{ next: false, agent: null }], 'one shared Settings write, no parallel authority');
  assert.equal(await fs.lstat(path.join(support, 'teaching/example')).catch(() => null), null, 'hide does not create the example');
  for (const chapter of ['research', 'import', 'research']) await teaching.change({ action: 'tried', chapter });
  assert.equal((await teaching.change({ action: 'tried', chapter: 'import' })).revision, 3, 'a repeated chapter commits nothing');
  const after = await teaching.change({ action: 'tried', chapter: 'models' }, { agent: 'unit-agent' });
  assert.deepEqual(after.tried, ['import', 'models', 'research']);
  assert.equal(after.revision, 4);
  for (const bad of [null, [], { action: 'tried' }, { action: 'tried', chapter: 'other' }, { action: 'open', chapter: 'import' }, { action: 'open', path: '/tmp' }, { action: 'remove', revision: 9 }, { action: 'delete' }])
    await assert.rejects(teaching.change(bad), TypeError);
  await assert.rejects(teaching.change({ action: 'hide' }, { agent: 'x'.repeat(121) }), TypeError);
  teaching = await start(support, runtime, visibility);
  assert.deepEqual(await teaching.state(), { revision: 4, example: 'absent', project: 'library', hidden: true, tried: ['import', 'models', 'research'], kind: null });
  assert.equal((await teaching.change({ action: 'show' })).hidden, false);
  const record = JSON.parse(await fs.readFile(path.join(support, 'teaching/state.json'), 'utf8'));
  assert.ok(record.events.some(event => event.agent === 'unit-agent' && event.by === 'agent'));
  assert.equal((await fs.stat(path.join(support, 'teaching'))).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(support, 'teaching/state.json'))).mode & 0o777, 0o600);
}));

test('open prepares an isolated verified example through the real import operations; remove deletes only it', async () => fixture(async support => {
  const { runtime, calls } = fakeEngine(), visibility = settings(false);
  const library = path.join(support, 'data'); await fs.mkdir(library, { mode: 0o700 });
  await fs.writeFile(path.join(library, 'session-search.sqlite3'), 'private library bytes');
  const switched = [];
  const teaching = await start(support, runtime, visibility, { beforeSwitch: () => switched.push('closed-windows') });
  assert.deepEqual(teaching.initialProject, { data: library, importRoot: null });
  const opened = await teaching.change({ action: 'open' });
  assert.deepEqual({ ...opened, revision: 0 }, { revision: 0, example: 'open', project: 'example', hidden: false, tried: [], kind: 'teaching' });
  const example = path.join(support, 'teaching/example');
  assert.deepEqual(runtime.switches, [{ data: path.join(example, 'data'), importRoot: path.join(example, 'inputs'), gateClosed: true }], 'renderer requests were held while work was checked, then one switch');
  assert.equal(runtime.gate.closed, false, 'the gate opens once the change is committed');
  assert.deepEqual(switched, ['closed-windows']);
  for (const file of seed) assert.deepEqual(await fs.readFile(path.join(example, 'inputs', file.name)), await fs.readFile(path.join(assets, file.name)));
  const preview = calls.find(call => call.route === '/api/desktop/import/preview');
  assert.deepEqual(preview.options.body, { paths: [path.join(example, 'inputs')] });
  assert.equal(preview.data, path.join(example, 'data'), 'seed import ran against the example engine');
  assert.deepEqual(calls.find(call => call.route === '/api/desktop/import').options.body, { confirmation_id: 'c'.repeat(48) });
  assert.deepEqual(runtime.catalogues.get(path.join(example, 'data')).map(row => row.sha256).sort(), seed.map(file => file.sha256).sort(), 'Open committed with every seed source catalogued');
  assert.ok(!calls.some(call => call.route.startsWith('/api/desktop/process') || call.route.startsWith('/api/desktop/models')), 'no automatic processing or model download');
  assert.equal(visibility.get(), true);
  // Restart keeps the example as the active project.
  const restarted = await start(support, runtime, visibility);
  assert.deepEqual(restarted.initialProject, { data: path.join(example, 'data'), importRoot: path.join(example, 'inputs') });
  await plantEngineOutput(path.join(example, 'data'));
  const removed = await restarted.change({ action: 'remove' });
  assert.deepEqual({ ...removed, revision: 0 }, { revision: 0, example: 'removed', project: 'library', hidden: true, tried: [], kind: null });
  assert.deepEqual(runtime.project, { data: library, importRoot: null });
  assert.deepEqual(await tree(path.join(support, 'teaching')), ['state.json'], 'every enumerated engine artefact is removed with the example');
  assert.equal(await fs.readFile(path.join(library, 'session-search.sqlite3'), 'utf8'), 'private library bytes');
  const again = await start(support, runtime, visibility);
  assert.deepEqual(again.initialProject, { data: library, importRoot: null });
  assert.equal((await again.state()).hidden, true, 'hidden across restart until explicit Show');
  await assert.rejects(again.change({ action: 'remove' }), /no teaching example to remove/);
}));

test('anything under the example that is not a seed copy or an enumerated engine artefact makes removal refuse, byte-identical', async () => fixture(async support => {
  const { TeachingRefused } = await load();
  const frames = ex => path.join(ex, 'data/frames', 'a'.repeat(32));
  const plants = {
    'unknown-input': ex => fs.writeFile(path.join(ex, 'inputs/my-own-recording.wav'), 'user bytes'),
    'changed-input': ex => fs.appendFile(path.join(ex, 'inputs/synthetic-harbour-map.png'), 'edited'),
    'extra-top': ex => fs.writeFile(path.join(ex, 'notes.txt'), 'mine'),
    'data-plain-file': ex => fs.writeFile(path.join(ex, 'data/personal-notes.txt'), 'mine'),
    'data-transcripts-file': ex => fs.writeFile(path.join(ex, 'data/transcripts/notes.txt'), 'mine'),
    'data-frame-file': ex => fs.writeFile(path.join(frames(ex), 'holiday.png'), 'mine'),
    'data-frame-folder': ex => fs.mkdir(path.join(frames(ex), 'album')).then(() => fs.writeFile(path.join(frames(ex), 'album/x.jpg'), 'mine')),
    'data-unknown-folder': ex => fs.mkdir(path.join(ex, 'data/my-folder')),
    'data-imports': ex => fs.mkdir(path.join(ex, 'data/imports/x'), { recursive: true }).then(() => fs.writeFile(path.join(ex, 'data/imports/x/clip.wav'), 'mine')),
    'data-temp-extra': ex => fs.writeFile(path.join(ex, 'data/.audio-q1w2e3r4/other.txt'), 'mine'),
    'data-symlink': (ex, outside) => fs.symlink(outside, path.join(ex, 'data/link.wav')),
    'data-hardlink': (ex, outside) => fs.link(outside, path.join(ex, 'data/hard.wav')),
  };
  for (const [plant, make] of Object.entries(plants)) {
    const where = path.join(support, plant); await fs.mkdir(where, { mode: 0o700 });
    const { runtime } = fakeEngine(), visibility = settings();
    let teaching = await start(where, runtime, visibility);
    await teaching.change({ action: 'open' });
    const example = path.join(where, 'teaching/example');
    await plantEngineOutput(path.join(example, 'data'));
    const outside = path.join(where, 'user-media.wav'); await fs.writeFile(outside, 'user bytes');
    await make(example, outside);
    const before = await snapshot(example);
    await assert.rejects(teaching.change({ action: 'remove' }), TeachingRefused, plant);
    assert.deepEqual(await snapshot(example), before, plant + ': nothing deleted, not even engine artefacts');
    assert.equal(await fs.readFile(outside, 'utf8'), 'user bytes');
    const state = await teaching.state();
    assert.equal(state.example, 'open'); assert.equal(state.project, 'library'); assert.match(state.notice, /could not be removed safely/);
    assert.deepEqual(runtime.project, { data: path.join(where, 'data'), importRoot: null }, 'library restored even when removal refuses');
    // Restart retains the library and the kept example; Remove still refuses.
    teaching = await start(where, runtime, visibility);
    assert.equal(teaching.initialProject.data, path.join(where, 'data'));
    await assert.rejects(teaching.change({ action: 'remove' }), TeachingRefused, plant + ' after restart');
    assert.deepEqual(await snapshot(example), before);
  }
}));

test('switches refuse during running work, native leases, admitted requests and active search; held requests then continue', async () => fixture(async support => {
  const { TeachingRefused, MESSAGES } = await load();
  const busy = { job: false, download: false, research: false };
  const { runtime } = fakeEngine({
    '/api/desktop/state': () => ({ job: { state: busy.job ? 'processing' : 'idle' }, models: [{ id: 'embedding', status: busy.download ? 'downloading' : 'ready' }] }),
    '/api/research/results': () => busy.research ? [{ id: 'r', state: 'running' }] : [],
  });
  runtime.project = { data: path.join(support, 'data'), importRoot: null };
  await fs.mkdir(runtime.project.data, { mode: 0o700 });
  const visibility = settings();
  const teaching = await start(support, runtime, visibility, { limits: { drain: 150, check: 1000, import: 5000 } });
  for (const [key, message] of [['job', MESSAGES.job], ['download', MESSAGES.download], ['research', MESSAGES.research]]) {
    busy[key] = true;
    await assert.rejects(teaching.change({ action: 'open' }), error => error instanceof TeachingRefused && error.message === message);
    assert.equal(runtime.gate.closed, false, 'renderer requests resume after a refusal');
    busy[key] = false;
  }
  // Ranked search/answers leave only the engine's activity marker (a live process).
  const marker = path.join(runtime.project.data, 'desktop-inference-active.json');
  await fs.writeFile(marker, JSON.stringify({ pid: process.pid, count: 1 }));
  await assert.rejects(teaching.change({ action: 'open' }), error => error.message === MESSAGES.search);
  await fs.writeFile(marker, JSON.stringify({ pid: process.pid, count: 0 }));
  // A renderer request admitted before the gate closed must finish first; requests
  // arriving during the check wait, and continue (not cancelled) after the refusal.
  const page = { webContentsId: 7, url: 'http://127.0.0.1:1/', resourceType: 'mainFrame', method: 'GET' };
  const decisions = [];
  runtime.gate.admit({ ...page, id: 1 }, result => decisions.push(['page', result.cancel]));
  runtime.gate.finished({ id: 1 });
  runtime.gate.admit({ ...page, id: 2, url: 'http://127.0.0.1:1/api/search', resourceType: 'xhr', method: 'POST' }, result => decisions.push(['search', result.cancel]));
  const refusal = teaching.change({ action: 'open' });
  await new Promise(resolve => setTimeout(resolve, 20));
  runtime.gate.admit({ ...page, id: 3, url: 'http://127.0.0.1:1/api/status', resourceType: 'xhr' }, result => decisions.push(['status', result.cancel]));
  runtime.gate.admit({ ...page, id: 4, url: 'http://127.0.0.1:1/api/media/abc', resourceType: 'media' }, result => decisions.push(['playback', result.cancel]));
  assert.deepEqual(decisions, [['page', false], ['search', false], ['playback', false]], 'status waits; playback continues during the check');
  await assert.rejects(refusal, error => error.message === MESSAGES.requests);
  assert.deepEqual(decisions.at(-1), ['status', false], 'the held request continues after the refusal');
  runtime.gate.finished({ id: 2 }); runtime.gate.finished({ id: 3 });
  // A native dialog (lease) in progress refuses the switch; a switch refuses new leases.
  let release;
  const dialog = teaching.guard(() => new Promise(resolve => { release = resolve; }));
  await assert.rejects(teaching.change({ action: 'open' }), error => error.message === MESSAGES.nativeWork);
  release(); await dialog;
  runtime.state = { status: 'installed' };
  await assert.rejects(teaching.change({ action: 'open' }), error => error.message === MESSAGES.engine);
  runtime.state = { status: 'starting' };
  await assert.rejects(teaching.change({ action: 'open' }), error => error.message === MESSAGES.starting);
  runtime.state = { status: 'ready' };
  assert.deepEqual(runtime.switches, []);
  assert.equal(await fs.lstat(path.join(support, 'teaching/example')).catch(() => null), null);
  assert.equal((await teaching.state()).revision, 0);
  // During a switch: leases and changes refuse; a request held for the old engine is
  // refused once it stops; state() waits for the committed project.
  let resolveSwitch;
  runtime.switchProject = project => new Promise(resolve => { resolveSwitch = () => { runtime.epoch++; runtime.gate.cancelHeld(); runtime.project = project; resolve(); }; });
  const opening = teaching.change({ action: 'open' });
  while (!resolveSwitch) await new Promise(r => setTimeout(r, 5));
  runtime.gate.admit({ ...page, id: 5, url: 'http://127.0.0.1:1/api/recordings', resourceType: 'xhr' }, result => decisions.push(['old-engine', result.cancel]));
  await assert.rejects(teaching.guard(async () => 'export'), error => error.message === MESSAGES.busy);
  await assert.rejects(teaching.change({ action: 'hide' }), error => error.message === MESSAGES.busy);
  const pendingState = teaching.state();
  resolveSwitch();
  assert.equal((await pendingState).project, 'example', 'a reloaded document reads the committed project, never the old one');
  assert.equal((await opening).project, 'example');
  assert.deepEqual(decisions.at(-1), ['old-engine', true], 'a request held for the stopped engine never reaches the next one');
  runtime.gate.admit({ ...page, id: 6, url: 'http://127.0.0.1:1/api/recordings', resourceType: 'xhr' }, result => decisions.push(['stale-document', result.cancel]));
  assert.deepEqual(decisions.at(-1), ['stale-document', true], 'a document loaded before the switch is refused even on a repeated port');
}));

test('a failed example start returns to the library and removes the never-committed example', async () => fixture(async support => {
  const { runtime } = fakeEngine(), visibility = settings();
  runtime.failNext = 1;
  const teaching = await start(support, runtime, visibility);
  await assert.rejects(teaching.change({ action: 'open' }), /could not start/);
  assert.deepEqual(runtime.project, { data: path.join(support, 'data'), importRoot: null });
  const state = await teaching.state();
  assert.equal(state.example, 'absent'); assert.equal(state.project, 'library');
  assert.deepEqual(await tree(path.join(support, 'teaching')), ['state.json']);
}));

test('Open stays pending until every seed source is catalogued; failed or partial imports roll back and retry idempotently', async () => fixture(async support => {
  const { MESSAGES } = await load();
  for (const mode of ['reject', 'partial', 'stuck']) {
    const where = path.join(support, mode); await fs.mkdir(where, { mode: 0o700 });
    const { runtime, calls } = fakeEngine(), visibility = settings();
    runtime.importMode = mode;
    const teaching = await start(where, runtime, visibility, { limits: { drain: 100, check: 500, import: 400 } });
    const started = Date.now();
    await assert.rejects(teaching.change({ action: 'open' }), error => error.message === MESSAGES.seedImport, mode);
    assert.ok(Date.now() - started < 4000, mode + ': the import deadline bounds the whole wait');
    const state = await teaching.state();
    assert.equal(state.example, 'absent', mode); assert.equal(state.project, 'library');
    assert.deepEqual(runtime.project, { data: path.join(where, 'data'), importRoot: null });
    assert.deepEqual(await tree(path.join(where, 'teaching')), ['state.json'], mode + ': never-committed example removed');
    assert.equal(visibility.writes.length, 0, 'no visibility change for a refused Open');
    if (mode === 'reject') assert.ok(!calls.some(call => call.route === '/api/desktop/import'), 'a review missing a seed is never confirmed');
    runtime.importMode = 'complete'; runtime.job = 'idle';
    assert.equal((await teaching.change({ action: 'open' })).project, 'example', mode + ': Open again succeeds');
  }
  // A retained example whose catalogue lacks a seed is completed on reopen: the review
  // reports the present ones as duplicates and only the missing source is added.
  const { runtime, calls } = fakeEngine(), visibility = settings();
  const teaching = await start(support, runtime, visibility);
  await teaching.change({ action: 'open' });
  const exampleData = runtime.project.data;
  runtime.catalogues.get(exampleData).splice(0, 1);
  const file = path.join(support, 'teaching/state.json');
  const record = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...record, project: 'library' }));
  const reopened = await start(support, runtime, visibility);
  calls.length = 0;
  assert.equal((await reopened.change({ action: 'open' })).project, 'example');
  assert.ok(calls.some(call => call.route === '/api/desktop/import/preview'), 'missing seed source re-reviewed');
  assert.equal(runtime.catalogues.get(exampleData).length, seed.length, 'no duplicate rows');
}));

test('a Settings write failure after Open, Remove or recovery is reported, retried and never overrides a later explicit choice', async () => fixture(async support => {
  const { NOTICES } = await load();
  const { runtime } = fakeEngine(), visibility = settings(false);
  let teaching = await start(support, runtime, visibility);
  visibility.fail = true;
  const opened = await teaching.change({ action: 'open' });
  assert.equal(opened.example, 'open'); assert.equal(opened.project, 'example');
  assert.equal(opened.hidden, true, 'reports the actual shared setting, not the intended one');
  assert.equal(opened.notice, NOTICES.visibility);
  visibility.fail = false;
  const retried = await teaching.state();
  assert.equal(retried.hidden, false); assert.equal(retried.notice, undefined, 'state() retried the pending write');
  // Remove: the lifecycle commits; the button stays visible until the write lands.
  visibility.fail = true;
  const removed = await teaching.change({ action: 'remove' });
  assert.equal(removed.example, 'removed'); assert.equal(removed.hidden, false); assert.equal(removed.notice, NOTICES.visibility);
  assert.equal(JSON.parse(await fs.readFile(path.join(support, 'teaching/state.json'), 'utf8')).visibility.want, false, 'intent is durable');
  // A restart retries it.
  visibility.fail = false;
  teaching = await start(support, runtime, visibility);
  assert.equal((await teaching.state()).hidden, true);
  assert.equal(JSON.parse(await fs.readFile(path.join(support, 'teaching/state.json'), 'utf8')).visibility, null);
  // A later explicit Settings change wins over a pending lifecycle write.
  await teaching.change({ action: 'show' });
  await teaching.change({ action: 'open' });
  visibility.fail = true;
  await teaching.change({ action: 'remove' });
  visibility.fail = false;
  visibility.external(false); visibility.external(true);
  assert.equal((await teaching.state()).hidden, false, 'the explicit choice after the failure stands');
  // Recovery path: an interrupted removal completed at startup with failing Settings.
  await teaching.change({ action: 'open' });
  const file = path.join(support, 'teaching/state.json');
  const record = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...record, project: 'library', pending: { action: 'remove', id: record.exampleId } }));
  visibility.fail = true;
  teaching = await start(support, runtime, visibility);
  let state = await teaching.state();
  assert.equal(state.example, 'removed'); assert.equal(state.hidden, false); assert.equal(state.notice, NOTICES.visibility);
  visibility.fail = false;
  state = await teaching.change({ action: 'tried', chapter: 'import' });
  assert.equal(state.hidden, true, 'the next change retries the recovery write');
}));

test('a real shared Settings store that cannot be written keeps Remove truthful and retries safely', async () => fixture(async support => {
  await fs.chmod(support, 0o700);
  const { openMediaWellSettings, getStartedVisibility } = await import('../mediawell-settings.mjs');
  const { NOTICES } = await load();
  const store = await openMediaWellSettings({ support, version: '0.2.0', watch: false });
  try {
    const visibility = getStartedVisibility(store, support, '0.2.0');
    const { runtime } = fakeEngine();
    const teaching = await start(support, runtime, visibility);
    await teaching.change({ action: 'open' }, { agent: 'unit-agent' });
    await fs.chmod(path.join(support, 'preferences'), 0o500);
    const removed = await teaching.change({ action: 'remove' }, { agent: 'unit-agent' });
    assert.equal(removed.example, 'removed'); assert.equal(removed.hidden, false); assert.equal(removed.notice, NOTICES.visibility);
    await fs.chmod(path.join(support, 'preferences'), 0o700);
    assert.equal((await teaching.state()).hidden, true);
    const entry = store.view().changes.find(change => change.key === 'getStartedVisible' && change.to === false);
    assert.deepEqual(entry.who, { kind: 'agent', name: 'unit-agent' }, 'the retried write keeps the original attribution');
  } finally { await fs.chmod(path.join(support, 'preferences'), 0o700).catch(() => {}); await store.close(); }
}));

test('unsafe Get started folder and teaching data roots for the Settings guard fail closed', async () => fixture(async support => {
  const { openTeaching, teachingDataRoots } = await load();
  const { inferenceChangeProblem } = await import('../mediawell-settings.mjs');
  const { runtime } = fakeEngine();
  await fs.mkdir(path.join(support, 'elsewhere'), { mode: 0o700 });
  await fs.symlink(path.join(support, 'elsewhere'), path.join(support, 'teaching'));
  await assert.rejects(openTeaching({ support, assets, runtime, visibility: settings() }), /not a private real folder/);
  assert.throws(() => teachingDataRoots(support), 'a linked records folder is not trusted');
  await fs.rm(path.join(support, 'teaching'));
  assert.deepEqual(teachingDataRoots(support), [path.join(support, 'data')], 'never used: the library');
  const teaching = await openTeaching({ support, assets, runtime, visibility: settings() });
  await teaching.change({ action: 'open' });
  const exampleData = path.join(support, 'teaching/example/data');
  assert.deepEqual(teachingDataRoots(support), [exampleData]);
  const file = path.join(support, 'teaching/state.json');
  const good = await fs.readFile(file, 'utf8'), record = JSON.parse(good);
  // An active search in the example: the guard refuses while the record is valid...
  await fs.writeFile(path.join(exampleData, 'desktop-inference-active.json'), JSON.stringify({ pid: process.pid, count: 1 }));
  assert.match(inferenceChangeProblem(support), /current search or answer/);
  // ...and when the record cannot establish the active root it refuses rather than checking the library.
  for (const [name, content] of [['damaged', '{"format":'], ['other-format', JSON.stringify({ ...record, format: 'other' })],
    ['example-without-root', JSON.stringify({ ...record, rootName: null, exampleId: null, root: null })], ['quarantine-without-removal', JSON.stringify({ ...record, project: 'example', rootName: '.removing-' + record.exampleId })],
    ['open-without-id', JSON.stringify({ ...record, project: 'library', exampleId: null })]]) {
    await fs.writeFile(file, content);
    assert.throws(() => teachingDataRoots(support), name);
    assert.match(inferenceChangeProblem(support), /could not be checked/, name);
  }
  await fs.rm(file); await fs.symlink(path.join(support, 'elsewhere'), file);
  assert.match(inferenceChangeProblem(support), /could not be checked/, 'linked record');
  await fs.rm(file); await fs.writeFile(file, good, { mode: 0o600 });
  await fs.chmod(path.join(support, 'teaching'), 0o755);
  assert.match(inferenceChangeProblem(support), /could not be checked/, 'records folder open to others');
  await assert.rejects(teaching.change({ action: 'tried', chapter: 'models' }), /not a private real folder/);
}));

test('typed desktop content operations validate before dispatch and keep projects apart', async () => fixture(async support => {
  await fs.chmod(support, 0o700);
  const { contentDispatch, contentTimeout, MAX_REQUEST_BYTES, MAX_IMPORT_PATHS, MAX_PATH_BYTES } = await import('../mediawell-content.mjs');
  const { TEACHING_CHANGE_MS } = await load();
  const { parseContentArgs } = await import('../mediawell-content-cli.mjs');
  // Two synthetic project databases return the same-looking catalogue/result IDs. The
  // engine DTO also carries a hypothetical future field: it must not reach the CLI.
  const base = { id: 'same-id', recording_id: 'same-id', media_kind: 'image', duration: null, width: 800, height: 500, start: null, end: null, text: '', has_frame: true, source_available: true, transcript_source: null, mime_type: 'image/png', future_download_url: '/api/download/same-id' };
  const rows = { library: { ...base, title: 'Library private source', media_url: '/api/media/same-id', image_url: null, frame_url: null }, example: { ...base, title: 'Synthetic harbour map', media_url: '/api/media/same-id', image_url: '/api/images/same-id', frame_url: '/api/images/same-id' } };
  const extra = { size_bytes: 10, status: 'pending', sha256: 'f'.repeat(64), source_name: 'map.png' };
  const which = runtime => runtime.project?.data.includes('teaching') ? 'example' : 'library';
  const { runtime, calls } = fakeEngine({
    '/api/recordings/same-id/source': (_o, rt) => ({ ...rows[which(rt)], ...extra }),
    '/api/recordings/same-id/passages': (_o, rt) => [rows[which(rt)]],
    '/api/research/results/same-result/markdown': (_o, rt) => ({ markdown: '# ' + which(rt) + '\n' }),
  });
  runtime.project = { data: path.join(support, 'data'), importRoot: null };
  const teaching = await start(support, runtime, settings());
  const send = request => contentDispatch(runtime, support, request, teaching);
  const { future_download_url, media_url, image_url, frame_url, ...publicSource } = { ...rows.library, ...extra };
  assert.deepEqual(await send({ action: 'source', id: 'same-id' }), publicSource, 'exactly the listed metadata fields');
  assert.equal((await send({ action: 'export', id: 'same-result' })).artifact, 'research-exports/same-result.md');
  await send({ action: 'teaching', input: { action: 'open' }, agent: 'unit-agent' });
  const [passage] = await send({ action: 'passages', id: 'same-id' });
  assert.equal(passage.title, 'Synthetic harbour map');
  assert.deepEqual(Object.keys(passage).sort(), ['duration', 'end', 'has_frame', 'height', 'id', 'media_kind', 'mime_type', 'recording_id', 'source_available', 'start', 'text', 'title', 'transcript_source', 'width']);
  assert.equal((await send({ action: 'export', id: 'same-result' })).artifact, 'research-exports/example/same-result.md');
  assert.equal(await fs.readFile(path.join(support, 'research-exports/same-result.md'), 'utf8'), '# library\n');
  assert.equal(await fs.readFile(path.join(support, 'research-exports/example/same-result.md'), 'utf8'), '# example\n');
  assert.deepEqual((await send({ action: 'teaching-state' })).project, 'example');
  // Strict inputs: unknown fields, path misuse and foreign confirmation shapes never reach the engine.
  const media = path.join(support, 'clip.wav'); await fs.writeFile(media, 'synthetic');
  await fs.symlink(media, path.join(support, 'link.wav'));
  await fs.writeFile(path.join(support, 'notes.txt'), 'x');
  const before = calls.length;
  for (const bad of [
    { action: 'library', input: { media_kind: 'document' } }, { action: 'library', input: { url: 'http://x' } },
    { action: 'coverage', input: { source: '../x' } }, { action: 'source', id: '../etc' }, { action: 'source' },
    { action: 'import-preview', input: { paths: ['relative.wav'] } }, { action: 'import-preview', input: { paths: [support + '/../x.wav'] } },
    { action: 'import-preview', input: { paths: [path.join(support, 'link.wav')] } }, { action: 'import-preview', input: { paths: [path.join(support, 'notes.txt')] } },
    { action: 'import-preview', input: { paths: [media, media] } }, { action: 'import-preview', input: { paths: Array.from({ length: MAX_IMPORT_PATHS + 1 }, (_, n) => media + n) } },
    { action: 'import-preview', input: { paths: ['/' + 'a'.repeat(MAX_PATH_BYTES)] } }, { action: 'import-preview', input: { paths: [media], extra: true } },
    { action: 'import-confirm', id: 'not-a-confirmation' }, { action: 'import-confirm', id: 'c'.repeat(48), input: {} },
    { action: 'process', input: { action: 'delete' } }, { action: 'model-download', input: { id: 'other', licence: 'x' } },
    { action: 'model-download', input: { id: 'generation', licence: 'Apache-2.0' } }, { action: 'model-download', input: { id: 'generation', licence: 'Qwen Research', url: 'https://x' } },
    { action: 'processing-state', input: {} }, { action: 'library', agent: 'x'.repeat(121) }, { action: 'teaching', input: { action: 'open', path: '/tmp' } },
  ]) await assert.rejects(send(bad), JSON.stringify(bad).slice(0, 120));
  assert.ok(calls.slice(before).every(call => call.route === '/api/desktop/state'), 'only the licence check read engine state');
  await send({ action: 'import-preview', input: { paths: [media, support] } });
  assert.deepEqual(calls.at(-1).options.body, { paths: [media, support] });
  await send({ action: 'model-download', input: { id: 'generation', licence: 'Qwen Research' } });
  assert.deepEqual(calls.at(-1), { route: '/api/desktop/models/download', options: { method: 'POST', body: { id: 'generation' } }, data: path.join(support, 'teaching/example/data') });
  // Request bound covers the largest valid import batch at worst-case JSON escaping.
  const largest = { action: 'import-preview', input: { paths: Array.from({ length: MAX_IMPORT_PATHS }, () => '/' + '\u0001'.repeat(MAX_PATH_BYTES - 1)) }, agent: '\u0001'.repeat(120) };
  assert.ok(Buffer.byteLength(JSON.stringify(largest)) <= MAX_REQUEST_BYTES);
  // Get started commands wait for their own bounded switch, import and rollback.
  assert.ok(contentTimeout({ action: 'teaching' }) > TEACHING_CHANGE_MS && contentTimeout({ action: 'teaching-state' }) > TEACHING_CHANGE_MS);
  assert.equal(contentTimeout({ action: 'library' }), 35_000);
  // CLI parsing produces exactly these requests, attributed to the CLI by default.
  assert.deepEqual(parseContentArgs(['import-preview', '--path', media, '--path', support, '--agent', 'codex', '--json']), { action: 'import-preview', agent: 'codex', input: { paths: [media, support] } });
  assert.deepEqual(parseContentArgs(['import-confirm', 'c'.repeat(48)]), { action: 'import-confirm', agent: 'cli', id: 'c'.repeat(48) });
  assert.deepEqual(parseContentArgs(['coverage', '--mode', 'frame', '--source', 'same-id']), { action: 'coverage', agent: 'cli', input: { mode: 'frame', source: 'same-id' } });
  assert.deepEqual(parseContentArgs(['model-download', 'generation', '--accept-licence', 'Qwen Research']), { action: 'model-download', agent: 'cli', input: { id: 'generation', licence: 'Qwen Research' } });
  assert.deepEqual(parseContentArgs(['teaching', 'tried', 'models']), { action: 'teaching', agent: 'cli', input: { action: 'tried', chapter: 'models' } });
  assert.deepEqual(parseContentArgs(['teaching', 'state']), { action: 'teaching-state', agent: 'cli' });
  for (const bad of [['library', '--path', '/x'], ['source'], ['teaching', 'open', 'extra'], ['process'], ['import-preview'], ['library', '--agent', 'a', '--agent', 'b']]) assert.throws(() => parseContentArgs(bad));
  // A CLI hide without --agent is recorded as the CLI, in Settings and the lifecycle.
  const other = path.join(support, 'cli-support'); await fs.mkdir(other, { mode: 0o700 });
  const visibility = settings();
  const cliTeaching = await start(other, fakeEngine().runtime, visibility);
  await contentDispatch(runtime, support, parseContentArgs(['teaching', 'hide']), cliTeaching);
  assert.deepEqual(visibility.writes, [{ next: false, agent: 'cli' }]);
  const events = JSON.parse(await fs.readFile(path.join(other, 'teaching/state.json'), 'utf8')).events;
  assert.deepEqual(events.at(-1).by === 'agent' && events.at(-1).agent, 'cli');
}));
