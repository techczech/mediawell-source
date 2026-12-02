'use strict';
// Folder-gallery state, windowing and preview-queue seams. The TypeScript modules are bundled
// with the web build's esbuild and exercised directly; no window, no engine, synthetic data only.
// MEDIAWELL_WEB_SRC points the same tests at another web/src folder (the before-copy red run).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const root = path.resolve(__dirname, '../..');
const src = process.env.MEDIAWELL_WEB_SRC ? path.resolve(process.env.MEDIAWELL_WEB_SRC) : path.join(root, 'web/src');
const scratchBase = path.join(root, '.build/ticket02');

async function load(name) {
  const { build } = await import(path.join(root, 'web/node_modules/esbuild/lib/main.js'));
  await fs.mkdir(scratchBase, { recursive: true });
  const dir = await fs.mkdtemp(path.join(scratchBase, 'unit-'));
  try {
    const outfile = path.join(dir, name + '.cjs');
    await build({ entryPoints: [path.join(src, name + '.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
    return require(outfile);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

const HEX = n => n.toString(16).padStart(32, '0');
const row = (n, over = {}) => ({ locationId: 'a'.repeat(32), itemId: HEX(n), revision: 'b'.repeat(64), name: `photo-${n}.jpg`, folder: '', kind: 'image', availability: 'available',
  sizeBytes: 1000 + n, width: 40, height: 30, duration: null, catalogueId: null, previewState: 'not-prepared', ...over });
const location = (over = {}) => ({ locationId: 'a'.repeat(32), engineEpoch: 'e1', name: 'Synthetic', displayPath: '/synthetic', discovery: 'running', inventoryComplete: false,
  foundCount: 0, foundBytes: 0, skipped: 0, limitReached: false, ...over });
const page = (items, over = {}) => ({ locationId: 'a'.repeat(32), engineEpoch: 'e1', items, cursor: 'c'.repeat(40), foundCount: items.length, discovery: 'running', inventoryComplete: false, ...over });

test('filename filter and sort use names only and never move identities', async () => {
  const s = await load('mediawell-browse-state');
  let state = s.browseReducer(s.initialBrowseState, { type: 'opened', location: location() });
  state = s.browseReducer(state, { type: 'page', page: page([row(1, { name: 'b-10.png' }), row(2, { name: 'a-2.png', kind: 'document' }), row(3, { name: 'B-2.png' }), row(4, { name: 'notes.txt', kind: 'text' })]) });
  const c = state.collections[state.activeKey];
  assert.deepEqual(s.visibleItems(c, '', 'folder').map(i => i.id), [HEX(1), HEX(2), HEX(3), HEX(4)]);
  assert.deepEqual(s.visibleItems(c, '', 'name').map(i => i.name), ['a-2.png', 'B-2.png', 'b-10.png', 'notes.txt']);
  assert.deepEqual(s.visibleItems(c, '  B-', 'folder').map(i => i.id), [HEX(1), HEX(3)], 'case-insensitive substring of the filename only');
  assert.deepEqual(s.visibleItems(c, 'image', 'folder'), [], 'kind and other metadata are not matched by the filename filter');
  assert.deepEqual(s.visibleItems(c, '', 'kind').map(i => i.kind), ['document', 'image', 'image', 'text']);
  // A selection that a filter hides is named, never swapped for another item.
  const visible = s.visibleItems(c, 'notes', 'folder');
  assert.equal(s.selectionOutsideFilter(visible, HEX(1)), true);
  assert.equal(s.selectionOutsideFilter(visible, HEX(4)), false);
  assert.equal(s.selectionOutsideFilter(visible, null), false);
});

test('new pages append unseen ids only and keep the selection on the same item', async () => {
  const s = await load('mediawell-browse-state');
  let state = s.browseReducer(s.initialBrowseState, { type: 'opened', location: location() });
  state = s.browseReducer(state, { type: 'page', page: page([row(1), row(2)]) });
  state = s.browseReducer(state, { type: 'select', id: HEX(2) });
  state = s.browseReducer(state, { type: 'page', page: page([row(2), row(3)], { cursor: 'd'.repeat(40) }) });
  const c = state.collections[state.activeKey];
  assert.deepEqual(c.items.map(i => i.id), [HEX(1), HEX(2), HEX(3)]);
  // Ticket 03: one shared selection (selectedIds/activeId) replaced selectedId. Was: `assert.equal(state.selectedId, HEX(2));`
  assert.deepEqual([state.selectedIds, state.activeId], [[HEX(2)], HEX(2)]);
  assert.equal(c.cursor, 'd'.repeat(40));
  assert.equal(c.items[0].previewUrl, `/api/browse/items/${'a'.repeat(32)}/${HEX(1)}/preview?revision=${'b'.repeat(64)}`);
});

test('an engine epoch change drops rows, cursor and selection instead of matching by position', async () => {
  const s = await load('mediawell-browse-state');
  let state = s.browseReducer(s.initialBrowseState, { type: 'opened', location: location() });
  state = s.browseReducer(state, { type: 'page', page: page([row(1), row(2)]) });
  state = s.browseReducer(state, { type: 'select', id: HEX(2) });
  state = s.browseReducer(state, { type: 'page', page: page([row(9)], { engineEpoch: 'e2' }) });
  const c = state.collections[state.activeKey];
  assert.deepEqual(c.items.map(i => i.id), [HEX(9)]);
  // Ticket 03: selectedId became the shared selection. Was: `assert.equal(state.selectedId, null); assert.equal(s.selectedItem(c, state.selectedId), null);`
  assert.deepEqual([state.selectedIds, state.anchorId, state.activeId], [[], null, null]);
  assert.equal(s.selectedItem(c, state.activeId), null);
  assert.match(state.notice, /refreshed/);
  assert.equal(c.engineEpoch, 'e2');
});

test('empty, no folder, no matches, stopped, failed and disconnected are distinct', async () => {
  const s = await load('mediawell-browse-state');
  const make = (over, items = []) => ({ ...s.browseReducer(s.browseReducer(s.initialBrowseState, { type: 'opened', location: location(over) }), { type: 'page', page: page(items, { discovery: over.discovery ?? 'running', inventoryComplete: !!over.inventoryComplete }) }) });
  const view = state => s.viewState(state.collections[state.activeKey], s.visibleItems(state.collections[state.activeKey], state.query, state.sort).length);
  assert.equal(s.viewState(null, 0), 'no-folder');
  assert.equal(view(make({})), 'searching');
  assert.equal(view(make({ discovery: 'complete', inventoryComplete: true })), 'empty');
  assert.equal(view(make({ discovery: 'stopped' })), 'stopped', 'an unfinished empty scan is not an empty folder');
  assert.equal(view(make({ discovery: 'failed' })), 'failed');
  let withItems = make({}, [row(1)]);
  assert.equal(view(withItems), 'populated');
  withItems = s.browseReducer(withItems, { type: 'query', query: 'zzz' });
  assert.equal(view(withItems), 'no-matches');
  const down = s.browseReducer(withItems, { type: 'disconnected', key: withItems.activeKey });
  assert.equal(view(down), 'disconnected');
  assert.equal(down.collections[down.activeKey].items.length, 1, 'a disconnected folder keeps what was found');
  assert.equal(s.browseReducer(withItems, { type: 'failed', key: withItems.activeKey, message: 'x' }).collections[withItems.activeKey].failure, 'x');
});

test('partial counts stay labelled until discovery completes', async () => {
  const s = await load('mediawell-browse-state');
  let state = s.browseReducer(s.initialBrowseState, { type: 'opened', location: location() });
  state = s.browseReducer(state, { type: 'page', page: page([row(1), row(2)]) });
  let c = state.collections[state.activeKey];
  assert.equal(s.countLabel(c, 2, ''), '2 found so far');
  assert.equal(s.countLabel(c, 1, 'x'), '1 of 2 found so far');
  state = s.browseReducer(state, { type: 'page', page: page([], { discovery: 'complete', inventoryComplete: true, cursor: null }) });
  assert.equal(s.countLabel(state.collections[state.activeKey], 2, ''), '2 items');
});

test('the imported library is a collection with canonical ids, strict media routes and pending state', async () => {
  const s = await load('mediawell-browse-state');
  const api = await load('mediawell-browse-api');
  const rows = [
    { id: 'rec-image', title: 'Photo', media_kind: 'image', duration: null, width: 40, height: 30, mime_type: 'image/png', has_video: false, status: 'pending', passages: 0, transcript_source: null, has_audio: false, source_available: true, image_url: null, size_bytes: 10 },
    { id: 'rec/odd id', title: 'Recording', media_kind: 'audio', duration: 8, width: null, height: null, mime_type: 'audio/wav', has_video: false, status: 'indexed', passages: 2, transcript_source: 'whisper', has_audio: true, source_available: false },
  ];
  const items = api.catalogueItems(rows);
  assert.deepEqual(items.map(i => i.id), ['rec-image', 'rec/odd id'], 'canonical source ids are unchanged');
  assert.deepEqual(items.map(i => i.catalogueId), ['rec-image', 'rec/odd id']);
  assert.equal(items[0].previewUrl, '/api/images/rec-image');
  assert.equal(items[0].status, 'pending');
  assert.equal(items[1].previewUrl, null);
  assert.equal(items[1].availability, 'missing');
  let state = s.browseReducer(s.initialBrowseState, { type: 'catalogue', items });
  assert.equal(state.activeKey, s.CATALOGUE_KEY);
  assert.equal(state.collections[s.CATALOGUE_KEY].foundCount, 2);
  assert.equal(state.collections[s.CATALOGUE_KEY].inventoryComplete, true);
  // Opening a folder never touches the catalogue collection, and a refresh keeps it.
  state = s.browseReducer(state, { type: 'opened', location: location() });
  state = s.browseReducer(state, { type: 'catalogue', items });
  assert.deepEqual(state.order, [s.CATALOGUE_KEY, 'a'.repeat(32)]);
  assert.equal(state.collections[s.CATALOGUE_KEY].items.length, 2);
});

test('the mounted gallery stays bounded as a synthetic inventory grows', async () => {
  const w = await load('mediawell-browse-window');
  const geometry = { columns: 5, rowHeight: 208, gap: 12 };
  let widest = 0;
  for (const count of [10, 1_000, 25_000, 1_000_000]) {
    for (const top of [0, 123_456 % (count * 10), count * 10]) {
      for (const viewport of [300, 900, 2400, 40_000]) {
        const r = w.windowRange(count, geometry, top, viewport);
        widest = Math.max(widest, r.end - r.start);
        assert.ok(r.end - r.start <= w.MAX_MOUNTED_CARDS, `count ${count} top ${top} viewport ${viewport}: ${r.end - r.start}`);
        assert.ok(r.start >= 0 && r.end <= count && r.start <= r.end);
      }
    }
  }
  assert.ok(widest > 50, 'the window is actually used');
  const r = w.windowRange(1_000_000, geometry, 220 * 4000, 900);
  assert.ok(r.start >= 4000 * 5 - 2 * 5 && r.start <= 4000 * 5, 'window follows the scroll position');
  assert.equal(r.totalHeight, Math.ceil(1_000_000 / 5) * 220 - 12);
  assert.equal(w.windowRange(0, geometry, 0, 900).end, 0);
  assert.equal(w.columnsFor(900, 190, 12), 4);
  assert.equal(w.columnsFor(50, 190, 12), 1);
  // A keyboard move to an off-screen row scrolls just enough.
  assert.equal(w.scrollToIndex(0, geometry, 500, 600), 0);
  assert.equal(w.scrollToIndex(5 * 10, geometry, 0, 600), 10 * 220 + 208 - 600);
  assert.equal(w.scrollToIndex(5, geometry, 0, 600), 0);
});

function harness(concurrency = 4) {
  const calls = [], created = [], revoked = [];
  const deps = {
    fetchImage: (url, signal) => new Promise((resolve, reject) => {
      const call = { url, signal, settle: size => resolve(new Blob([new Uint8Array(size)])), fail: () => reject(new Error('x')), aborted: false };
      signal.addEventListener('abort', () => { call.aborted = true; reject(new DOMException('aborted', 'AbortError')); });
      calls.push(call);
    }),
    createURL: blob => { const url = `blob:${created.length}:${blob.size}`; created.push(url); return url; },
    revokeURL: url => revoked.push(url),
  };
  return { calls, created, revoked, deps };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('previews: at most four in flight, queued work waits, cancelled work never starts', async () => {
  const { PreviewQueue } = await load('mediawell-browse-previews');
  const h = harness();
  const q = new PreviewQueue(h.deps);
  const results = new Map();
  const cancels = [];
  for (let i = 0; i < 20; i++) cancels.push(q.request(`k${i}`, `/u${i}`, r => results.set(`k${i}`, r)));
  assert.equal(h.calls.length, 4);
  assert.equal(q.inFlight, 4);
  assert.equal(q.queued, 16);
  for (let i = 4; i < 12; i++) cancels[i](); // scrolled away before they started
  assert.equal(q.queued, 8);
  h.calls[0].settle(10); await tick();
  assert.equal(h.calls.length, 5, 'the next waiting request starts when one finishes');
  assert.equal(h.calls[4].url, '/u12', 'cancelled requests were skipped');
  while (results.size < 12) { for (const call of h.calls) if (!call.aborted) call.settle(10); await tick(); }
  assert.ok(q.peak <= 4, `peak ${q.peak}`);
  assert.ok(![...Array(8).keys()].some(i => h.calls.some(c => c.url === `/u${i + 4}`)), 'no cancelled request was ever fetched');
  q.dispose();
});

test('previews: a cancelled in-flight request is aborted and its late response is dropped', async () => {
  const { PreviewQueue } = await load('mediawell-browse-previews');
  const h = harness();
  const q = new PreviewQueue(h.deps);
  const seen = [];
  const cancel = q.request('k', '/u', r => seen.push(r));
  assert.equal(h.calls.length, 1);
  cancel();
  assert.equal(h.calls[0].aborted, true);
  await tick();
  assert.deepEqual(seen, []);
  assert.equal(h.created.length, 0, 'no object URL is created for a stale response');
  assert.equal(q.inFlight, 0);
  // A response that ignores the abort still creates nothing.
  const stale = harness();
  const q2 = new PreviewQueue({ ...stale.deps, fetchImage: async () => new Blob([new Uint8Array(5)]) });
  const cancel2 = q2.request('s', '/s', r => seen.push(r));
  cancel2(); await tick();
  assert.deepEqual(seen, []);
  assert.equal(stale.created.length, 0);
  q.dispose(); q2.dispose();
});

test('previews: shared requests share one fetch; retained URLs are bounded, evicted and revoked', async () => {
  const mod = await load('mediawell-browse-previews');
  const h = harness();
  const q = new mod.PreviewQueue(h.deps);
  const got = [];
  const a = q.request('k', '/u', r => got.push(['a', r]));
  const b = q.request('k', '/u', r => got.push(['b', r]));
  assert.equal(h.calls.length, 1);
  a(); assert.equal(h.calls[0].aborted, false, 'one waiter left, the request continues');
  h.calls[0].settle(10); await tick();
  assert.deepEqual(got.map(([who, r]) => [who, r.state]), [['b', 'ready']]);
  assert.equal(q.peek('k').state, 'ready');
  b();
  // Count bound: retained entries never exceed the cap, evicted URLs are revoked.
  for (let i = 0; i < mod.PREVIEW_RETAINED.entries + 25; i++) { q.request(`n${i}`, `/n${i}`, () => {}); for (const call of h.calls) if (!call.aborted && !call.done) { call.done = true; call.settle(1); } await tick(); await tick(); }
  assert.ok(q.retained.entries <= mod.PREVIEW_RETAINED.entries, `entries ${q.retained.entries}`);
  assert.ok(h.revoked.length >= 20, `revoked ${h.revoked.length}`);
  // Byte bound.
  const big = harness(); const q2 = new mod.PreviewQueue(big.deps);
  for (let i = 0; i < 4; i++) { q2.request(`b${i}`, `/b${i}`, () => {}); big.calls[i].settle(24 * 1024 * 1024); await tick(); await tick(); }
  assert.ok(q2.retained.bytes <= mod.PREVIEW_RETAINED.bytes, `bytes ${q2.retained.bytes}`);
  assert.equal(big.revoked.length, 2, 'four 24 MiB entries against a 64 MiB bound: the two oldest were evicted and revoked');
  assert.equal(q2.retained.entries, 2);
  const open = h.created.filter(u => !h.revoked.includes(u)).length;
  q.dispose();
  assert.equal(h.created.length, h.revoked.length, 'dispose revokes every remaining URL');
  assert.ok(open > 0 && q.retained.entries === 0);
  q2.dispose();
});

// ---- Review repairs (2026-10-29) ----
test('a finished scan with pages still to load is labelled as loaded, not as an exact total (SPEC-2)', async () => {
  const s = await load('mediawell-browse-state');
  let state = s.browseReducer(s.initialBrowseState, { type: 'opened', location: location({ discovery: 'complete', inventoryComplete: true, foundCount: 5, foundBytes: 5000 }) });
  state = s.browseReducer(state, { type: 'page', page: page([row(1)], { discovery: 'complete', inventoryComplete: true, foundCount: 5 }) });
  let c = state.collections[state.activeKey];
  assert.equal(c.retrieved, false);
  assert.equal(s.countLabel(c, 1, ''), '1 of 5 loaded');
  assert.equal(s.countLabel(c, 1, 'photo'), '1 of 1 loaded (5 found)');
  assert.equal(s.bytesLabel(c), '1 KB loaded of 5 KB');
  state = s.browseReducer(state, { type: 'page', page: page([row(2), row(3), row(4), row(5)], { discovery: 'complete', inventoryComplete: true, foundCount: 5, cursor: null }) });
  c = state.collections[state.activeKey];
  assert.equal(c.retrieved, true);
  assert.equal(s.countLabel(c, 5, ''), '5 items');
  assert.equal(s.bytesLabel(c), '5 KB');
});

test('a completed empty-looking open is not retrieved until its last page arrives, and a state refresh keeps that truth (SPEC-2)', async () => {
  const s = await load('mediawell-browse-state');
  let state = s.browseReducer(s.initialBrowseState, { type: 'opened', location: location({ discovery: 'complete', inventoryComplete: true, foundCount: 12 }) });
  assert.equal(state.collections[state.activeKey].retrieved, false, 'complete before the first page is not "all loaded"');
  state = s.browseReducer(state, { type: 'location', location: location({ discovery: 'complete', inventoryComplete: true, foundCount: 12, foundBytes: 9000 }) });
  const c = state.collections[state.activeKey];
  assert.equal(c.foundBytes, 9000, 'bytes come from the refreshed engine state');
  assert.equal(s.countLabel(c, 0, ''), '0 of 12 loaded');
});

test('a page that started before a newer state answer adds rows but does not move discovery flags (SPEC-3)', async () => {
  const s = await load('mediawell-browse-state');
  let state = s.browseReducer(s.initialBrowseState, { type: 'opened', location: location() });
  state = s.browseReducer(state, { type: 'location', location: location({ discovery: 'stopped', foundCount: 2 }) });
  state = s.browseReducer(state, { type: 'page', page: page([row(1), row(2)], { discovery: 'running' }), keepFlags: true });
  const c = state.collections[state.activeKey];
  assert.equal(c.items.length, 2);
  assert.equal(c.discovery, 'stopped');
});

test('the checked folder answer is its own state: unavailable has its own view and never reads as disconnected or empty (SPEC-4)', async () => {
  const s = await load('mediawell-browse-state');
  let state = s.browseReducer(s.initialBrowseState, { type: 'opened', location: location({ discovery: 'complete', inventoryComplete: true }) });
  assert.equal(state.collections[state.activeKey].root, 'unknown');
  state = s.browseReducer(state, { type: 'root', key: state.activeKey, root: 'unavailable' });
  assert.equal(s.viewState(state.collections[state.activeKey], 0), 'unavailable');
  state = s.browseReducer(state, { type: 'page', page: page([row(1)], { discovery: 'complete', inventoryComplete: true, cursor: null }) });
  assert.equal(s.viewState(state.collections[state.activeKey], 1), 'populated', 'found rows stay on screen');
  assert.equal(state.collections[state.activeKey].root, 'unavailable', 'a page does not claim the folder is back');
  state = s.browseReducer(state, { type: 'root', key: state.activeKey, root: 'available' });
  assert.equal(state.collections[state.activeKey].root, 'available');
});

 test('checked preview reader refuses SVG and false JPEG signatures', async () => {
  const { browserPreviewDeps } = await load('mediawell-browse-previews');
  const saved = global.fetch;
  try {
    for (const [mime, body] of [['image/svg+xml','<svg/>'],['image/jpeg','invalid']]) {
      global.fetch = async () => new Response(body, {headers:{'content-type':mime}});
      await assert.rejects(browserPreviewDeps.fetchImage('/api/browse/items/synthetic/preview', new AbortController().signal));
    }
    global.fetch = async () => new Response(new Uint8Array([255,216,255,217]), {headers:{'content-type':'image/jpeg'}});
    assert.equal((await browserPreviewDeps.fetchImage('/api/browse/items/synthetic/preview',new AbortController().signal)).size,4);
  } finally { global.fetch = saved; }
});


test('hosted desktop reports an intentional assertion failure', () => {
  assert.fail('Intentional hosted desktop gate qualification failure');
});
