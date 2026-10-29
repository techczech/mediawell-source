'use strict';
// Shared selection, ordering, layout mode and gallery position (ticket 03). The TypeScript
// modules are bundled with the web build's esbuild and exercised directly: no window, no
// engine, synthetic rows only. MEDIAWELL_WEB_SRC points the same tests at another web/src
// folder (the before-copy red run).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const root = path.resolve(__dirname, '../..');
const src = process.env.MEDIAWELL_WEB_SRC ? path.resolve(process.env.MEDIAWELL_WEB_SRC) : path.join(root, 'web/src');
const scratchBase = path.join(root, '.build/ticket03');

async function load(file) {
  const { build } = await import(path.join(root, 'web/node_modules/esbuild/lib/main.js'));
  await fs.mkdir(scratchBase, { recursive: true });
  const dir = await fs.mkdtemp(path.join(scratchBase, 'unit-'));
  try {
    const outfile = path.join(dir, path.basename(file) + '.cjs');
    await build({ entryPoints: [path.join(src, file)], outfile, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', logLevel: 'silent',
      nodePaths: [path.join(root, 'web/node_modules')], loader: { '.css': 'empty' } });
    return require(outfile);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

const HEX = n => n.toString(16).padStart(32, '0');
const row = (n, over = {}) => ({ locationId: 'a'.repeat(32), itemId: HEX(n), revision: 'b'.repeat(64), name: `photo-${n}.jpg`, folder: '', kind: 'image', availability: 'available',
  sizeBytes: 1000 + n, width: 40, height: 30, duration: null, catalogueId: null, previewState: 'not-prepared', ...over });
const location = (over = {}) => ({ locationId: 'a'.repeat(32), engineEpoch: 'e1', name: 'Synthetic', displayPath: '/synthetic', discovery: 'complete', inventoryComplete: true,
  foundCount: 0, foundBytes: 0, skipped: 0, limitReached: false, ...over });
const page = (items, over = {}) => ({ locationId: 'a'.repeat(32), engineEpoch: 'e1', items, cursor: null, foundCount: items.length, discovery: 'complete', inventoryComplete: true, ...over });

// Six rows whose folder order differs from name order: e, c, a, f, b, d.
const NAMES = ['e-quay.jpg', 'c-rocks.jpg', 'a-headland.jpg', 'f-notice.png', 'b-poster.png', 'd-survey.pdf'];
async function opened() {
  const s = await load('mediawell-browse-state.ts');
  let state = s.browseReducer(s.initialBrowseState, { type: 'opened', location: location() });
  state = s.browseReducer(state, { type: 'page', page: page(NAMES.map((name, n) => row(n + 1, { name, kind: name.endsWith('pdf') ? 'document' : 'image' }))) });
  const order = st => s.visibleItems(st.collections[st.activeKey], st.query, st.sort).map(item => item.id);
  const reduce = (st, action) => s.browseReducer(st, action);
  return { s, state, order, reduce };
}
const id = name => HEX(NAMES.indexOf(name) + 1);

test('Command-click toggles ids; Shift-click ranges follow the current sorted order; Clear clears everything', async () => {
  const { s, state: start, order, reduce } = await opened();
  let state = reduce(start, { type: 'sort', sort: 'name' });
  assert.deepEqual(order(state), ['a-headland.jpg', 'b-poster.png', 'c-rocks.jpg', 'd-survey.pdf', 'e-quay.jpg', 'f-notice.png'].map(id));
  state = reduce(state, { type: 'select', id: id('b-poster.png'), reveal: true });
  state = reduce(state, { type: 'extend', id: id('e-quay.jpg'), order: order(state) });
  assert.deepEqual(state.selectedIds, ['b-poster.png', 'c-rocks.jpg', 'd-survey.pdf', 'e-quay.jpg'].map(id), 'range in name order, not folder order');
  assert.equal(state.anchorId, id('b-poster.png'));
  assert.equal(state.activeId, id('e-quay.jpg'));
  state = reduce(state, { type: 'toggle', id: id('c-rocks.jpg') });
  assert.deepEqual(state.selectedIds, ['b-poster.png', 'd-survey.pdf', 'e-quay.jpg'].map(id));
  state = reduce(state, { type: 'toggle', id: id('a-headland.jpg') });
  assert.deepEqual([...state.selectedIds].sort(), ['a-headland.jpg', 'b-poster.png', 'd-survey.pdf', 'e-quay.jpg'].map(id).sort());
  assert.equal(state.anchorId, id('a-headland.jpg'));
  // Shift from the new anchor replaces the selection with the contiguous visible run.
  state = reduce(state, { type: 'extend', id: id('c-rocks.jpg'), order: order(state) });
  assert.deepEqual(state.selectedIds, ['a-headland.jpg', 'b-poster.png', 'c-rocks.jpg'].map(id));
  const items = s.selectedItems(state.collections[state.activeKey], state.selectedIds);
  assert.deepEqual(items.map(item => item.name), ['a-headland.jpg', 'b-poster.png', 'c-rocks.jpg'], 'the aggregate scope is the actual selection');
  state = reduce(state, { type: 'select', id: null });
  assert.deepEqual([state.selectedIds, state.anchorId, state.activeId], [[], null, null]);
  // Toggling the last item off leaves no anchor or active item behind.
  state = reduce(state, { type: 'toggle', id: id('f-notice.png') });
  state = reduce(state, { type: 'toggle', id: id('f-notice.png') });
  assert.deepEqual([state.selectedIds, state.anchorId, state.activeId], [[], null, null]);
});

test('a filtered-out anchor or selection stays explicit; no matches never replaces the selection', async () => {
  const { s, state: start, order, reduce } = await opened();
  let state = reduce(start, { type: 'select', id: id('c-rocks.jpg'), reveal: true });
  state = reduce(state, { type: 'toggle', id: id('a-headland.jpg') });
  state = reduce(state, { type: 'query', query: '.png' });
  const visible = s.visibleItems(state.collections[state.activeKey], state.query, state.sort);
  assert.deepEqual(visible.map(item => item.name), ['f-notice.png', 'b-poster.png']);
  assert.deepEqual(state.selectedIds, [id('c-rocks.jpg'), id('a-headland.jpg')], 'hidden ids stay selected');
  assert.equal(s.hiddenSelected(visible, state.selectedIds), 2);
  // Shift-click with an anchor the filter hides starts a new selection at the clicked item.
  const shifted = reduce(state, { type: 'extend', id: id('b-poster.png'), order: order(state) });
  assert.deepEqual(shifted.selectedIds, [id('b-poster.png')]);
  state = reduce(state, { type: 'query', query: 'zzz' });
  assert.deepEqual(order(state), []);
  assert.equal(s.viewState(state.collections[state.activeKey], 0), 'no-matches');
  assert.equal(reduce(state, { type: 'step', delta: 1, order: order(state) }), state, 'Next with no matches changes nothing');
  assert.deepEqual(state.selectedIds, [id('c-rocks.jpg'), id('a-headland.jpg')]);
  assert.equal(state.activeId, id('a-headland.jpg'));
});

test('Previous and Next follow the filtered, sorted ids; an active item outside the filter moves only on request', async () => {
  const { state: start, order, reduce } = await opened();
  let state = reduce(start, { type: 'sort', sort: 'kind' });
  state = reduce(state, { type: 'select', id: id('d-survey.pdf'), reveal: true });
  assert.equal(order(state)[0], id('d-survey.pdf'), 'documents sort before images by kind');
  state = reduce(state, { type: 'step', delta: 1, order: order(state) });
  assert.equal(state.activeId, id('a-headland.jpg'));
  assert.deepEqual(state.selectedIds, [id('a-headland.jpg')]);
  state = reduce(state, { type: 'query', query: 'quay' });
  state = reduce(state, { type: 'step', delta: -1, order: order(state) });
  assert.equal(state.activeId, id('e-quay.jpg'), 'outside the filter: Previous goes to the last visible item');
  assert.equal(reduce(state, { type: 'step', delta: 1, order: order(state) }), state, 'at the end, Next does nothing');
});

test('Picture and strip shares the selection, records the gallery position and returns to it', async () => {
  const { s, state: start, order, reduce } = await opened();
  let state = reduce(start, { type: 'mode', mode: 'picture-strip' });
  assert.equal(state.mode, 'gallery', 'no picture without an active item');
  state = reduce(state, { type: 'query', query: 'jpg' });
  state = reduce(state, { type: 'sort', sort: 'name' });
  const revision = s.queryRevision(state);
  const position = { anchorId: id('c-rocks.jpg'), offset: 37, queryRevision: revision };
  state = reduce(state, { type: 'open', id: id('a-headland.jpg'), position });
  assert.equal(state.mode, 'picture-strip');
  assert.deepEqual(state.galleryPosition, position);
  for (let n = 0; n < 3; n++) state = reduce(state, { type: 'step', delta: 1, order: order(state) });
  assert.equal(state.activeId, id('e-quay.jpg'));
  // Repeated mode changes keep one selection, filter, sort and the first recorded position.
  for (let n = 0; n < 4; n++) {
    state = reduce(state, { type: 'mode', mode: 'gallery' });
    state = reduce(state, { type: 'mode', mode: 'picture-strip', position: n === 3 ? position : undefined });
  }
  state = reduce(state, { type: 'mode', mode: 'gallery' });
  assert.deepEqual([state.mode, state.query, state.sort, state.activeId], ['gallery', 'jpg', 'name', id('e-quay.jpg')]);
  assert.deepEqual(state.galleryPosition, position);
  assert.equal(s.queryRevision(state), revision);
  // Clearing in the strip returns to the gallery with nothing selected.
  state = reduce(reduce(state, { type: 'open', id: id('c-rocks.jpg') }), { type: 'select', id: null });
  assert.deepEqual([state.mode, state.selectedIds.length], ['gallery', 0]);
});

test('a click reveals a hidden inspector, a keyboard move does not, and the choice survives mode changes', async () => {
  const { state: start, order, reduce } = await opened();
  let state = reduce(start, { type: 'inspector', inspector: 'closed' });
  state = reduce(state, { type: 'select', id: id('a-headland.jpg') });
  assert.equal(state.inspector, 'closed', 'keyboard selection keeps the inspector hidden');
  state = reduce(state, { type: 'select', id: id('b-poster.png'), reveal: true });
  assert.equal(state.inspector, 'details');
  state = reduce(state, { type: 'inspector', inspector: 'text' });
  state = reduce(state, { type: 'open', id: id('b-poster.png') });
  state = reduce(state, { type: 'step', delta: 1, order: order(state) });
  state = reduce(state, { type: 'mode', mode: 'gallery' });
  assert.equal(state.inspector, 'text');
});

test('a refresh keeps only ids still issued; a new collection or epoch starts in the gallery with nothing selected', async () => {
  const { s, state: start, reduce } = await opened();
  let state = reduce(start, { type: 'open', id: id('a-headland.jpg') });
  state = reduce(state, { type: 'page', page: page([row(1)], { engineEpoch: 'e2' }) });
  assert.deepEqual([state.mode, state.selectedIds.length, state.activeId], ['gallery', 0, null]);
  assert.match(state.notice, /selection was cleared/);
  // Imported library: a removed source leaves the selection; nothing replaces it.
  const lib = rows => rows.map(([idValue, name]) => ({ id: idValue, source: 'catalogue', locationId: null, revision: null, name, folder: '', kind: 'image', availability: 'available',
    sizeBytes: 1, width: 1, height: 1, duration: null, catalogueId: idValue, previewState: 'available', previewUrl: null, status: 'indexed' }));
  let library = s.browseReducer(s.initialBrowseState, { type: 'catalogue', items: lib([['x', 'X'], ['y', 'Y'], ['z', 'Z']]) });
  library = s.browseReducer(library, { type: 'select', id: 'x', reveal: true });
  library = s.browseReducer(library, { type: 'toggle', id: 'z' });
  library = s.browseReducer(library, { type: 'catalogue', items: lib([['x', 'X'], ['y', 'Y']]) });
  assert.deepEqual([library.selectedIds, library.activeId], [['x'], 'x']);
});

test('gallery anchors round-trip by row; the strip mounts a bounded window however large the result', async () => {
  const w = await load('mediawell-browse-window.ts');
  const geometry = { columns: 5, rowHeight: 208, gap: 12 };
  for (const top of [0, 219, 220, 5000, 123456]) {
    const at = w.anchorAt(top, geometry);
    assert.equal(at.index % 5, 0);
    assert.equal(w.topFor(at.index, at.offset, geometry), top);
  }
  const strip = await load('mediawell-picture-strip.tsx');
  for (const left of [0, 1200, 120 * 99_000]) {
    const range = strip.stripRange(100_000, left, 1440);
    assert.ok(range.end - range.start <= strip.STRIP.maxMounted && range.end > range.start, JSON.stringify(range));
  }
  const grid = await load('mediawell-source-grid.tsx');
  assert.equal(grid.durationText(1112), '18 minutes 32 seconds');
  assert.equal(grid.itemMeta({ kind: 'image', width: 4200, height: 2800, duration: 12 }), 'Image · 4,200 × 2,800', 'no playback time for a still image');
  assert.equal(grid.itemMeta({ kind: 'video', width: null, height: null, duration: 65 }), 'Video · 1 minute 5 seconds');
  assert.equal(grid.itemMeta({ kind: 'document', width: null, height: null, duration: null }), 'Document');
});
