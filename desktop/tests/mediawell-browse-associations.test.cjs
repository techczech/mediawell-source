'use strict';
// Accompanying-text links through the content broker and the CLI: the same enumerated engine
// routes the window uses, two issued references and an explicit confirmation, nothing else.
// A simulated runtime records every engine request; no engine, folder or app data is touched.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const scratch = path.join(root, '.build/ticket03');
const LOC = 'a'.repeat(32), ITEM = 'b'.repeat(32), REV = 'c'.repeat(64), TLOC = 'd'.repeat(32), TITEM = 'e'.repeat(32), TREV = 'f'.repeat(64);
const ref = (locationId, itemId, revision) => ({ locationId, itemId, revision });
const link = (over = {}) => ({ target: { ...ref(LOC, ITEM, REV), secret: 'x' }, text: { ...ref(TLOC, TITEM, TREV), name: 'notes.md', folder: 'field', locationName: 'Survey', displayPath: '/Users/x/Survey' },
  origin: 'associated-source-text', confirmedBy: 'person', remembered: false, linkedAt: '2026-10-29T12:00:00Z', availability: 'available', path: '/Users/x/Survey/field/notes.md', ...over });

async function harness(respond) {
  await fs.mkdir(scratch, { recursive: true, mode: 0o700 });
  const dir = await fs.mkdtemp(path.join(scratch, 'n'));
  const { contentDispatch } = await import('../mediawell-content.mjs');
  const { createBrowseAuthority } = await import('../mediawell-browse.mjs');
  const seen = [];
  const runtime = { state: { status: 'ready' }, origin: 'http://127.0.0.1:43123', token: 't'.repeat(64),
    browseControl: async () => { throw new Error('no grant is made by a link'); },
    request: async (route, options = {}) => { seen.push({ route, method: options.method || 'GET', body: options.body }); return respond(route, options); } };
  const authority = createBrowseAuthority({ runtime });
  const lease = { guard: async work => work() };
  const call = (action, input) => contentDispatch(runtime, dir, { action, agent: 'cli', ...(input === undefined ? {} : { input }) }, lease, null, authority);
  return { seen, call, done: () => fs.rm(dir, { recursive: true, force: true }) };
}

const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

test('link, read, query and remove reach only the enumerated association routes', async () => {
  let current = link();
  const h = await harness(route => {
    if (route === '/api/browse/associations') return json(current);
    if (route === '/api/browse/associations/remove') return json({ target: { ...ref(LOC, ITEM, REV), extra: 1 }, removed: true });
    if (route.includes('/associated-text?')) return json({ association: current, mime: 'text/plain', text: '<script>alert(1)</script>\nPlain notes.' });
    if (route.includes('/association?')) return json({ target: ref(LOC, ITEM, REV), association: null });
    return json({ detail: 'unexpected' }, 404);
  });
  try {
    const linked = await h.call('browse-associate-text', { location: LOC, item: ITEM, revision: REV, textLocation: TLOC, textItem: TITEM, textRevision: TREV, confirm: true });
    const none = await h.call('browse-association', { location: LOC, item: ITEM, revision: REV });
    const text = await h.call('browse-associated-text', { location: LOC, item: ITEM, revision: REV });
    const removed = await h.call('browse-unlink-text', { location: LOC, item: ITEM, revision: REV });
    assert.deepEqual(h.seen.map(row => `${row.method} ${row.route}`), [
      'POST /api/browse/associations', `GET /api/browse/items/${LOC}/${ITEM}/association?revision=${REV}`,
      `GET /api/browse/items/${LOC}/${ITEM}/associated-text?revision=${REV}`, 'POST /api/browse/associations/remove']);
    assert.deepEqual(h.seen[0].body, { target: ref(LOC, ITEM, REV), text: ref(TLOC, TITEM, TREV), confirmed: true }, 'two issued references and the confirmation, nothing else');
    assert.deepEqual(h.seen[3].body, { target: ref(LOC, ITEM, REV) });
    assert.deepEqual(linked, { target: ref(LOC, ITEM, REV), text: { ...ref(TLOC, TITEM, TREV), name: 'notes.md', folder: 'field', locationName: 'Survey' },
      origin: 'associated-source-text', confirmedBy: 'person', remembered: false, linkedAt: '2026-10-29T12:00:00Z', availability: 'available' });
    assert.deepEqual(none, { target: ref(LOC, ITEM, REV), association: null });
    assert.equal(text.text, '<script>alert(1)</script>\nPlain notes.', 'markup passes through as plain text, unchanged');
    assert.equal(text.mime, 'text/plain');
    assert.deepEqual(removed, { target: ref(LOC, ITEM, REV), removed: true });
    const output = JSON.stringify([linked, none, text, removed]);
    for (const secret of ['/Users/x', 'displayPath', 'secret', 't'.repeat(64)]) assert.ok(!output.includes(secret), secret);
    // Both boolean states are accepted; malformed remembered values remain refused.
    current = link({ remembered: true });
    assert.equal((await h.call('browse-associate-text', { location: LOC, item: ITEM, revision: REV, textLocation: TLOC, textItem: TITEM, textRevision: TREV, confirm: true })).remembered, true);
    for (const remembered of ['true', 1, null, undefined]) {
      current = link({ remembered });
      await assert.rejects(h.call('browse-associate-text', { location: LOC, item: ITEM, revision: REV, textLocation: TLOC, textItem: TITEM, textRevision: TREV, confirm: true }), /unexpected/);
    }
  } finally { await h.done(); }
});

test('unconfirmed, path-bearing or malformed link requests are refused before the engine is asked', async () => {
  const h = await harness(() => json({ detail: 'should not be asked' }, 500));
  try {
    const good = { location: LOC, item: ITEM, revision: REV, textLocation: TLOC, textItem: TITEM, textRevision: TREV, confirm: true };
    for (const input of [
      { ...good, confirm: false }, { ...good, confirm: 'yes' }, { ...good, confirm: 1 }, (({ confirm, ...rest }) => rest)(good),
      { ...good, textPath: '/etc/passwd' }, { ...good, path: '/Users/x' }, { ...good, textItem: '../notes.md' }, { ...good, textLocation: TLOC.toUpperCase() },
      { ...good, textRevision: 'f'.repeat(63) }, { ...good, item: undefined }, { ...good, infer: true }]) {
      await assert.rejects(h.call('browse-associate-text', input), undefined, JSON.stringify(input));
    }
    for (const action of ['browse-association', 'browse-associated-text', 'browse-unlink-text']) {
      await assert.rejects(h.call(action, { location: LOC, item: ITEM }));
      await assert.rejects(h.call(action, { location: LOC, item: ITEM, revision: REV, textItem: TITEM }));
    }
    assert.equal(h.seen.length, 0);
  } finally { await h.done(); }
});

test('the CLI names the link explicitly and needs --confirm yes', async () => {
  const { parseContentArgs } = await import('../mediawell-content-cli.mjs');
  const args = [LOC, ITEM, '--revision', REV, '--text-location', TLOC, '--text-item', TITEM, '--text-revision', TREV];
  assert.deepEqual(parseContentArgs(['browse', 'associate-text', ...args, '--confirm', 'yes', '--json']), { action: 'browse-associate-text', agent: 'cli',
    input: { location: LOC, item: ITEM, revision: REV, textLocation: TLOC, textItem: TITEM, textRevision: TREV, confirm: true } });
  for (const bad of [[...args], [...args, '--confirm', 'true'], [...args, '--confirm', 'YES'], [...args, '--confirm', 'yes', '--path', '/x'],
    [LOC, ITEM, '--revision', REV, '--text-location', TLOC, '--text-revision', TREV, '--confirm', 'yes']])
    assert.throws(() => parseContentArgs(['browse', 'associate-text', ...bad]), undefined, bad.join(' '));
  for (const verb of ['association', 'associated-text', 'unlink-text']) {
    assert.deepEqual(parseContentArgs(['browse', verb, LOC, ITEM, '--revision', REV]), { action: `browse-${verb}`, agent: 'cli', input: { location: LOC, item: ITEM, revision: REV } });
    assert.throws(() => parseContentArgs(['browse', verb, LOC, ITEM]));
    assert.throws(() => parseContentArgs(['browse', verb, LOC, ITEM, '--revision', REV, '--confirm', 'yes']));
  }
});
