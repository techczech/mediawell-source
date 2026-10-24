'use strict';
// Get started lifecycle and teaching example: persistence, isolation, verified
// removal, work guards, recovery, and the typed content operations around them.
// Synthetic fixtures only, under .build; the engine is a recorded fake (labelled as
// such): these tests prove native lifecycle logic, not a live engine.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const assets = path.join(root, 'desktop/teaching-example');
const fixture = async fn => { await fs.mkdir(path.join(root, '.build'), { recursive: true }); const dir = await fs.mkdtemp(path.join(root, '.build/t-')); try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); } };
const load = () => import('../mediawell-teaching.mjs');

function fakeEngine(overrides = {}) {
  const calls = [];
  const runtime = {
    state: { status: 'ready' }, operation: null, suspended: false, project: null, switches: [], failNext: 0,
    async switchProject(project) {
      runtime.switches.push({ ...project, suspended: runtime.suspended });
      runtime.suspended = false; runtime.project = project;
      if (runtime.failNext) { runtime.failNext--; runtime.state = { status: 'error' }; return; }
      runtime.state = { status: 'ready' };
    },
    async request(route, options) {
      calls.push({ route, options, data: runtime.project?.data });
      const custom = overrides[route]?.(options, runtime);
      if (custom !== undefined) return new Response(JSON.stringify(custom));
      if (route === '/api/desktop/state') return new Response(JSON.stringify({ job: { state: 'idle' }, models: [{ id: 'generation', licence: 'Qwen Research', status: 'absent' }] }));
      if (route === '/api/research/results' || route === '/api/recordings') return new Response('[]');
      if (route === '/api/desktop/import/preview') return new Response(JSON.stringify({ confirmation_id: 'c'.repeat(48), imported: 3, items: [] }));
      if (route === '/api/desktop/import') return new Response(JSON.stringify({ job: { state: 'idle' } }));
      return new Response('{}');
    },
  };
  return { runtime, calls };
}
function settings(initial = true) {
  const writes = [];
  let visible = initial;
  return { writes, get: () => visible, set: async (next, agent) => { writes.push({ next, agent }); visible = next; return { ok: true }; } };
}
async function start(support, runtime, visibility, extra = {}) {
  const { openTeaching } = await load();
  return openTeaching({ support, assets, runtime, visibility, ...extra });
}
async function tree(dir) {
  const out = [];
  async function walk(current, rel) { for (const e of await fs.readdir(current, { withFileTypes: true })) { const p = path.join(current, e.name); out.push(rel + e.name + (e.isDirectory() ? '/' : '')); if (e.isDirectory()) await walk(p, rel + e.name + '/'); } }
  await walk(dir, ''); return out.sort();
}

test('hide, show and tried persist across restart; tried is idempotent and bounded; requests are strict', async () => fixture(async support => {
  const { runtime } = fakeEngine(), visibility = settings();
  let teaching = await start(support, runtime, visibility);
  assert.deepEqual(await teaching.state(), { revision: 0, example: 'absent', project: 'library', hidden: false, tried: [] });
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
  assert.deepEqual(await teaching.state(), { revision: 4, example: 'absent', project: 'library', hidden: true, tried: ['import', 'models', 'research'] });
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
  assert.deepEqual({ ...opened, revision: 0 }, { revision: 0, example: 'open', project: 'example', hidden: false, tried: [] });
  const example = path.join(support, 'teaching/example');
  assert.deepEqual(runtime.switches, [{ data: path.join(example, 'data'), importRoot: path.join(example, 'inputs'), suspended: true }], 'engine requests were held while work was checked, then one switch');
  assert.deepEqual(switched, ['closed-windows']);
  const seed = JSON.parse(await fs.readFile(path.join(assets, 'manifest-teaching-example.json'), 'utf8'));
  for (const file of seed.files) assert.deepEqual(await fs.readFile(path.join(example, 'inputs', file.name)), await fs.readFile(path.join(assets, file.name)));
  const preview = calls.find(call => call.route === '/api/desktop/import/preview');
  assert.deepEqual(preview.options.body, { paths: [path.join(example, 'inputs')] });
  assert.equal(preview.data, path.join(example, 'data'), 'seed import ran against the example engine');
  assert.deepEqual(calls.find(call => call.route === '/api/desktop/import').options.body, { confirmation_id: 'c'.repeat(48) });
  assert.ok(!calls.some(call => call.route.startsWith('/api/desktop/process') || call.route.startsWith('/api/desktop/models')), 'no automatic processing or model download');
  assert.equal(visibility.get(), true);
  // Restart keeps the example as the active project.
  const restarted = await start(support, runtime, visibility);
  assert.deepEqual(restarted.initialProject, { data: path.join(example, 'data'), importRoot: path.join(example, 'inputs') });
  await fs.mkdir(path.join(example, 'data/transcripts'), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(example, 'data/transcripts/derived.json'), '{}');
  const removed = await restarted.change({ action: 'remove' });
  assert.deepEqual({ ...removed, revision: 0 }, { revision: 0, example: 'removed', project: 'library', hidden: true, tried: [] });
  assert.deepEqual(runtime.project, { data: library, importRoot: null });
  assert.deepEqual(await tree(path.join(support, 'teaching')), ['state.json']);
  assert.equal(await fs.readFile(path.join(library, 'session-search.sqlite3'), 'utf8'), 'private library bytes');
  const again = await start(support, runtime, visibility);
  assert.deepEqual(again.initialProject, { data: library, importRoot: null });
  assert.equal((await again.state()).hidden, true, 'hidden across restart until explicit Show');
  await assert.rejects(again.change({ action: 'remove' }), /no teaching example to remove/);
}));

test('unknown, changed, linked or hardlinked example content makes removal refuse and keeps everything', async () => fixture(async support => {
  const { TeachingRefused } = await load();
  for (const plant of ['unknown-input', 'changed-input', 'data-symlink', 'data-hardlink', 'extra-top']) {
    const where = path.join(support, plant); await fs.mkdir(where, { mode: 0o700 });
    const { runtime } = fakeEngine(), visibility = settings();
    let teaching = await start(where, runtime, visibility);
    await teaching.change({ action: 'open' });
    const example = path.join(where, 'teaching/example');
    const outside = path.join(where, 'user-media.wav'); await fs.writeFile(outside, 'user bytes');
    if (plant === 'unknown-input') await fs.writeFile(path.join(example, 'inputs/my-own-recording.wav'), 'user bytes');
    if (plant === 'changed-input') await fs.appendFile(path.join(example, 'inputs/synthetic-harbour-map.png'), 'edited');
    if (plant === 'data-symlink') await fs.symlink(outside, path.join(example, 'data/link.wav'));
    if (plant === 'data-hardlink') await fs.link(outside, path.join(example, 'data/hard.wav'));
    if (plant === 'extra-top') await fs.writeFile(path.join(example, 'notes.txt'), 'mine');
    const before = await tree(example);
    await assert.rejects(teaching.change({ action: 'remove' }), TeachingRefused);
    assert.deepEqual(await tree(example), before, plant);
    assert.equal(await fs.readFile(outside, 'utf8'), 'user bytes');
    const state = await teaching.state();
    assert.equal(state.example, 'open'); assert.equal(state.project, 'library'); assert.match(state.notice, /could not be removed safely/);
    assert.deepEqual(runtime.project, { data: path.join(where, 'data'), importRoot: null }, 'library restored even when removal refuses');
    // Restart retains the library and the kept example; once the planted content is gone, Remove succeeds.
    teaching = await start(where, runtime, visibility);
    assert.equal(teaching.initialProject.data, path.join(where, 'data'));
    if (plant !== 'changed-input') {
      await fs.rm(path.join(example, plant === 'unknown-input' ? 'inputs/my-own-recording.wav' : plant === 'data-symlink' ? 'data/link.wav' : plant === 'data-hardlink' ? 'data/hard.wav' : 'notes.txt'));
      assert.equal((await teaching.change({ action: 'remove' })).example, 'removed');
      assert.equal(await fs.readFile(outside, 'utf8'), 'user bytes');
    }
  }
}));

test('switches refuse during running work, native dialogs and content commands, without changing state', async () => fixture(async support => {
  const { TeachingRefused, MESSAGES } = await load();
  const busy = { job: false, download: false, research: false };
  const { runtime } = fakeEngine({
    '/api/desktop/state': () => ({ job: { state: busy.job ? 'processing' : 'idle' }, models: [{ id: 'embedding', status: busy.download ? 'downloading' : 'ready' }] }),
    '/api/research/results': () => busy.research ? [{ id: 'r', state: 'running' }] : [],
  });
  const visibility = settings();
  const teaching = await start(support, runtime, visibility);
  for (const [key, message] of [['job', MESSAGES.job], ['download', MESSAGES.download], ['research', MESSAGES.research]]) {
    busy[key] = true;
    await assert.rejects(teaching.change({ action: 'open' }), error => error instanceof TeachingRefused && error.message === message);
    assert.equal(runtime.suspended, false, 'renderer requests resume after a refusal');
    busy[key] = false;
  }
  // A native dialog (lease) in progress refuses the switch; a switch refuses new leases.
  let release;
  const dialog = teaching.guard(() => new Promise(resolve => { release = resolve; }));
  await assert.rejects(teaching.change({ action: 'open' }), error => error.message === MESSAGES.nativeWork);
  release(); await dialog;
  runtime.state = { status: 'installed' };
  await assert.rejects(teaching.change({ action: 'open' }), error => error.message === MESSAGES.engine);
  runtime.state = { status: 'ready' };
  assert.deepEqual(runtime.switches, []);
  assert.equal(await fs.lstat(path.join(support, 'teaching/example')).catch(() => null), null);
  assert.equal((await teaching.state()).revision, 0);
  let resolveSwitch;
  runtime.switchProject = project => new Promise(resolve => { resolveSwitch = () => { runtime.project = project; resolve(); }; });
  const opening = teaching.change({ action: 'open' });
  while (!resolveSwitch) await new Promise(r => setTimeout(r, 5));
  await assert.rejects(teaching.guard(async () => 'export'), error => error.message === MESSAGES.busy);
  await assert.rejects(teaching.change({ action: 'hide' }), error => error.message === MESSAGES.busy);
  const pendingState = teaching.state();
  resolveSwitch();
  assert.equal((await pendingState).project, 'example', 'a reloaded document reads the committed project, never the old one');
  assert.equal((await opening).project, 'example');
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

test('startup recovery rolls back interrupted opens, finishes removals and refuses replaced roots', async () => fixture(async support => {
  const { runtime } = fakeEngine(), visibility = settings();
  let teaching = await start(support, runtime, visibility);
  await teaching.change({ action: 'open' });
  const file = path.join(support, 'teaching/state.json');
  const record = JSON.parse(await fs.readFile(file, 'utf8'));
  // Crash during open (committed project still library, pending recorded).
  await fs.writeFile(file, JSON.stringify({ ...record, example: 'absent', project: 'library', pending: { action: 'open', id: record.exampleId } }));
  teaching = await start(support, runtime, visibility);
  let state = await teaching.state();
  assert.equal(state.example, 'absent'); assert.equal(state.project, 'library'); assert.match(state.notice, /interrupted/);
  assert.deepEqual(await tree(path.join(support, 'teaching')), ['state.json']);
  // A replaced example root (same name, different folder) is never reopened.
  await teaching.change({ action: 'open' });
  const example = path.join(support, 'teaching/example');
  await fs.rename(example, path.join(support, 'teaching/moved'));
  await fs.cp(path.join(support, 'teaching/moved'), example, { recursive: true });
  teaching = await start(support, runtime, visibility);
  assert.equal(teaching.initialProject.data, path.join(support, 'data'));
  state = await teaching.state();
  assert.equal(state.project, 'library'); assert.equal(state.example, 'open'); assert.match(state.notice, /could not be reopened safely/);
  await assert.rejects(teaching.change({ action: 'remove' }), /kept the teaching example folder/);
  assert.ok(await fs.lstat(example) && await fs.lstat(path.join(support, 'teaching/moved')), 'both copies kept');
  // Crash during removal after quarantine: startup finishes the verified removal.
  await fs.rm(example, { recursive: true }); await fs.rename(path.join(support, 'teaching/moved'), example);
  const current = JSON.parse(await fs.readFile(file, 'utf8'));
  const quarantine = path.join(support, 'teaching', '.removing-' + current.exampleId);
  await fs.rename(example, quarantine);
  await fs.writeFile(file, JSON.stringify({ ...current, notice: undefined, project: 'library', rootName: path.basename(quarantine), pending: { action: 'remove', id: current.exampleId } }));
  teaching = await start(support, runtime, visibility);
  state = await teaching.state();
  assert.equal(state.example, 'removed'); assert.equal(state.hidden, true);
  assert.deepEqual(await tree(path.join(support, 'teaching')), ['state.json']);
  // A damaged record is set aside, not overwritten, and the library opens.
  await fs.writeFile(file, '{"format":"other"}');
  teaching = await start(support, runtime, visibility);
  assert.match((await teaching.state()).notice, /damaged/);
  assert.ok((await fs.readdir(path.join(support, 'teaching'))).some(name => name.startsWith('state.damaged-')));
}));

test('unsafe Get started folder and teaching data roots for the Settings guard', async () => fixture(async support => {
  const { openTeaching, teachingDataRoots } = await load();
  const { runtime } = fakeEngine();
  await fs.mkdir(path.join(support, 'elsewhere'), { mode: 0o700 });
  await fs.symlink(path.join(support, 'elsewhere'), path.join(support, 'teaching'));
  await assert.rejects(openTeaching({ support, assets, runtime, visibility: settings() }), /not a private real folder/);
  await fs.rm(path.join(support, 'teaching'));
  assert.deepEqual(teachingDataRoots(support), [path.join(support, 'data')]);
  const teaching = await openTeaching({ support, assets, runtime, visibility: settings() });
  await teaching.change({ action: 'open' });
  assert.deepEqual(teachingDataRoots(support), [path.join(support, 'teaching/example/data')]);
  await fs.chmod(path.join(support, 'teaching'), 0o755);
  await assert.rejects(teaching.change({ action: 'tried', chapter: 'models' }), /not a private real folder/);
}));

test('typed desktop content operations validate before dispatch and keep projects apart', async () => fixture(async support => {
  await fs.chmod(support, 0o700);
  const { contentDispatch, MAX_REQUEST_BYTES, MAX_IMPORT_PATHS, MAX_PATH_BYTES } = await import('../mediawell-content.mjs');
  const { parseContentArgs } = await import('../mediawell-content-cli.mjs');
  // Two synthetic project databases return the same-looking catalogue/result IDs.
  const rows = { library: { id: 'same-id', title: 'Library private source', media_url: '/api/media/same-id', image_url: null, frame_url: null }, example: { id: 'same-id', title: 'Synthetic harbour map', media_url: '/api/media/same-id', image_url: '/api/images/same-id', frame_url: '/api/images/same-id' } };
  const which = runtime => runtime.project?.data.includes('teaching') ? 'example' : 'library';
  const { runtime, calls } = fakeEngine({
    '/api/recordings/same-id/source': (_o, rt) => rows[which(rt)],
    '/api/recordings/same-id/passages': (_o, rt) => [rows[which(rt)]],
    '/api/research/results/same-result/markdown': (_o, rt) => ({ markdown: '# ' + which(rt) + '\n' }),
  });
  runtime.project = { data: path.join(support, 'data'), importRoot: null };
  const teaching = await start(support, runtime, settings());
  const send = request => contentDispatch(runtime, support, request, teaching);
  assert.deepEqual(await send({ action: 'source', id: 'same-id' }), { id: 'same-id', title: 'Library private source' }, 'metadata only, no playback routes');
  assert.equal((await send({ action: 'export', id: 'same-result' })).artifact, 'research-exports/same-result.md');
  await send({ action: 'teaching', input: { action: 'open' }, agent: 'unit-agent' });
  assert.deepEqual(await send({ action: 'passages', id: 'same-id' }), [{ id: 'same-id', title: 'Synthetic harbour map' }]);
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
  // CLI parsing produces exactly these requests.
  assert.deepEqual(parseContentArgs(['import-preview', '--path', media, '--path', support, '--agent', 'codex', '--json']), { action: 'import-preview', agent: 'codex', input: { paths: [media, support] } });
  assert.deepEqual(parseContentArgs(['import-confirm', 'c'.repeat(48)]), { action: 'import-confirm', id: 'c'.repeat(48) });
  assert.deepEqual(parseContentArgs(['coverage', '--mode', 'frame', '--source', 'same-id']), { action: 'coverage', input: { mode: 'frame', source: 'same-id' } });
  assert.deepEqual(parseContentArgs(['model-download', 'generation', '--accept-licence', 'Qwen Research']), { action: 'model-download', input: { id: 'generation', licence: 'Qwen Research' } });
  assert.deepEqual(parseContentArgs(['teaching', 'tried', 'models']), { action: 'teaching', input: { action: 'tried', chapter: 'models' } });
  assert.deepEqual(parseContentArgs(['teaching', 'state']), { action: 'teaching-state' });
  for (const bad of [['library', '--path', '/x'], ['source'], ['teaching', 'open', 'extra'], ['process'], ['import-preview'], ['library', '--agent', 'a', '--agent', 'b']]) assert.throws(() => parseContentArgs(bad));
}));
